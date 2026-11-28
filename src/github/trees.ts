import type { Entry, ObjectId, TreeAnswer, TreeListing, TreeLookup, TreeSource, Unknown, UnknownWhy } from '../core/types.ts'
import type { Shelf } from './cache.ts'
import { chunks, pooled } from './context.ts'
import type { Context } from './context.ts'
import { failureOf } from './errors.ts'
import { numberedVariables, treesQuery } from './queries.ts'
import { lookupsOf, stopIfAborted } from './request.ts'
import * as need from './shape.ts'
import type { Ids } from './shape.ts'
import type { RepoRef } from './types.ts'

// Measured on the real API, on commits GitHub had and had not served lately
// alike: a request takes about 50 ms for each listing it asks for, and
// parallel requests do not slow one another. 40 listings took 1.9 to 3.3 s
// in one request and 1.0 to 1.5 s in four; 80 took 4.1 to 5.6 s in one and
// 1.2 to 1.6 s in eight.
const LOOKUPS_PER_REQUEST = 10
const PARALLEL_REQUESTS = 6
const ENTRY_TYPES = ['blob', 'tree', 'commit'] as const

function unknown(why: UnknownWhy): Unknown {
  return { kind: 'unknown', why }
}

function distinct<T>(items: readonly T[]): T[] {
  return [...new Set(items)]
}

/// A listing from a GraphQL Tree node, or from the cache, which holds the same shape.
function readListing(ids: Ids, value: unknown): TreeListing {
  const tree = need.record(value)
  const entries = new Map<string, Entry>()
  for (const item of need.list(tree.entries)) {
    const entry = need.record(item)
    const name = need.string(entry.name)
    if (name === '' || name.includes('/') || entries.has(name)) throw need.malformed()
    entries.set(name, {
      type: need.oneOf(entry.type, ENTRY_TYPES),
      mode: need.count(entry.mode),
      oid: need.objectId(ids, entry.oid),
    })
  }
  return { kind: 'listing', oid: need.objectId(ids, tree.oid), entries }
}

function treeShelf(ids: Ids): Shelf<TreeListing> {
  return {
    kind: 'tree',
    encode: (listing) => ({
      oid: listing.oid,
      entries: Array.from(listing.entries, ([name, entry]) => ({ name, ...entry })),
    }),
    decode: (stored) => readListing(ids, stored),
  }
}

function pathShelf(ids: Ids): Shelf<ObjectId> {
  return { kind: 'path', encode: (oid) => oid, decode: (stored) => need.objectId(ids, stored) }
}

/// Directory listings. GitHub answers null alike for a missing directory, a missing
/// commit and an id it does not have, so a listing is the only evidence there
/// is: whatever is not a listing of the tree asked for is `Unknown`, and it is
/// neither kept nor cached.
///
/// The source holds every listing it has received, by tree id, and what each
/// "<sha>:<dir>" resolved to. `ahead` is sent at most once, and only when a
/// call cannot be answered without the network.
export function createTreeSource(
  context: Context,
  repo: RepoRef,
  signal: AbortSignal | undefined,
  ahead: readonly TreeLookup[] = [],
): TreeSource {
  const { transport, cache, ids } = context
  const trees = treeShelf(ids)
  const paths = pathShelf(ids)
  const listings = new Map<ObjectId, TreeListing>()
  const resolved = new Map<string, ObjectId>()
  let guess: readonly TreeLookup[] | null = ahead.length > 0 ? ahead : null

  const expression = (lookup: TreeLookup) => `${lookup.commit}:${lookup.dir}`

  function held(lookup: TreeLookup): TreeListing | undefined {
    const oid = lookup.oid ?? resolved.get(expression(lookup))
    return oid === undefined ? undefined : listings.get(oid)
  }

  function unheld(lookups: readonly TreeLookup[]): string[] {
    return distinct(lookups.filter((lookup) => !held(lookup)).map(expression))
  }

  async function recall(lookups: readonly TreeLookup[]): Promise<void> {
    const unresolved = distinct(
      lookups.filter((lookup) => lookup.oid === undefined && !resolved.has(expression(lookup))).map(expression),
    )
    const oids = await cache.read(paths, unresolved)
    unresolved.forEach((key, index) => {
      const oid = oids[index]
      if (oid !== undefined) resolved.set(key, oid)
    })
    const wanted = distinct(
      lookups.flatMap((lookup) => {
        const oid = lookup.oid ?? resolved.get(expression(lookup))
        return oid === undefined || listings.has(oid) ? [] : [oid]
      }),
    )
    const found = await cache.read(trees, wanted)
    wanted.forEach((oid, index) => {
      const listing = found[index]
      if (listing !== undefined && listing.oid === oid) listings.set(oid, listing)
    })
  }

  /// The answers to `expressions`, in their order, from requests of at most
  /// LOOKUPS_PER_REQUEST with at most PARALLEL_REQUESTS under way. Rejects
  /// when one of them failed as a whole; the listings the others brought stay.
  async function askAll(expressions: readonly string[]): Promise<TreeAnswer[]> {
    return (await pooled(chunks(expressions, LOOKUPS_PER_REQUEST), PARALLEL_REQUESTS, ask)).flat()
  }

  /// One request. Keeps and stores the listings it brings; rejects when the request as a whole failed.
  async function ask(expressions: readonly string[]): Promise<TreeAnswer[]> {
    const aliases = expressions.map((_, index) => `t${index}`)
    const answer = await transport.graphql(
      treesQuery(expressions.length),
      numberedVariables(repo, 'e', expressions),
      signal,
    )
    const { repository, failed } = lookupsOf(answer, aliases)
    const answers = aliases.map((alias): TreeAnswer => {
      if (failed.has(alias)) return unknown('failed')
      const node = repository[alias]
      if (node === null) return unknown('missing')
      return need.record(node).__typename === 'Tree' ? readListing(ids, node) : unknown('mismatch')
    })
    const received = answers.flatMap((found, index) =>
      found.kind === 'listing' ? [[expressions[index], found] as const] : [],
    )
    for (const [key, listing] of received) {
      listings.set(listing.oid, listing)
      resolved.set(key, listing.oid)
    }
    cache.write(
      trees,
      received.map(([, listing]) => [listing.oid, listing]),
    )
    cache.write(
      paths,
      received.map(([key, listing]) => [key, listing.oid]),
    )
    return answers
  }

  async function prefetch(lookups: readonly TreeLookup[]): Promise<void> {
    try {
      await recall(lookups)
      await askAll(unheld(lookups))
    } catch (error) {
      // A guess that fails costs nothing but the listings it would have brought.
      if (failureOf(error)?.kind === 'aborted') throw error
    }
  }

  return {
    async listTrees(lookups) {
      if (lookups.length === 0) return []
      stopIfAborted(signal)
      await recall(lookups)
      const unknowns = new Map<string, Unknown>()
      if (unheld(lookups).length > 0) {
        if (guess !== null) {
          const guessed = guess
          guess = null
          await prefetch(guessed)
        }
        const asked = unheld(lookups)
        const answers = await askAll(asked)
        asked.forEach((key, index) => {
          const found = answers[index]
          if (found.kind === 'unknown') unknowns.set(key, found)
        })
      }
      // A lookup still without a listing and without an `Unknown` of its own
      // named a tree id, and its directory resolved to another tree.
      return lookups.map((lookup) => held(lookup) ?? unknowns.get(expression(lookup)) ?? unknown('mismatch'))
    },
  }
}
