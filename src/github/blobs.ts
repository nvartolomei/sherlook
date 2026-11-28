import type { BlobAnswer, BlobSource, ObjectId, Unknown, UnknownWhy } from '../core/types.ts'
import type { Shelf } from './cache.ts'
import { chunks } from './context.ts'
import type { Context } from './context.ts'
import { failureOf } from './errors.ts'
import { canHash, gitBlobId, textOf } from './hash.ts'
import { blobsQuery, numberedVariables } from './queries.ts'
import { lookupsOf, stopIfAborted } from './request.ts'
import * as need from './shape.ts'
import type { RepoRef } from './types.ts'

const BLOBS_PER_QUERY = 100

/// The content of a blob: its text, or that it is not text.
type Content = Extract<BlobAnswer, { kind: 'text' | 'binary' }>

/// What is known of a blob for good. The size always is. The content is null
/// until it has been read whole and verified: GraphQL cuts a text at 512,000
/// bytes, and the rest is fetched only for a request whose bound allows it.
interface Known<C extends Content | null = Content | null> {
  readonly size: number
  readonly content: C
}

/// The answer to a request that reads at most `bound` bytes. Null when the
/// content is within the bound and has not been read.
function answerOf<C extends Content | null>(found: Known<C> | Unknown, bound: number): BlobAnswer | C {
  if ('kind' in found) return found
  return found.size > bound ? { kind: 'too-large', size: found.size } : found.content
}

const BINARY: Content = { kind: 'binary' }

function unknown(why: UnknownWhy): Unknown {
  return { kind: 'unknown', why }
}

const blobShelf: Shelf<Known> = {
  kind: 'blob',
  encode: ({ size, content }) => ({
    size,
    ...(content === null ? {} : content.kind === 'text' ? { text: content.text } : { binary: true }),
  }),
  decode: (stored) => {
    const entry = need.record(stored)
    const size = need.count(entry.size)
    if (entry.binary === true) return { size, content: BINARY }
    return { size, content: entry.text === undefined ? null : { kind: 'text', text: need.string(entry.text) } }
  },
}

/// The text with its size, if its UTF-8 bytes hash to `oid`.
async function verifiedText(oid: ObjectId, text: string): Promise<Known<Content> | undefined> {
  const bytes = new TextEncoder().encode(text)
  return (await gitBlobId(bytes)) === oid ? { size: bytes.length, content: { kind: 'text', text } } : undefined
}

/// Blobs in batches, within the size budget. A blob's size is learned from the first
/// answer that names the blob, never before: a blob larger than the request's
/// bound is `too-large` and no more of it is fetched. A text is an answer
/// only once its bytes hash to the id it was asked by, whether it came from
/// GraphQL, the raw endpoint or the cache. What cannot be had is `Unknown`
/// and is not cached.
export function createBlobSource(context: Context, repo: RepoRef, signal: AbortSignal | undefined): BlobSource {
  const { transport, cache } = context

  async function recalled(oid: ObjectId, stored: Known | undefined): Promise<Known | undefined> {
    if (stored?.content?.kind !== 'text') return stored
    return verifiedText(oid, stored.content.text)
  }

  /// One request. A blob whose text GraphQL cut, or whose text does not
  /// verify, comes back with its size and no content.
  async function askGraphQL(oids: readonly ObjectId[]): Promise<(Known | Unknown)[]> {
    const aliases = oids.map((_, index) => `b${index}`)
    const answer = await transport.graphql(blobsQuery(oids.length), numberedVariables(repo, 'o', oids), signal)
    const { repository, failed } = lookupsOf(answer, aliases)
    return Promise.all(
      oids.map(async (oid, index): Promise<Known | Unknown> => {
        if (failed.has(aliases[index])) return unknown('failed')
        const node = repository[aliases[index]]
        if (node === null) return unknown('missing')
        const blob = need.record(node)
        if (blob.oid !== oid) return unknown('missing')
        const size = need.count(blob.byteSize)
        if (blob.isBinary === true) return { size, content: BINARY }
        if (!canHash()) return unknown('mismatch')
        if (typeof blob.text !== 'string' || blob.isTruncated !== false) return { size, content: null }
        return (await verifiedText(oid, blob.text)) ?? { size, content: null }
      }),
    )
  }

  async function askRaw(oid: ObjectId): Promise<Known<Content> | Unknown> {
    if (!canHash()) return unknown('mismatch')
    let bytes: Uint8Array
    try {
      bytes = await transport.bytes({ segments: ['repos', repo.owner, repo.name, 'git', 'blobs', oid], signal })
    } catch (error) {
      if (failureOf(error)?.kind === 'not-found') return unknown('missing')
      throw error
    }
    if ((await gitBlobId(bytes)) !== oid) return unknown('mismatch')
    const text = textOf(bytes)
    return { size: bytes.length, content: text === null ? BINARY : { kind: 'text', text } }
  }

  return {
    async getBlobs(requests) {
      const answers = new Map<ObjectId, BlobAnswer>()
      if (requests.length === 0) return answers
      stopIfAborted(signal)

      const bounds = new Map<ObjectId, number>()
      for (const { oid, maxBytes } of requests) bounds.set(oid, Math.max(maxBytes, bounds.get(oid) ?? 0))
      const bound = (oid: ObjectId) => bounds.get(oid) ?? 0
      const oids = [...bounds.keys()]

      const raw: ObjectId[] = []
      const settle = (oid: ObjectId, found: Known | Unknown) => {
        const answer = answerOf(found, bound(oid))
        if (answer === null) raw.push(oid)
        else answers.set(oid, answer)
      }
      const keep = (found: readonly (readonly [ObjectId, Known | Unknown])[]) =>
        cache.write(
          blobShelf,
          found.flatMap(([oid, known]) => ('kind' in known ? [] : [[oid, known] as const])),
        )

      const stored = await cache.read(blobShelf, oids)
      const known = await Promise.all(oids.map((oid, index) => recalled(oid, stored[index])))
      const wanted = oids.filter((oid, index) => {
        const found = known[index]
        if (found !== undefined) settle(oid, found)
        return found === undefined
      })

      for (const piece of chunks(wanted, BLOBS_PER_QUERY)) {
        const found = await askGraphQL(piece)
        piece.forEach((oid, index) => settle(oid, found[index]))
        keep(piece.map((oid, index) => [oid, found[index]] as const))
      }
      for (const oid of raw) {
        const found = await askRaw(oid)
        answers.set(oid, answerOf(found, bound(oid)))
        keep([[oid, found]])
      }
      return answers
    },
  }
}
