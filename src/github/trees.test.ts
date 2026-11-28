import { describe, expect, test } from 'vitest'
import type { TreeAnswer, TreeLookup } from '../core/types.ts'
import { createFakeGitHub } from '../testing/fake-github.ts'
import type { FakeGitHub } from '../testing/types.ts'
import { treesQuery } from './queries.ts'
import { NO_COMMIT, REPO, connect, createObjects, forgetfulStore, lines, walk } from './test-support.ts'
import type { FileSpec, Objects } from './test-support.ts'
import type { FetchLike } from './types.ts'

function treeRequests(fake: FakeGitHub) {
  return fake.requests
    .filter((request) => request.endpoint === 'trees')
    .map((request) => JSON.parse(request.body ?? '') as { query: string; variables: Record<string, string> })
}

function lookupCounts(fake: FakeGitHub): number[] {
  return treeRequests(fake).map((request) => Object.keys(request.variables).length - 2)
}

/// `inner`, counting the requests under way at once.
function gauged(inner: FetchLike) {
  let underWay = 0
  let peak = 0
  const fetch: FetchLike = async (url, init) => {
    underWay++
    peak = Math.max(peak, underWay)
    try {
      await Promise.resolve()
      return await inner(url, init)
    } finally {
      underWay--
    }
  }
  return { fetch, peak: () => peak }
}

function failureOf(error: unknown) {
  return (error as { failure?: unknown }).failure
}

/// What the object store itself says a lookup's answer is.
function expected(objects: Objects, lookup: TreeLookup): TreeAnswer {
  const entry = objects.entry(lookup.commit, lookup.dir)
  if (entry === null) return { kind: 'unknown', why: 'missing' }
  if (entry.type !== 'tree' || (lookup.oid !== undefined && lookup.oid !== entry.oid)) {
    return { kind: 'unknown', why: 'mismatch' }
  }
  return { kind: 'listing', oid: entry.oid, entries: objects.tree(entry.oid)! }
}

const FIVE_LEVELS = { 'top.txt': 'top\n', 'a/one.txt': 'one\n', 'a/b/two.txt': 'two\n', 'a/b/c/three.txt': 'three\n', 'a/b/c/d/four.txt': 'four\n' }
const FIVE_LEVEL_DIRS = ['', 'a', 'a/b', 'a/b/c', 'a/b/c/d']

async function fiveLevels() {
  const objects = createObjects()
  const base = await objects.add(FIVE_LEVELS)
  const head = await objects.add({ ...FIVE_LEVELS, 'a/b/c/d/four.txt': 'four, edited\n' }, { parents: [base] })
  const ahead = [base, head].flatMap((commit) => FIVE_LEVEL_DIRS.map((dir) => ({ commit, dir })))
  return { objects, fake: createFakeGitHub(REPO, objects), base, head, ahead }
}

