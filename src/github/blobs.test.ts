import { afterEach, describe, expect, test, vi } from 'vitest'
import type { BlobRequest, CommitSha, ObjectId } from '../core/types.ts'
import { createFakeGitHub } from '../testing/fake-github.ts'
import type { FakeGitHub } from '../testing/types.ts'
import { blobsQuery } from './queries.ts'
import { REPO, connect, createObjects, encode, lines } from './test-support.ts'
import type { FileSpec, Objects } from './test-support.ts'

const NO_BLOB = 'e'.repeat(40) as ObjectId
/// A size limit no fixture reaches.
const BUDGET = 4 * 1024 * 1024
const LARGE = 'a line of a large file\n'.repeat(30_000) // 690,000 bytes
const LATIN1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a]) // "café\n" in Latin-1: not UTF-8

function failureOf(error: unknown) {
  return (error as { failure?: unknown }).failure
}

function count(fake: FakeGitHub, endpoint: string): number {
  return fake.requests.filter((request) => request.endpoint === endpoint).length
}

function aliases(fake: FakeGitHub): number[] {
  return fake.requests
    .filter((request) => request.endpoint === 'blobs')
    .map((request) => Object.keys((JSON.parse(request.body ?? '') as { variables: object }).variables).length - 2)
}

async function repository(files: Readonly<Record<string, FileSpec>>) {
  const objects = createObjects()
  const commit = await objects.add(files)
  const fake = createFakeGitHub(REPO, objects)
  const request = (path: string, maxBytes = BUDGET): BlobRequest => ({ oid: objects.oid(commit, path), maxBytes })
  return { objects, commit, fake, request }
}

