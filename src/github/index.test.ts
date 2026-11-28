import { describe, expect, test } from 'vitest'
import type { BlobRequest, CommitSha } from '../core/types.ts'
import { createFakeGitHub } from '../testing/fake-github.ts'
import type { PullRequestFixture } from '../testing/types.ts'
import { createMemoryStore } from './index.ts'
import * as github from './index.ts'
import { REPO, TOKEN, brokenStore, connect, createObjects, ids, lines, walk } from './test-support.ts'
import type { CacheKind, CacheStore, GitHub, GitHubModule, PullRef } from './types.ts'

const PR: PullRef = { repo: REPO, number: 7 }
const T0 = Date.parse('2024-03-01T10:00:00Z')
const LARGE = 'a line of a large file\n'.repeat(30_000)
const BUDGET = 4 * 1024 * 1024

/// A pull request shaped like the example: one target tip, two heads, five
/// directory levels, a file over 512,000 bytes, and a directory only the new head has.
async function example() {
  const objects = createObjects()
  const files = {
    'README.md': '# readme\n',
    'big.lock': LARGE,
    'src/a/b/c/deep.c': lines(40),
    'src/a/b/near.c': lines(20),
    'src/a/other.c': lines(10),
    'src/we"ird) name.c': 'odd\n',
  }
  const base = await objects.add(files)
  const h1 = await objects.add({ ...files, 'src/a/b/c/deep.c': lines(40, 'old') }, { parents: [base], message: 'first try' })
  const h2 = await objects.add(
    { ...files, 'src/a/b/c/deep.c': lines(40, 'new'), 'big.lock': `${LARGE}more\n`, 'src/a/b/added/new.c': 'new\n' },
    { parents: [base], message: 'second try' },
  )
  const fixture: PullRequestFixture = {
    pr: PR,
    title: 'An example',
    author: 'octo',
    state: 'OPEN',
    createdAt: T0,
    closedAt: null,
    mergedAt: null,
    baseRefName: 'main',
    baseRefOid: base,
    headRefName: 'feature',
    headRefOid: h2,
    headRepository: REPO,
    commitCount: 1,
    events: [{ kind: 'head-force-pushed', at: T0 + 60_000, actor: 'octo', before: h1, after: h2 }],
    activity: [
      { kind: 'created', before: null, after: h1, at: T0 - 60_000, actor: 'octo' },
      { kind: 'force-push', before: h1, after: h2, at: T0 + 60_000, actor: 'octo' },
    ],
  }
  const fake = createFakeGitHub(REPO, objects)
  fake.addPullRequest(fixture)
  return { objects, fake, base, h1, h2 }
}

/// Everything a comparison of the two heads reads, in the order the session reads it.
async function load(client: GitHub, base: CommitSha) {
  const snapshot = await client.pullRequest(PR)
  const h1 = snapshot.activity.status === 'unavailable' ? null : snapshot.activity.entries[1].after
  if (h1 === null) throw new Error('the fixture has an old head')
  const old = await client.version(REPO, snapshot.baseRefOid, h1)
  const next = await client.version(REPO, snapshot.baseRefOid, snapshot.headRefOid)
  if (old.kind !== 'found' || next.kind !== 'found') throw new Error('both versions have a base')
  const commits = [...new Set([old.mergeBase, h1, next.mergeBase, snapshot.headRefOid])]
  const dirs = new Set([''])
  for (const path of [...old.meta.paths, ...next.meta.paths]) {
    const segments = path.split('/')
    for (let depth = 1; depth < segments.length; depth++) dirs.add(segments.slice(0, depth).join('/'))
  }
  const ahead = commits.flatMap((commit) => [...dirs].map((dir) => ({ commit, dir })))
  const { listings } = await walk(client.trees(REPO, undefined, ahead), commits)
  const wanted = new Map<string, BlobRequest>()
  for (const listing of listings.values()) {
    for (const entry of listing.entries.values()) if (entry.type === 'blob') wanted.set(entry.oid, { oid: entry.oid, maxBytes: BUDGET })
  }
  const blobs = await client.blobs(REPO).getBlobs([...wanted.values()])
  return { base, snapshot, old, next, listings, blobs }
}