describe('tree source: listings and unknowns', () => {
  test('a listing is the tree exactly as stored, and says nothing of sizes; fails if an entry or a mode differs, or if the query asks for sizes', async () => {
    const objects = createObjects()
    const commit = await objects.add({
      'readme.txt': lines(3),
      'run.sh': { text: '#!/bin/sh\n', mode: 0o100755 },
      link: { text: 'readme.txt', mode: 0o120000 },
      vendor: { submodule: 'a'.repeat(40) },
      'src/main.c': lines(40),
    })
    const fake = createFakeGitHub(REPO, objects)
    const { github } = connect(fake.fetch)
    const [root, src] = await github.trees(REPO).listTrees([
      { commit, dir: '' },
      { commit, dir: 'src', oid: objects.oid(commit, 'src') },
    ])
    expect(root).toEqual(expected(objects, { commit, dir: '' }))
    expect(src).toEqual(expected(objects, { commit, dir: 'src' }))
    if (root.kind !== 'listing') throw new Error('unreachable')
    expect(root.entries.get('readme.txt')).toEqual({ type: 'blob', mode: 0o100644, oid: objects.oid(commit, 'readme.txt') })
    expect(root.entries.get('run.sh')).toMatchObject({ mode: 0o100755 })
    expect(root.entries.get('link')).toMatchObject({ mode: 0o120000 })
    expect(root.entries.get('vendor')).toEqual({ type: 'commit', mode: 0o160000, oid: 'a'.repeat(40) })
    expect(root.entries.get('src')).toEqual({ type: 'tree', mode: 0o040000, oid: objects.oid(commit, 'src') })
    expect(treeRequests(fake)[0].query).not.toContain('size')
  })

  test('null, a blob where a tree was asked, a wrong tree id and an unknown commit are unknown, each with its reason; fails if any comes back as a listing', async () => {
    const objects = createObjects()
    const commit = await objects.add({ 'f.txt': 'f\n', 'src/a.txt': 'a\n', 'docs/b.txt': 'b\n' })
    const { github } = connect(createFakeGitHub(REPO, objects).fetch)
    const answers = await github.trees(REPO).listTrees([
      { commit, dir: 'no/such/dir' },
      { commit, dir: 'f.txt' },
      { commit, dir: 'src', oid: objects.oid(commit, 'docs') },
      { commit: NO_COMMIT, dir: '' },
      { commit, dir: 'src' },
    ])
    expect(answers.slice(0, 4)).toEqual([
      { kind: 'unknown', why: 'missing' },
      { kind: 'unknown', why: 'mismatch' },
      { kind: 'unknown', why: 'mismatch' },
      { kind: 'unknown', why: 'missing' },
    ])
    expect(answers[4]).toEqual(expected(objects, { commit, dir: 'src' }))
  })

  test('for any list of lookups, answer i is the tree lookup i names, whole, or it is unknown; fails on a listing in the wrong place, an empty listing for a missing directory, or a tree accepted under another id', async () => {
    const objects = createObjects()
    const files: Record<string, FileSpec> = {}
    for (let i = 0; i < 12; i++) files[`d${i % 4}/s${i % 3}/f${i}.txt`] = lines(i + 1)
    const first = await objects.add(files)
    const second = await objects.add({ ...files, 'd1/s1/f1.txt': 'changed\n', 'e/new.txt': 'new\n' })
    const commits = [first, second, NO_COMMIT]
    const dirs = ['', 'd0', 'd1', 'd1/s1', 'd3/s0', 'e', 'missing', 'd1/s1/f1.txt', 'd0/nope']
    let seed = 7
    const random = (bound: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % bound
    }
    for (let round = 0; round < 60; round++) {
      const lookups: TreeLookup[] = Array.from({ length: 1 + random(9) }, () => {
        const commit = commits[random(commits.length)]
        const dir = dirs[random(dirs.length)]
        const real = objects.entry(commit, dir)?.oid
        const other = objects.oid(first, dirs[1 + random(3)])
        const oid = [undefined, real, other][random(3)]
        return oid === undefined ? { commit, dir } : { commit, dir, oid }
      })
      const source = connect(createFakeGitHub(REPO, objects).fetch).github.trees(REPO)
      const answers = await source.listTrees(lookups)
      expect(answers).toHaveLength(lookups.length)
      answers.forEach((answer, index) => {
        const lookup = lookups[index]
        const atPath = expected(objects, { commit: lookup.commit, dir: lookup.dir })
        if (answer.kind === 'listing') {
          // Whole, and the tree that was named: by id when the lookup has one, by path otherwise.
          expect(answer.entries).toEqual(objects.tree(answer.oid))
          expect(answer.oid).toBe(lookup.oid ?? (atPath.kind === 'listing' ? atPath.oid : 'no tree at this path'))
        } else if (lookup.oid === undefined) {
          expect(answer).toEqual(atPath)
        } else {
          expect(atPath.kind === 'listing' && atPath.oid === lookup.oid).toBe(false)
        }
      })
      // What the source holds after a call must not change an answer.
      if (round % 2 === 1) expect(await source.listTrees(lookups)).toEqual(answers)
    }
  })

  test('an error on one alias makes that lookup unknown (failed) and leaves the others; fails if the lookup is answered or the call rejects', async () => {
    const objects = createObjects()
    const commit = await objects.add({ 'a/x.txt': 'x\n', 'b/y.txt': 'y\n' })
    const fake = createFakeGitHub(REPO, objects)
    const good = { __typename: 'Tree', oid: objects.oid(commit, 'b'), entries: [] }
    fake.inject({
      on: 'trees',
      respond: {
        status: 200,
        body: JSON.stringify({
          data: { repository: { t0: null, t1: good } },
          errors: [{ type: 'SERVICE_UNAVAILABLE', path: ['repository', 't0'], message: 'timeout' }],
        }),
      },
    })
    const { github } = connect(fake.fetch)
    const answers = await github.trees(REPO).listTrees([
      { commit, dir: 'a' },
      { commit, dir: 'b' },
    ])
    expect(answers[0]).toEqual({ kind: 'unknown', why: 'failed' })
    expect(answers[1]).toMatchObject({ kind: 'listing', oid: objects.oid(commit, 'b') })
  })

  test('an error that names no alias, and a listing with an id that is not an id, reject the call; fails if either yields answers', async () => {
    const objects = createObjects()
    const commit = await objects.add({ 'a/x.txt': 'x\n' })
    for (const body of [
      { data: { repository: { t0: null } }, errors: [{ message: 'something went wrong' }] },
      { data: { repository: { t0: { __typename: 'Tree', oid: 'not-an-id', entries: [] } } } },
      { data: { repository: { t0: { __typename: 'Tree', oid: 'a'.repeat(40), entries: [{ name: 'a/b', type: 'blob', mode: 33188, oid: 'b'.repeat(40), size: 1 }] } } } },
      { data: { repository: {} } },
    ]) {
      const fake = createFakeGitHub(REPO, objects)
      fake.inject({ on: 'trees', respond: { status: 200, body: JSON.stringify(body) } })
      const { github } = connect(fake.fetch)
      const error = await github.trees(REPO).listTrees([{ commit, dir: 'a' }]).catch((reason: unknown) => reason)
      expect((error as Error).name).toBe('GitHubError')
      expect(['graphql', 'malformed']).toContain((failureOf(error) as { kind: string }).kind)
    }
  })
})