function text(objects: Objects, commit: CommitSha, path: string): string {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(objects.blob(objects.oid(commit, path))!)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('blob source: content is used only after it hashes to its id', () => {
  test('a text comes back byte for byte: BOM, CRLF, no final newline, empty, non-ASCII; fails if any character differs', async () => {
    const files = {
      'plain.txt': lines(5),
      'bom.txt': '﻿with a byte-order mark\n',
      'crlf.txt': 'one\r\ntwo\r\n',
      'open.txt': 'no newline at the end',
      'empty.txt': '',
      'words.txt': 'naïve café 日本語 \u{1f600}\n',
      link: { text: 'plain.txt', mode: 0o120000 },
    }
    const { objects, commit, fake, request } = await repository(files)
    const { github } = connect(fake.fetch)
    const requests = Object.keys(files).map((path) => request(path))
    const answers = await github.blobs(REPO).getBlobs(requests)
    for (const path of Object.keys(files)) {
      expect(answers.get(objects.oid(commit, path))).toEqual({ kind: 'text', text: text(objects, commit, path) })
    }
    expect(answers.get(objects.oid(commit, 'bom.txt'))).toEqual({ kind: 'text', text: files['bom.txt'] })
    expect(count(fake, 'blobs')).toBe(1)
    expect(count(fake, 'blob-raw')).toBe(0)
  })

  test('a truncated text within the bound is refetched raw and verified whole; fails if the first 512,000 bytes are used', async () => {
    const { objects, commit, fake, request } = await repository({ 'big.txt': LARGE, 'small.txt': 'small\n' })
    const oid = objects.oid(commit, 'big.txt')
    const { github } = connect(fake.fetch)
    const answers = await github.blobs(REPO).getBlobs([request('big.txt'), request('small.txt')])
    expect(answers.get(oid)).toEqual({ kind: 'text', text: LARGE })
    expect(aliases(fake)).toEqual([2])
    expect(count(fake, 'blob-raw')).toBe(1)
    const raw = fake.requests.find((entry) => entry.endpoint === 'blob-raw')
    expect(raw?.url).toBe(`https://api.github.com/repos/example/repo/git/blobs/${oid}`)
    expect(raw?.headers.Accept).toBe('application/vnd.github.raw')
  })

  test('a blob over the bound of its request is too large, with its size, and is not fetched raw; fails if any of its text is returned', async () => {
    const middling = lines(200)
    const { objects, commit, fake, request } = await repository({ 'big.txt': LARGE, 'mid.txt': middling, 'edge.txt': 'edge\n', 'bin.dat': new Uint8Array(900).fill(0) })
    const { github } = connect(fake.fetch)
    const answers = await github.blobs(REPO).getBlobs([request('big.txt', 600_000), request('mid.txt', 100), request('edge.txt', 5), request('bin.dat', 100)])
    expect(answers.get(objects.oid(commit, 'big.txt'))).toEqual({ kind: 'too-large', size: LARGE.length })
    expect(answers.get(objects.oid(commit, 'mid.txt'))).toEqual({ kind: 'too-large', size: middling.length })
    expect(answers.get(objects.oid(commit, 'edge.txt'))).toEqual({ kind: 'text', text: 'edge\n' })
    expect(answers.get(objects.oid(commit, 'bin.dat'))).toEqual({ kind: 'too-large', size: 900 })
    expect(fake.requests.map((entry) => entry.endpoint)).toEqual(['blobs'])
  })

  test('a size is remembered: a blob that was too large costs no request the next time, and goes straight to the raw endpoint once its bound allows it', async () => {
    const { objects, commit, fake, request } = await repository({ 'big.txt': LARGE })
    const oid = objects.oid(commit, 'big.txt')
    const { github, store } = connect(fake.fetch)
    const first = await github.blobs(REPO).getBlobs([request('big.txt', 600_000)])
    expect(await connect(fake.fetch, { store }).github.blobs(REPO).getBlobs([request('big.txt', 600_000)])).toEqual(first)
    expect(fake.requests.map((entry) => entry.endpoint)).toEqual(['blobs'])
    expect((await store.getMany('blob', [oid]))[0]).toEqual({ size: LARGE.length })

    const exempt = await connect(fake.fetch, { store }).github.blobs(REPO).getBlobs([request('big.txt', Infinity)])
    expect(exempt.get(oid)).toEqual({ kind: 'text', text: LARGE })
    expect(fake.requests.map((entry) => entry.endpoint)).toEqual(['blobs', 'blob-raw'])
    // The text is cached whole, and the bound still applies to it.
    const again = connect(fake.fetch, { store }).github.blobs(REPO)
    expect((await again.getBlobs([request('big.txt', 600_000)])).get(oid)).toEqual({ kind: 'too-large', size: LARGE.length })
    expect((await again.getBlobs([request('big.txt')])).get(oid)).toEqual({ kind: 'text', text: LARGE })
    expect(fake.requests).toHaveLength(2)
  })

  test('a blob asked for twice in one call is read up to the larger of its two bounds', async () => {
    const { objects, commit, fake, request } = await repository({ 'a.txt': lines(40) })
    for (const bounds of [[10, 10_000], [10_000, 10]]) {
      const answers = await connect(fake.fetch).github.blobs(REPO).getBlobs(bounds.map((maxBytes) => request('a.txt', maxBytes)))
      expect(answers.get(objects.oid(commit, 'a.txt'))).toEqual({ kind: 'text', text: lines(40) })
    }
  })

  test('an answer that does not say how large the blob is fails the request as malformed; fails if the blob is taken for a small one', async () => {
    const { objects, commit, request } = await repository({ 'a.txt': 'a\n' })
    const oid = objects.oid(commit, 'a.txt')
    for (const byteSize of [undefined, null, -1, 1.5, '2']) {
      const fake = createFakeGitHub(REPO, objects)
      const blob = { oid, byteSize, isBinary: false, isTruncated: false, text: 'a\n' }
      fake.inject({ on: 'blobs', respond: { status: 200, body: JSON.stringify({ data: { repository: { b0: blob } } }) } })
      const error = await connect(fake.fetch).github.blobs(REPO).getBlobs([request('a.txt')]).catch((reason: unknown) => reason)
      expect(failureOf(error), String(byteSize)).toEqual({ kind: 'malformed' })
    }
  })

  test('a damaged blob is unknown (mismatch) after the raw refetch, small or large; fails if its text is returned or cached', async () => {
    const { objects, commit, fake, request } = await repository({ 'a.txt': lines(4), 'big.txt': LARGE, 'ok.txt': 'ok\n' })
    fake.damage(objects.oid(commit, 'a.txt'))
    fake.damage(objects.oid(commit, 'big.txt'))
    const { github, store } = connect(fake.fetch)
    const answers = await github.blobs(REPO).getBlobs([request('a.txt'), request('big.txt'), request('ok.txt')])
    expect(answers.get(objects.oid(commit, 'a.txt'))).toEqual({ kind: 'unknown', why: 'mismatch' })
    expect(answers.get(objects.oid(commit, 'big.txt'))).toEqual({ kind: 'unknown', why: 'mismatch' })
    expect(answers.get(objects.oid(commit, 'ok.txt'))).toEqual({ kind: 'text', text: 'ok\n' })
    expect([count(fake, 'blobs'), count(fake, 'blob-raw')]).toEqual([1, 2])
    const stored = await store.getMany('blob', [objects.oid(commit, 'a.txt'), objects.oid(commit, 'big.txt'), objects.oid(commit, 'ok.txt')])
    expect(stored.map((value) => typeof (value as { text?: unknown } | undefined)?.text)).toEqual(['undefined', 'undefined', 'string'])
  })

  test('a text GraphQL got wrong is replaced by the raw bytes when those verify; fails if the wrong text is used', async () => {
    const { objects, commit, fake, request } = await repository({ 'a.txt': 'the real text\n' })
    const oid = objects.oid(commit, 'a.txt')
    const wrong = { oid, byteSize: 14, isBinary: false, isTruncated: false, text: 'the wrong text\n' }
    fake.inject({ on: 'blobs', respond: { status: 200, body: JSON.stringify({ data: { repository: { b0: wrong } } }) } })
    const answers = await connect(fake.fetch).github.blobs(REPO).getBlobs([request('a.txt')])
    expect(answers.get(oid)).toEqual({ kind: 'text', text: 'the real text\n' })
    expect(count(fake, 'blob-raw')).toBe(1)
  })

  test('null, an object that is not a blob, and a raw 404 are unknown (missing); an alias error is unknown (failed)', async () => {
    const { objects, commit, fake, request } = await repository({ 'dir/a.txt': 'a\n', 'b.txt': 'b\n' })
    const tree = objects.oid(commit, 'dir')
    const { github } = connect(fake.fetch)
    const answers = await github.blobs(REPO).getBlobs([
      { oid: NO_BLOB, maxBytes: BUDGET },
      { oid: tree, maxBytes: BUDGET },
      { oid: 'd'.repeat(40) as ObjectId, maxBytes: 0 },
    ])
    expect([...answers.values()]).toEqual([
      { kind: 'unknown', why: 'missing' },
      { kind: 'unknown', why: 'missing' },
      { kind: 'unknown', why: 'missing' },
    ])

    const failing = createFakeGitHub(REPO, objects)
    failing.inject({
      on: 'blobs',
      respond: {
        status: 200,
        body: JSON.stringify({
          data: { repository: { b0: null, b1: { oid: objects.oid(commit, 'b.txt'), byteSize: 2, isBinary: false, isTruncated: false, text: 'b\n' } } },
          errors: [{ type: 'SERVICE_UNAVAILABLE', path: ['repository', 'b0'], message: 'timeout' }],
        }),
      },
    })
    const partial = await connect(failing.fetch).github.blobs(REPO).getBlobs([request('dir/a.txt'), request('b.txt')])
    expect(partial.get(objects.oid(commit, 'dir/a.txt'))).toEqual({ kind: 'unknown', why: 'failed' })
    expect(partial.get(objects.oid(commit, 'b.txt'))).toEqual({ kind: 'text', text: 'b\n' })
  })

  test('content that is not text is binary, small or large: a NUL byte or invalid UTF-8, as GraphQL reports it or as the raw bytes show it', async () => {
    const largeLatin1 = new Uint8Array(600_000).fill(0x61)
    largeLatin1[599_999] = 0xe9
    const largeWithNul = new Uint8Array(600_000).fill(0x62)
    largeWithNul[100] = 0
    const { objects, commit, fake, request } = await repository({
      'nul.bin': Uint8Array.from([1, 2, 0, 3]),
      'latin1.txt': LATIN1,
      'big-latin1.txt': largeLatin1,
      'big-nul.bin': largeWithNul,
    })
    const { github, store } = connect(fake.fetch)
    const paths = ['nul.bin', 'latin1.txt', 'big-latin1.txt', 'big-nul.bin']
    const answers = await github.blobs(REPO).getBlobs(paths.map((path) => request(path)))
    for (const path of paths) expect(answers.get(objects.oid(commit, path))).toEqual({ kind: 'binary' })
    expect([count(fake, 'blobs'), count(fake, 'blob-raw')]).toEqual([1, 0])
    // The binary mark is cached too: nothing is asked the second time.
    const again = await connect(fake.fetch, { store }).github.blobs(REPO).getBlobs(paths.map((path) => request(path)))
    expect(again).toEqual(answers)
    expect(fake.requests).toHaveLength(1)

    // Should GitHub take such a file for text and cut it, the raw bytes still show what it is.
    const cut = createFakeGitHub(REPO, objects)
    const claimed = (path: string) => ({ oid: objects.oid(commit, path), byteSize: 600_000, isBinary: false, isTruncated: true, text: 'a'.repeat(512_000) })
    cut.inject({ on: 'blobs', respond: { status: 200, body: JSON.stringify({ data: { repository: { b0: claimed('big-latin1.txt'), b1: claimed('big-nul.bin') } } }) } })
    const read = await connect(cut.fetch).github.blobs(REPO).getBlobs([request('big-latin1.txt'), request('big-nul.bin')])
    expect([...read.values()]).toEqual([{ kind: 'binary' }, { kind: 'binary' }])
    expect(cut.requests.map((entry) => entry.endpoint)).toEqual(['blobs', 'blob-raw', 'blob-raw'])
  })

  test('for any mix of present, absent, damaged, binary and large blobs, every requested id is a key, a text is exactly the stored bytes, and a damaged or absent blob is never text', async () => {
    const files: Record<string, FileSpec> = { 'big.txt': LARGE, 'bin.dat': Uint8Array.from([0, 1, 2]), 'latin1.txt': LATIN1 }
    for (let i = 0; i < 20; i++) files[`f${i}.txt`] = lines(i, `file ${i}`)
    const { objects, request } = await repository(files)
    const paths = Object.keys(files)
    let seed = 99
    const random = (bound: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % bound
    }
    for (let round = 0; round < 25; round++) {
      const fake = createFakeGitHub(REPO, objects)
      const damaged = new Set<ObjectId>()
      const requests: BlobRequest[] = []
      for (let i = 0; i < 1 + random(12); i++) {
        const kind = random(10)
        if (kind === 0) requests.push({ oid: `${'0'.repeat(38)}${random(90) + 10}` as ObjectId, maxBytes: BUDGET })
        else {
          const asked = request(paths[random(paths.length)])
          if (kind === 1) {
            damaged.add(asked.oid)
            fake.damage(asked.oid)
          }
          // Now and then the bound is one that some of the files pass.
          requests.push(kind === 2 || kind === 3 ? { oid: asked.oid, maxBytes: random(3) * 300_000 } : asked)
        }
      }
      const answers = await connect(fake.fetch).github.blobs(REPO).getBlobs(requests)
      expect([...answers.keys()].sort()).toEqual([...new Set(requests.map((asked) => asked.oid))].sort())
      for (const [oid, answer] of answers) {
        const stored = objects.blob(oid)
        const bound = Math.max(...requests.filter((asked) => asked.oid === oid).map((asked) => asked.maxBytes))
        if (answer.kind === 'text') {
          expect(damaged.has(oid)).toBe(false)
          expect(encode(answer.text)).toEqual(stored)
        }
        if (stored === null) expect(answer).toEqual({ kind: 'unknown', why: 'missing' })
        else if (!damaged.has(oid)) expect(answer.kind === 'too-large' ? answer.size : null).toBe(stored.length > bound ? stored.length : null)
        if (damaged.has(oid)) expect(answer.kind).not.toBe('text')
      }
    }
  })

  test('without crypto.subtle every text is unknown (mismatch), nothing is fetched raw, and a binary blob is still binary', async () => {
    const { objects, commit, fake, request } = await repository({ 'a.txt': 'a\n', 'big.txt': LARGE, 'bin.dat': Uint8Array.from([0, 1]) })
    const { github, store } = connect(fake.fetch)
    await github.blobs(REPO).getBlobs([request('a.txt')])
    vi.stubGlobal('crypto', {})
    const before = fake.requests.length
    const answers = await connect(fake.fetch, { store }).github.blobs(REPO).getBlobs([request('a.txt'), request('big.txt'), request('bin.dat')])
    expect(answers.get(objects.oid(commit, 'a.txt'))).toEqual({ kind: 'unknown', why: 'mismatch' })
    expect(answers.get(objects.oid(commit, 'big.txt'))).toEqual({ kind: 'unknown', why: 'mismatch' })
    expect(answers.get(objects.oid(commit, 'bin.dat'))).toEqual({ kind: 'binary' })
    expect(fake.requests.slice(before).map((entry) => entry.endpoint)).toEqual(['blobs'])
  })
})

describe('blob source: requests and the cache', () => {
  test('250 blobs go in batches of 100, 100 and 50, and ids asked twice cost one alias; an empty call sends nothing', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 250; i++) files[`f${i}.txt`] = `file ${i}\n`
    const { fake, request } = await repository(files)
    const { github } = connect(fake.fetch)
    const source = github.blobs(REPO)
    expect((await source.getBlobs([])).size).toBe(0)
    expect(fake.requests).toHaveLength(0)
    const requests = Object.keys(files).map((path) => request(path))
    const answers = await source.getBlobs([...requests, ...requests.slice(0, 40)])
    expect(answers.size).toBe(250)
    expect([...answers.values()].every((answer) => answer.kind === 'text')).toBe(true)
    expect(aliases(fake)).toEqual([100, 100, 50])
  })

  test('a verified blob is asked for once: a second call, and a new client over the same store, make no request; unknown is asked again', async () => {
    const { fake, request } = await repository({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const { github, store } = connect(fake.fetch)
    const requests = [request('a.txt'), request('b.txt'), { oid: NO_BLOB, maxBytes: BUDGET }]
    const first = await github.blobs(REPO).getBlobs(requests)
    expect(await github.blobs(REPO).getBlobs(requests)).toEqual(first)
    expect(await connect(fake.fetch, { store }).github.blobs(REPO).getBlobs(requests)).toEqual(first)
    expect(aliases(fake)).toEqual([3, 1, 1])
    expect((await store.getMany('blob', [NO_BLOB]))[0]).toBeUndefined()
  })

  test('a cached text that does not hash to its key, or is not of the stored shape, is a miss and is fetched again', async () => {
    const { objects, commit, fake, request } = await repository({ 'a.txt': 'right\n', 'b.txt': 'b\n' })
    const a = objects.oid(commit, 'a.txt')
    const b = objects.oid(commit, 'b.txt')
    const { github, store } = connect(fake.fetch)
    await store.putMany('blob', [
      [a, { size: 6, text: 'wrong\n' }],
      [b, 'not an entry'],
    ])
    const answers = await github.blobs(REPO).getBlobs([request('a.txt'), request('b.txt')])
    expect(answers.get(a)).toEqual({ kind: 'text', text: 'right\n' })
    expect(answers.get(b)).toEqual({ kind: 'text', text: 'b\n' })
    expect(aliases(fake)).toEqual([2])
    expect((await store.getMany('blob', [a]))[0]).toEqual({ size: 6, text: 'right\n' })
  })

  test('when a later request fails the call rejects and what the requests before it brought is in the store: a verified text, and the size of a blob not yet read', async () => {
    const files: Record<string, string> = { 'big.txt': LARGE }
    for (let i = 0; i < 150; i++) files[`f${i}.txt`] = `file ${i}\n`
    const { objects, commit, fake, request } = await repository(files)
    fake.inject({ on: 'blobs', after: 1, respond: 'network-error' })
    const { github, store } = connect(fake.fetch)
    const error = await github.blobs(REPO).getBlobs(Object.keys(files).map((path) => request(path))).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'network' })
    const stored = await store.getMany('blob', [objects.oid(commit, 'f0.txt'), objects.oid(commit, 'f120.txt'), objects.oid(commit, 'big.txt')])
    expect(stored).toEqual([{ size: 7, text: 'file 0\n' }, undefined, { size: LARGE.length }])
  })

  test('a raw 403 that is a rate limit rejects the call with its reset time; fails if the blob is reported unknown', async () => {
    const { fake, request } = await repository({ 'big.txt': LARGE })
    fake.inject({
      on: 'blob-raw',
      respond: { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' }, body: '{"message":"API rate limit exceeded"}' },
    })
    const error = await connect(fake.fetch).github.blobs(REPO).getBlobs([request('big.txt')]).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'rate-limited', resetAt: 1_700_000_000_000 })
  })

  test('without a token a cached blob is still answered and an uncached one rejects unauthorized with no request', async () => {
    const { objects, commit, fake, request } = await repository({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const { github, store } = connect(fake.fetch)
    await github.blobs(REPO).getBlobs([request('a.txt')])
    const before = fake.requests.length
    const signedOut = connect(fake.fetch, { store, token: null }).github
    const cached = await signedOut.blobs(REPO).getBlobs([request('a.txt')])
    expect(cached.get(objects.oid(commit, 'a.txt'))).toEqual({ kind: 'text', text: 'a\n' })
    const error = await signedOut.blobs(REPO).getBlobs([request('a.txt'), request('b.txt')]).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'unauthorized' })
    expect(fake.requests).toHaveLength(before)
  })

  test('the document depends on the number of blobs alone, and ids travel as variables', async () => {
    const { objects, commit, fake, request } = await repository({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await connect(fake.fetch).github.blobs(REPO).getBlobs([request('a.txt'), request('b.txt')])
    const sent = JSON.parse(fake.requests[0].body ?? '') as { query: string; variables: Record<string, string> }
    expect(sent.query).toBe(blobsQuery(2))
    expect(sent.variables).toEqual({ owner: 'example', name: 'repo', o0: objects.oid(commit, 'a.txt'), o1: objects.oid(commit, 'b.txt') })
  })

  test('an aborted signal rejects as aborted before any request', async () => {
    const { fake, request } = await repository({ 'a.txt': 'a\n' })
    const controller = new AbortController()
    controller.abort()
    const error = await connect(fake.fetch).github.blobs(REPO, controller.signal).getBlobs([request('a.txt')]).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'aborted' })
    expect(fake.requests).toHaveLength(0)
  })
})