function recordingStore(inner: CacheStore) {
  const written: { kind: CacheKind; key: string; value: unknown }[] = []
  const store: CacheStore = {
    getMany: (kind, keys) => inner.getMany(kind, keys),
    putMany: (kind, entries) => {
      for (const [key, value] of entries) written.push({ kind, key, value })
      return inner.putMany(kind, entries)
    },
    clear: () => inner.clear(),
  }
  return { store, written }
}

describe('the client as a whole', () => {
  test('the module exports what the contract names', () => {
    const module: GitHubModule = github
    expect(Object.keys(module).sort()).toEqual(['createGitHub', 'createIdbStore', 'createMemoryStore'])
  })

  test('over a full run every request goes to https://api.github.com and the token is in the Authorization header and nowhere else: no URL, body, other header or cache entry', async () => {
    const { fake, base } = await example()
    const { store, written } = recordingStore(createMemoryStore())
    const loaded = await load(connect(fake.fetch, { store }).github, base)
    expect(loaded.blobs.size).toBeGreaterThan(5)
    expect(fake.requests.length).toBeGreaterThan(5)
    for (const request of fake.requests) {
      expect(request.url.startsWith('https://api.github.com/')).toBe(true)
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`)
      expect(request.url).not.toContain(TOKEN)
      expect(request.body ?? '').not.toContain(TOKEN)
      for (const [name, value] of Object.entries(request.headers)) {
        if (name !== 'Authorization') expect(`${name}${value}`).not.toContain(TOKEN)
      }
    }
    // The fake serves no URL that a response names (Link, html_url, diff_url): following one would show here.
    expect(fake.requests.map((request) => request.endpoint)).not.toContain('other')
    expect(written.length).toBeGreaterThan(10)
    const stored = JSON.stringify(written, (_key, value: unknown) => (value instanceof Map ? [...value] : value))
    expect(stored).not.toContain(TOKEN)
  })

  test('the example costs 2 history and 2 compare requests, 2 tree requests for its 18 listings, 1 blob batch, and 1 raw request for each of its two blobs over 512,000 bytes; a second load of the same thing costs the 2 history requests', async () => {
    const { objects, fake, base, h2 } = await example()
    const { github: client, store } = connect(fake.fetch)
    const first = await load(client, base)
    expect(fake.requests.map((request) => request.endpoint)).toEqual([
      'pull-request',
      'activity',
      'compare',
      'compare',
      'trees',
      'trees',
      'blobs',
      'blob-raw',
      'blob-raw',
    ])
    expect(first.listings.has(`${h2}:src/a/b/added`)).toBe(true)
    expect(first.blobs.get(objects.oid(h2, 'big.lock'))).toEqual({ kind: 'text', text: `${LARGE}more\n` })

    const before = fake.requests.length
    const second = await load(connect(fake.fetch, { store }).github, base)
    expect(second).toEqual(first)
    expect(fake.requests.slice(before).map((request) => request.endpoint)).toEqual(['pull-request', 'activity'])
  })

  test('a listing says nothing of sizes, so a size budget is applied as the blobs answer: those over it are too large with their real size, and cost no raw request', async () => {
    const { objects, fake, h2 } = await example()
    const { github: client } = connect(fake.fetch)
    const { listings } = await walk(client.trees(REPO), [h2])
    const blobs = [...listings.values()].flatMap((listing) => [...listing.entries.values()].filter((entry) => entry.type === 'blob'))
    expect(blobs.length).toBeGreaterThan(5)
    for (const entry of blobs) expect(Object.keys(entry).sort()).toEqual(['mode', 'oid', 'type'])
    expect(fake.requests.every((request) => request.endpoint === 'trees' && !(request.body ?? '').includes('size'))).toBe(true)

    const before = fake.requests.length
    const budget = 100
    const answers = await client.blobs(REPO).getBlobs(blobs.map(({ oid }) => ({ oid, maxBytes: budget })))
    expect(fake.requests.slice(before).map((request) => request.endpoint)).toEqual(['blobs'])
    const sizes = blobs.map(({ oid }) => objects.blob(oid)?.length ?? 0)
    expect(sizes.some((size) => size > 512_000) && sizes.some((size) => size > budget && size < 512_000) && sizes.some((size) => size <= budget)).toBe(true)
    blobs.forEach(({ oid }, index) => {
      const answer = answers.get(oid)
      if (sizes[index] > budget) expect(answer).toEqual({ kind: 'too-large', size: sizes[index] })
      else expect(answer?.kind).toBe('text')
    })
  })

  test('a store whose every operation fails changes no result: the same answers, from more requests', async () => {
    const { fake, base } = await example()
    const reference = await load(connect(fake.fetch).github, base)
    const broken = connect(fake.fetch, { store: brokenStore() }).github
    expect(await load(broken, base)).toEqual(reference)
    expect(await load(broken, base)).toEqual(reference)
    expect(await broken.cachedPullRequest(PR)).toBeNull()
    await expect(broken.forget()).resolves.toBeUndefined()
  })

  test('forget empties the cache: nothing stored is answered afterwards', async () => {
    const { fake, base } = await example()
    const { github: client, store } = connect(fake.fetch)
    const loaded = await load(client, base)
    expect(await client.cachedPullRequest(PR)).toEqual(loaded.snapshot)
    await client.forget()
    expect(await client.cachedPullRequest(PR)).toBeNull()
    for (const kind of ['tree', 'blob', 'path', 'range', 'meta', 'pull'] as const) {
      const keys = kind === 'pull' ? ['example/repo#7'] : kind === 'range' ? [`${base}...${loaded.snapshot.headRefOid}`] : [...loaded.blobs.keys(), ...loaded.listings.keys()]
      expect((await store.getMany(kind, keys)).every((value) => value === undefined)).toBe(true)
    }
    const before = fake.requests.length
    await load(client, base)
    expect(fake.requests.length - before).toBe(9)
  })

  test('nothing is stored for a user who has signed out: whichever answer is on its way when the cache is forgotten or the token goes, it is not written; falsified by private text left in the cache', async () => {
    const whole = await example()
    await load(connect(whole.fake.fetch).github, whole.base)
    const requests = whole.fake.requests.length
    expect(requests).toBeGreaterThan(8)

    for (const how of ['forgotten here', 'signed out in another tab'] as const) {
      for (let at = 0; at < requests; at++) {
        const { fake, base } = await example()
        const { store, written } = recordingStore(createMemoryStore())
        let token: string | null = TOKEN
        let sent = 0
        let storedBefore = -1
        const client: GitHub = github.createGitHub({
          token: () => token,
          store,
          ids,
          now: () => 0,
          fetch: async (url, init) => {
            if (storedBefore >= 0) throw new TypeError('aborted with the sign-out')
            const response = await fake.fetch(url, init)
            if (sent++ === at) {
              storedBefore = written.length
              if (how === 'forgotten here') void client.forget()
              else token = null
            }
            return response
          },
        })
        await load(client, base).catch(() => {})
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(storedBefore, `${how}, request ${at}`).toBeGreaterThanOrEqual(0)
        expect(written.length, `${how}, request ${at}`).toBe(storedBefore)
      }
    }
  })

  test('without a token what is cached is still answered and everything else rejects unauthorized, with no request', async () => {
    const { fake, base, h1, h2 } = await example()
    const { github: client, store } = connect(fake.fetch)
    const loaded = await load(client, base)
    const before = fake.requests.length
    const signedOut = connect(fake.fetch, { store, token: null }).github
    expect(await signedOut.cachedPullRequest(PR)).toEqual(loaded.snapshot)
    expect(await signedOut.version(REPO, base, h2)).toEqual(loaded.next)
    expect(await signedOut.mergeBase(REPO, base, h1)).toMatchObject({ kind: 'found', mergeBase: base })
    const rejections = await Promise.all(
      [signedOut.pullRequest(PR), signedOut.mergeBase(REPO, h1, h2), signedOut.version(REPO, h1, h2)].map((run) =>
        run.then(
          () => 'resolved',
          (error: { name: string; failure: unknown }) => [error.name, error.failure],
        ),
      ),
    )
    expect(rejections).toEqual(Array(3).fill(['GitHubError', { kind: 'unauthorized' }]))
    expect(fake.requests).toHaveLength(before)
  })
})