describe('tree source: requests', () => {
  test('lookups go 10 to a request with at most 6 requests under way: 48 make 5 requests, 450 make 45, answered in the order asked; fails on any other split or on a seventh request under way', async () => {
    const objects = createObjects()
    const files: Record<string, string> = {}
    for (let i = 0; i < 450; i++) files[`d${i}/f.txt`] = `${i}\n`
    const commit = await objects.add(files)
    const lookups = Array.from({ length: 450 }, (_, i) => ({ commit, dir: `d${i}` }))

    const few = createFakeGitHub(REPO, objects)
    const fewGauge = gauged(few.fetch)
    await connect(fewGauge.fetch).github.trees(REPO).listTrees(lookups.slice(0, 48))
    expect(lookupCounts(few)).toEqual([10, 10, 10, 10, 8])
    expect(fewGauge.peak()).toBe(5)

    const fake = createFakeGitHub(REPO, objects)
    const gauge = gauged(fake.fetch)
    const answers = await connect(gauge.fetch).github.trees(REPO).listTrees(lookups)
    expect(answers.every((answer, i) => answer.kind === 'listing' && answer.oid === objects.oid(commit, `d${i}`))).toBe(true)
    expect(lookupCounts(fake)).toEqual(Array.from({ length: 45 }, () => 10))
    expect(gauge.peak()).toBe(6)
    const asked = treeRequests(fake).flatMap((request) => Object.values(request.variables).slice(2))
    expect(asked.sort()).toEqual(lookups.map(({ dir }) => `${commit}:${dir}`).sort())
  })

  test('duplicate lookups cost one alias and an empty call sends nothing; fails if a repeated directory is asked twice', async () => {
    const objects = createObjects()
    const commit = await objects.add({ 'a/x.txt': 'x\n' })
    const fake = createFakeGitHub(REPO, objects)
    const { github } = connect(fake.fetch)
    const source = github.trees(REPO)
    expect(await source.listTrees([])).toEqual([])
    expect(fake.requests).toHaveLength(0)
    const lookup = { commit, dir: 'a' }
    const answers = await source.listTrees([lookup, lookup, { ...lookup, oid: objects.oid(commit, 'a') }])
    expect(answers[0]).toEqual(expected(objects, lookup))
    expect(answers[1]).toBe(answers[0])
    expect(answers[2]).toBe(answers[0])
    expect(treeRequests(fake).map((request) => request.variables)).toEqual([
      { owner: 'example', name: 'repo', e0: `${commit}:a` },
    ])
  })

  test('a second identical call makes no request, also when the store drops every write; fails if a listing is asked for twice', async () => {
    for (const store of [undefined, forgetfulStore()]) {
      const { objects, fake, base, head } = await fiveLevels()
      const { github } = connect(fake.fetch, { store })
      const source = github.trees(REPO)
      const lookups = [base, head].flatMap((commit) => [
        { commit, dir: '' },
        { commit, dir: 'a', oid: objects.oid(commit, 'a') },
      ])
      const first = await source.listTrees(lookups)
      const second = await source.listTrees(lookups)
      expect(second).toEqual(first)
      expect(treeRequests(fake)).toHaveLength(1)
    }
  })

  test('a null is asked again, and is never cached; fails if "missing" is remembered', async () => {
    const objects = createObjects()
    const commit = await objects.add({ 'a/x.txt': 'x\n' })
    const fake = createFakeGitHub(REPO, objects)
    const { github, store } = connect(fake.fetch)
    const source = github.trees(REPO)
    const lookups = [{ commit: NO_COMMIT, dir: '' }, { commit, dir: 'gone' }]
    expect(await source.listTrees(lookups)).toEqual([
      { kind: 'unknown', why: 'missing' },
      { kind: 'unknown', why: 'missing' },
    ])
    await source.listTrees(lookups)
    expect(treeRequests(fake)).toHaveLength(2)
    expect(await store.getMany('path', [`${NO_COMMIT}:`, `${commit}:gone`])).toEqual([undefined, undefined])
  })

  test('when one request fails the call rejects, no request is started after it, and the listings of the requests that succeeded are in the store; fails if they are lost or the failure is swallowed', async () => {
    const objects = createObjects()
    const files: Record<string, string> = {}
    for (let i = 0; i < 450; i++) files[`d${i}/f.txt`] = `${i}\n`
    const commit = await objects.add(files)
    const fake = createFakeGitHub(REPO, objects)
    fake.inject({ on: 'trees', after: 1, respond: { status: 502, body: 'Bad Gateway' } })
    const { github, store } = connect(fake.fetch)
    const lookups = Array.from({ length: 450 }, (_, i) => ({ commit, dir: `d${i}` }))
    const error = await github.trees(REPO).listTrees(lookups).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'http', status: 502 })
    // Six were under way when the second failed; each of the others may have started one more before it did.
    const sent = treeRequests(fake).length
    expect(sent).toBeGreaterThanOrEqual(6)
    expect(sent).toBeLessThanOrEqual(11)
    const stored = await store.getMany('tree', lookups.map(({ dir }) => objects.oid(commit, dir)))
    expect(stored.slice(0, 20).map((value) => value !== undefined)).toEqual([...Array.from({ length: 10 }, () => true), ...Array.from({ length: 10 }, () => false)])

    // A new source over the same store asks only for what the failed call did
    // not get. Requests that were under way when the call rejected may still
    // have been storing their listings.
    const again = await github.trees(REPO).listTrees(lookups)
    expect(again.every((answer) => answer.kind === 'listing')).toBe(true)
    const resent = lookupCounts(fake).slice(sent).reduce((sum, count) => sum + count, 0)
    expect(resent).toBeGreaterThanOrEqual(450 - (sent - 1) * 10)
    expect(resent).toBeLessThanOrEqual(440)
  })

  test('listings are cached by tree id and by "<sha>:<dir>", so a new source answers a root without a request; a damaged cache entry is a miss', async () => {
    const { objects, fake, base } = await fiveLevels()
    const { github, store } = connect(fake.fetch)
    const root = { commit: base, dir: '' }
    const below = { commit: base, dir: 'a', oid: objects.oid(base, 'a') }
    const first = await github.trees(REPO).listTrees([root, below])
    expect(await github.trees(REPO).listTrees([root, below])).toEqual(first)
    expect(treeRequests(fake)).toHaveLength(1)

    await store.putMany('tree', [[objects.oid(base, 'a'), { oid: objects.oid(base, 'a'), entries: 'not a list' }]])
    await store.putMany('path', [[`${base}:`, 12345]])
    expect(await github.trees(REPO).listTrees([root, below])).toEqual(first)
    expect(treeRequests(fake)).toHaveLength(2)

    // A listing stored under another tree's id is not that tree.
    const [rootStored] = await store.getMany('tree', [objects.oid(base, '')])
    await store.putMany('tree', [[objects.oid(base, 'a'), rootStored]])
    expect(await github.trees(REPO).listTrees([below])).toEqual([first[1]])
    expect(treeRequests(fake)).toHaveLength(3)
  })

  test('without a token a cached listing is still answered and an uncached one rejects unauthorized with no request', async () => {
    const { fake, base, head } = await fiveLevels()
    const { github, store } = connect(fake.fetch)
    const cached = await github.trees(REPO).listTrees([{ commit: base, dir: '' }])
    const before = fake.requests.length
    const signedOut = connect(fake.fetch, { store, token: null }).github
    expect(await signedOut.trees(REPO).listTrees([{ commit: base, dir: '' }])).toEqual(cached)
    const error = await signedOut.trees(REPO).listTrees([{ commit: head, dir: 'a' }]).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'unauthorized' })
    expect(fake.requests).toHaveLength(before)
  })

  test('a directory name holding a quote, `")` and a newline changes no query text and arrives whole as a variable', async () => {
    const objects = createObjects()
    const odd = 'we"ird") { repository(owner: "x") }\n$e0 \\ é'
    const commit = await objects.add({ [`${odd}/f.txt`]: 'f\n', 'plain/f.txt': 'g\n' })
    const fake = createFakeGitHub(REPO, objects)
    const { github } = connect(fake.fetch)
    const [answer] = await github.trees(REPO).listTrees([{ commit, dir: odd }])
    expect(answer).toEqual(expected(objects, { commit, dir: odd }))
    await github.trees(REPO).listTrees([{ commit, dir: 'plain' }])
    const [first, second] = treeRequests(fake)
    expect(first.query).toBe(treesQuery(1))
    expect(second.query).toBe(first.query)
    expect(first.variables.e0).toBe(`${commit}:${odd}`)
  })

  test('a signal that has aborted rejects the call as aborted, with no request', async () => {
    const { fake, base } = await fiveLevels()
    const controller = new AbortController()
    controller.abort()
    const { github } = connect(fake.fetch)
    const error = await github.trees(REPO, controller.signal).listTrees([{ commit: base, dir: '' }]).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'aborted' })
    expect(fake.requests).toHaveLength(0)
  })
})

