/// Fixtures for this group's tests: a hand-made object store with real git
/// blob and tree ids, the id validators, and a client wired to a fake `fetch`.
/// Nothing here is part of the page, and everything is synthetic.

import type { CommitSha, Entry, ObjectId, TreeListing, TreeLookup, TreeSource } from '../core/types.ts'
import { createGitHub, createMemoryStore } from './index.ts'
import type { CacheStore, EpochMs, FetchLike, GitHub, RepoRef } from './types.ts'

export const REPO: RepoRef = { owner: 'example', name: 'repo' }
export const TOKEN = 'ghp_ThisTokenMustNotLeak0123456789'

function fortyHex(text: string): string | null {
  return /^[0-9a-fA-F]{40}$/.test(text) ? text.toLowerCase() : null
}

export const ids = {
  commitSha: (text: string) => fortyHex(text) as CommitSha | null,
  objectId: (text: string) => fortyHex(text) as ObjectId | null,
}

/// A commit id that no store holds.
export const NO_COMMIT = 'f'.repeat(40) as CommitSha

export function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

/// `count` lines "<prefix> 1\n" .. "<prefix> <count>\n".
export function lines(count: number, prefix = 'line'): string {
  return Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}\n`).join('')
}

async function gitId(type: string, body: Uint8Array): Promise<string> {
  const header = encode(`${type} ${body.length}\0`)
  const object = new Uint8Array(header.length + body.length)
  object.set(header)
  object.set(body, header.length)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', object))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/// A file of a fixture commit: its text, its bytes, or a spec for the other kinds.
export type FileSpec =
  | string
  | Uint8Array
  | { readonly text?: string; readonly mode?: number; readonly submodule?: string }

export interface CommitFacts {
  readonly parents?: readonly CommitSha[]
  readonly message?: string
  readonly authorName?: string
  readonly authorEmail?: string
  readonly authorDate?: string
}

export interface StoredCommit {
  readonly sha: CommitSha
  readonly tree: ObjectId
  readonly parents: readonly CommitSha[]
  readonly message: string
  readonly authorName: string
  readonly authorEmail: string
  readonly authorDate: string
}

/// Commits, trees and blobs in memory, readable the way the fake API reads them.
export interface Objects {
  commit(sha: CommitSha): StoredCommit | null
  tree(oid: ObjectId): ReadonlyMap<string, Entry> | null
  blob(oid: ObjectId): Uint8Array | null
  /// Stores a commit holding exactly `files`; directories follow from the paths.
  add(files: Readonly<Record<string, FileSpec>>, facts?: CommitFacts): Promise<CommitSha>
  /// The entry at a path of a commit ('' is the root tree), or null.
  entry(commit: CommitSha, path: string): Entry | null
  /// The id of the blob or tree at a path that the commit is known to hold.
  oid(commit: CommitSha, path: string): ObjectId
}

type Directory = Map<string, Directory | Entry>

export function createObjects(): Objects {
  const commits = new Map<string, StoredCommit>()
  const trees = new Map<string, ReadonlyMap<string, Entry>>()
  const blobs = new Map<string, Uint8Array>()

  async function entryOf(spec: FileSpec): Promise<Entry> {
    if (typeof spec === 'object' && !(spec instanceof Uint8Array) && spec.submodule !== undefined) {
      return { type: 'commit', mode: 0o160000, oid: spec.submodule as ObjectId }
    }
    const bytes = typeof spec === 'string' ? encode(spec) : spec instanceof Uint8Array ? spec : encode(spec.text ?? '')
    const oid = (await gitId('blob', bytes)) as ObjectId
    blobs.set(oid, bytes)
    const mode = typeof spec === 'object' && !(spec instanceof Uint8Array) ? (spec.mode ?? 0o100644) : 0o100644
    return { type: 'blob', mode, oid }
  }

  async function storeTree(directory: Directory): Promise<ObjectId> {
    const entries = new Map<string, Entry>()
    for (const [name, child] of directory) {
      entries.set(
        name,
        child instanceof Map ? { type: 'tree', mode: 0o040000, oid: await storeTree(child) } : child,
      )
    }
    const sortKey = ([name, entry]: [string, Entry]) => (entry.type === 'tree' ? `${name}/` : name)
    const sorted = new Map([...entries].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1)))
    const parts: number[] = []
    for (const [name, entry] of sorted) {
      parts.push(...encode(`${entry.mode.toString(8)} ${name}\0`))
      for (let at = 0; at < 40; at += 2) parts.push(parseInt(entry.oid.slice(at, at + 2), 16))
    }
    const oid = (await gitId('tree', Uint8Array.from(parts))) as ObjectId
    trees.set(oid, sorted)
    return oid
  }

  const objects: Objects = {
    commit: (sha) => commits.get(sha) ?? null,
    tree: (oid) => trees.get(oid) ?? null,
    blob: (oid) => blobs.get(oid) ?? null,

    async add(files, facts = {}) {
      const root: Directory = new Map()
      for (const [path, spec] of Object.entries(files)) {
        const segments = path.split('/')
        let directory = root
        for (const segment of segments.slice(0, -1)) {
          let below = directory.get(segment)
          if (!(below instanceof Map)) directory.set(segment, (below = new Map()))
          directory = below
        }
        directory.set(segments[segments.length - 1], await entryOf(spec))
      }
      const stored = {
        tree: await storeTree(root),
        parents: facts.parents ?? [],
        message: facts.message ?? 'a commit',
        authorName: facts.authorName ?? 'An Author',
        authorEmail: facts.authorEmail ?? 'author@example.org',
        authorDate: facts.authorDate ?? '2024-01-01T00:00:00Z',
      }
      const sha = (await gitId('commit', encode(JSON.stringify(stored)))) as CommitSha
      commits.set(sha, { sha, ...stored })
      return sha
    },

    entry(commit, path) {
      const root = commits.get(commit)?.tree
      if (root === undefined) return null
      let entry: Entry = { type: 'tree', mode: 0o040000, oid: root }
      for (const segment of path === '' ? [] : path.split('/')) {
        const below = entry.type === 'tree' ? trees.get(entry.oid)?.get(segment) : undefined
        if (below === undefined) return null
        entry = below
      }
      return entry
    },

    oid(commit, path) {
      const entry = objects.entry(commit, path)
      if (entry === null) throw new Error(`no ${path} at ${commit}`)
      return entry.oid
    },
  }
  return objects
}

/// A client over a fake `fetch`, with a memory store unless one is given.
export function connect(
  fetch: FetchLike,
  options: { readonly token?: string | null; readonly store?: CacheStore; readonly now?: () => EpochMs } = {},
): { readonly github: GitHub; readonly store: CacheStore } {
  const store = options.store ?? createMemoryStore()
  const token = options.token === undefined ? TOKEN : options.token
  return {
    github: createGitHub({ token: () => token, store, ids, fetch, now: options.now ?? (() => 0) }),
    store,
  }
}

/// A store that keeps nothing: every write is dropped and every read misses.
export function forgetfulStore(): CacheStore {
  return {
    getMany: (_kind, keys) => Promise.resolve(keys.map(() => undefined)),
    putMany: () => Promise.resolve(),
    clear: () => Promise.resolve(),
  }
}

/// A store that breaks its contract: reads reject, writes throw.
export function brokenStore(): CacheStore {
  return {
    getMany: () => Promise.reject(new Error('the store is broken')),
    putMany: () => {
      throw new Error('the store is broken')
    },
    clear: () => Promise.reject(new Error('the store is broken')),
  }
}

/// Lists every directory of the commits level by level, as the core's walk
/// does: roots without a tree id, deeper directories with the id their parent
/// gave. Throws on an unknown answer. Listings are keyed "<sha>:<dir>".
export async function walk(
  source: TreeSource,
  commits: readonly CommitSha[],
): Promise<{ readonly levels: number; readonly listings: Map<string, TreeListing> }> {
  const listings = new Map<string, TreeListing>()
  let lookups: TreeLookup[] = commits.map((commit) => ({ commit, dir: '' }))
  let levels = 0
  while (lookups.length > 0) {
    const answers = await source.listTrees(lookups)
    levels++
    const below: TreeLookup[] = []
    answers.forEach((answer, index) => {
      const { commit, dir } = lookups[index]
      if (answer.kind !== 'listing') throw new Error(`unknown (${answer.why}) at ${commit}:${dir}`)
      listings.set(`${commit}:${dir}`, answer)
      for (const [name, entry] of answer.entries) {
        if (entry.type === 'tree') below.push({ commit, dir: dir === '' ? name : `${dir}/${name}`, oid: entry.oid })
      }
    })
    lookups = below
  }
  return { levels, listings }
}