describe('tree source: the prefetch (G4a)', () => {
  test('with ahead naming every directory, a five-level walk costs one request; fails if the walk asks again', async () => {
    const { fake, base, head, ahead } = await fiveLevels()
    const { github } = connect(fake.fetch)
    const walked = await walk(github.trees(REPO, undefined, ahead), [base, head])
    expect(walked.levels).toBe(5)
    expect(walked.listings.size).toBe(10)
    expect(treeRequests(fake)).toHaveLength(1)
  })

  test('a directory ahead did not name costs one more request, for its level alone', async () => {
    const { fake, base, head, ahead } = await fiveLevels()
    const { github } = connect(fake.fetch)
    const partial = ahead.filter((lookup) => lookup.dir !== 'a/b/c')
    await walk(github.trees(REPO, undefined, partial), [base, head])
    const requests = treeRequests(fake)
    expect(requests).toHaveLength(2)
    expect(Object.values(requests[1].variables).slice(2).sort()).toEqual([`${base}:a/b/c`, `${head}:a/b/c`].sort())
  })

  test('an ahead request that fails changes no answer, is not repeated, and the walk then costs one request per level', async () => {
    const { objects, fake, base, head, ahead } = await fiveLevels()
    const plain = await walk(connect(createFakeGitHub(REPO, objects).fetch).github.trees(REPO), [base, head])
    fake.inject({ on: 'trees', respond: { status: 504, body: 'Gateway Timeout' } })
    const walked = await walk(connect(fake.fetch).github.trees(REPO, undefined, ahead), [base, head])
    expect(walked).toEqual(plain)
    expect(walked.listings.size).toBe(10)
    expect(treeRequests(fake)).toHaveLength(1 + 5)
  })

  test('ahead lookups that answer null give no unknown, are not kept, and the walk still lists every directory it has', async () => {
    const { objects, fake, base, head } = await fiveLevels()
    const guess = [base, head].flatMap((commit) => ['', 'a', 'nowhere', 'a/b/nope', 'top.txt'].map((dir) => ({ commit, dir })))
    const { github, store } = connect(fake.fetch)
    const walked = await walk(github.trees(REPO, undefined, guess), [base, head])
    expect(walked.listings.size).toBe(10)
    // One request for the guess, then one each for the three levels it did not cover.
    expect(treeRequests(fake)).toHaveLength(1 + 3)
    expect(await store.getMany('path', [`${base}:nowhere`, `${base}:top.txt`])).toEqual([undefined, undefined])
    expect((await store.getMany('path', [`${base}:a`]))[0]).toBe(objects.oid(base, 'a'))
  })

  test('with every listing cached no request is sent, ahead or not', async () => {
    const { fake, base, head, ahead } = await fiveLevels()
    const { github } = connect(fake.fetch)
    await walk(github.trees(REPO), [base, head])
    const before = fake.requests.length
    await walk(github.trees(REPO, undefined, ahead), [base, head])
    await walk(github.trees(REPO), [base, head])
    expect(fake.requests).toHaveLength(before)
  })

  test('an abort during the ahead request rejects the call as aborted', async () => {
    const { fake, base, head, ahead } = await fiveLevels()
    const controller = new AbortController()
    const { github } = connect((url, init) => {
      controller.abort()
      return fake.fetch(url, init)
    })
    const error = await walk(github.trees(REPO, controller.signal, ahead), [base, head]).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'aborted' })
    expect(fake.requests).toHaveLength(1)
  })

  test('ahead is spread over requests like any other lookups, and only those the source does not hold are sent', async () => {
    const objects = createObjects()
    const files: Record<string, string> = {}
    for (let i = 0; i < 260; i++) files[`d${i}/f.txt`] = `${i}\n`
    const commit = await objects.add(files)
    const fake = createFakeGitHub(REPO, objects)
    const gauge = gauged(fake.fetch)
    const { github } = connect(gauge.fetch)
    await github.trees(REPO).listTrees(Array.from({ length: 30 }, (_, i) => ({ commit, dir: `d${i}` })))
    const ahead = [{ commit, dir: '' }, ...Array.from({ length: 260 }, (_, i) => ({ commit, dir: `d${i}` }))]
    const [root] = await github.trees(REPO, undefined, ahead).listTrees([{ commit, dir: '' }])
    expect(root.kind).toBe('listing')
    expect(lookupCounts(fake).slice(3)).toEqual([...Array.from({ length: 23 }, () => 10), 1])
    expect(gauge.peak()).toBe(6)
  })
})
