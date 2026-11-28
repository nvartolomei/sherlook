import { describe, expect, test } from 'vitest'
import type { CommitSha } from '../core/types.ts'
import { createFakeGitHub } from '../testing/fake-github.ts'
import type { FakeGitHub } from '../testing/types.ts'
import { NO_COMMIT, REPO, TOKEN, connect, createObjects } from './test-support.ts'
import type { Objects } from './test-support.ts'

function failureOf(error: unknown) {
  return (error as { failure?: unknown }).failure
}

function compareUrls(fake: FakeGitHub): string[] {
  return fake.requests.filter((request) => request.endpoint === 'compare').map((request) => request.url)
}

/// `count` commits on top of `parent`, each changing one file, oldest first.
async function chain(objects: Objects, count: number, parent: CommitSha, label: string): Promise<CommitSha[]> {
  const commits: CommitSha[] = []
  for (let i = 1; i <= count; i++) {
    commits.push(
      await objects.add(
        { 'base.txt': 'base\n', [`${label}.txt`]: `${label} ${i}\n` },
        {
          parents: [commits[commits.length - 1] ?? parent],
          message: `${label} ${i}\n\nbody of ${label} ${i}`,
          authorName: `Author ${label}`,
          authorEmail: `${label}@example.org`,
          authorDate: `2024-02-01T00:${String(i % 60).padStart(2, '0')}:00Z`,
        },
      ),
    )
  }
  return commits
}

/// root - t1 - t2 (tip)
///      \ h1 - h2 - h3 (head)
async function forked() {
  const objects = createObjects()
  const root = await objects.add({ 'base.txt': 'base\n' })
  const tips = await chain(objects, 2, root, 'tip')
  const heads = await chain(objects, 3, root, 'head')
  return { objects, fake: createFakeGitHub(REPO, objects), root, tip: tips[1], head: heads[2], heads }
}

describe('ranges: the two compare calls', () => {
  test('mergeBase asks compare/{tip}...{head}?per_page=1&page=2 and returns the merge base, ahead and behind', async () => {
    const { fake, root, tip, head } = await forked()
    const { github } = connect(fake.fetch)
    expect(await github.mergeBase(REPO, tip, head)).toEqual({ kind: 'found', mergeBase: root, aheadBy: 3, behindBy: 2 })
    expect(compareUrls(fake)).toEqual([`https://api.github.com/repos/example/repo/compare/${tip}...${head}?per_page=1&page=2`])
  })

  test('version asks ?per_page=100&page=1 and returns the range with commits oldest first, their facts, and the file list as paths', async () => {
    const { objects, fake, root, tip, head, heads } = await forked()
    const { github } = connect(fake.fetch)
    const answer = await github.version(REPO, tip, head)
    expect(compareUrls(fake)).toEqual([`https://api.github.com/repos/example/repo/compare/${tip}...${head}?per_page=100&page=1`])
    if (answer.kind !== 'found') throw new Error('expected a range')
    expect(answer).toMatchObject({ mergeBase: root, aheadBy: 3, behindBy: 2 })
    expect(answer.meta.commits.map((commit) => commit.sha)).toEqual(heads)
    expect(answer.meta.commits[0]).toEqual({
      sha: heads[0],
      message: 'head 1\n\nbody of head 1',
      authorName: 'Author head',
      authorEmail: 'head@example.org',
      authorDate: '2024-02-01T00:01:00Z',
      tree: objects.commit(heads[0])?.tree,
      parents: [root],
    })
    expect(answer.meta.paths).toEqual(['head.txt'])
    expect(answer.meta.renames).toEqual({ complete: true, previous: new Map() })
  })

  test('every commit carries its parents as the repository has them, first parent first: one, two for a merge, none for a root', async () => {
    const objects = createObjects()
    const root = await objects.add({ 'base.txt': 'base\n' })
    const [plain] = await chain(objects, 1, root, 'head')
    const otherRoot = await objects.add({ 'other.txt': 'other\n' })
    const merge = await objects.add({ 'base.txt': 'base\n', 'other.txt': 'other\n' }, { parents: [otherRoot, plain] })
    const head = await objects.add({ 'base.txt': 'base\n', 'other.txt': 'more\n' }, { parents: [merge] })
    const answer = await connect(createFakeGitHub(REPO, objects).fetch).github.version(REPO, root, head)
    if (answer.kind !== 'found') throw new Error('expected a range')
    const parents = new Map(answer.meta.commits.map((commit) => [commit.sha, commit.parents]))
    expect(parents).toEqual(
      new Map([
        [otherRoot, []],
        [plain, [root]],
        [merge, [otherRoot, plain]],
        [head, [merge]],
      ]),
    )
  })

  test('a commit without a list of parents, or with a parent that is not a SHA, is malformed: it is never read as a root commit', async () => {
    const { objects, fake, root, heads } = await forked()
    const listed = (parents: unknown) => ({
      merge_base_commit: { sha: root },
      ahead_by: 1,
      behind_by: 0,
      total_commits: 1,
      commits: [{ sha: heads[0], commit: { message: 'head 1', author: null, tree: { sha: objects.commit(heads[0])?.tree } }, ...(parents === undefined ? {} : { parents }) }],
    })
    const { github, store } = connect(fake.fetch)
    for (const parents of [undefined, null, [{ sha: 'main' }], [root], [{}]]) {
      fake.inject({ on: 'compare', respond: { status: 200, body: JSON.stringify(listed(parents)) } })
      const error = await github.version(REPO, root, heads[0]).catch((reason: unknown) => reason)
      expect(failureOf(error)).toEqual({ kind: 'malformed' })
    }
    expect(await store.getMany('meta', [`${root}...${heads[0]}`])).toEqual([undefined])
    fake.inject({ on: 'compare', respond: { status: 200, body: JSON.stringify(listed([{ sha: root.toUpperCase() }])) } })
    expect(await github.version(REPO, root, heads[0])).toMatchObject({ kind: 'found', meta: { commits: [{ sha: heads[0], parents: [root] }] } })
  })

  test('404 is the value not-found, for an unknown commit and for commits with no common history, and is asked again', async () => {
    const { objects, fake, tip, head } = await forked()
    const unrelated = await objects.add({ 'other.txt': 'other\n' })
    const { github, store } = connect(fake.fetch)
    expect(await github.mergeBase(REPO, NO_COMMIT, head)).toEqual({ kind: 'not-found' })
    expect(await github.version(REPO, tip, NO_COMMIT)).toEqual({ kind: 'not-found' })
    expect(await github.mergeBase(REPO, unrelated, head)).toEqual({ kind: 'not-found' })
    expect(await github.mergeBase(REPO, NO_COMMIT, head)).toEqual({ kind: 'not-found' })
    expect(compareUrls(fake)).toHaveLength(4)
    expect(await store.getMany('range', [`${NO_COMMIT}...${head}`, `${tip}...${NO_COMMIT}`])).toEqual([undefined, undefined])
  })

  test('250 commits arrive over three pages, oldest first, none lost and none twice', async () => {
    const objects = createObjects()
    const root = await objects.add({ 'base.txt': 'base\n' })
    const commits = await chain(objects, 250, root, 'head')
    const fake = createFakeGitHub(REPO, objects)
    const { github } = connect(fake.fetch)
    const answer = await github.version(REPO, root, commits[249])
    if (answer.kind !== 'found') throw new Error('expected a range')
    expect(answer.aheadBy).toBe(250)
    expect(answer.meta.commits.map((commit) => commit.sha)).toEqual(commits)
    expect(compareUrls(fake).map((url) => url.split('?')[1])).toEqual(['per_page=100&page=1', 'per_page=100&page=2', 'per_page=100&page=3'])
  })

  test('a version with more commits than ten pages hold is read in ten requests: its newest commits are listed, oldest first, and the older ones counted; falsified by a list cut with nothing said', async () => {
    const objects = createObjects()
    const root = await objects.add({ 'base.txt': 'base\n' })
    const commits = await chain(objects, 1150, root, 'head')
    const fake = createFakeGitHub(REPO, objects)
    const { github, store } = connect(fake.fetch)
    const answer = await github.version(REPO, root, commits[1149])
    if (answer.kind !== 'found') throw new Error('expected a range')
    expect(answer.aheadBy).toBe(1150)
    expect(answer.meta.commits.map((commit) => commit.sha)).toEqual(commits.slice(300))
    expect(answer.meta.olderCommits).toBe(300)
    expect(compareUrls(fake).map((url) => url.split('page=')[2])).toEqual(['1', '4', '5', '6', '7', '8', '9', '10', '11', '12'])
    expect(await connect(fake.fetch, { store }).github.version(REPO, root, commits[1149])).toEqual(answer)

    const whole = await github.version(REPO, root, commits[999])
    expect(whole).toMatchObject({ kind: 'found', aheadBy: 1000, meta: { commits: { length: 1000 } } })
    expect(whole).toMatchObject({ meta: { olderCommits: 0 } })
  })

  test('a range of which GitHub lists fewer commits than it counts says how many are not listed: total_commits stops at 10,000 and ahead_by does not', async () => {
    const objects = createObjects()
    const root = await objects.add({ 'base.txt': 'base\n' })
    const commits = await chain(objects, 3, root, 'head')
    const fake = createFakeGitHub(REPO, objects)
    const page = (await (await fake.fetch(`https://api.github.com/repos/example/repo/compare/${root}...${commits[2]}?per_page=100&page=1`, { method: 'GET', headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as object
    fake.inject({ on: 'compare', respond: { status: 200, body: JSON.stringify({ ...page, ahead_by: 13_284 }) } })
    const answer = await connect(fake.fetch).github.version(REPO, root, commits[2])
    expect(answer).toMatchObject({ kind: 'found', aheadBy: 13_284, meta: { commits: { length: 3 }, olderCommits: 13_281 } })
  })

  test('a page that brings no commits before the total is reached is malformed: the list is never returned short', async () => {
    const objects = createObjects()
    const root = await objects.add({ 'base.txt': 'base\n' })
    const commits = await chain(objects, 150, root, 'head')
    const fake = createFakeGitHub(REPO, objects)
    fake.inject({
      on: 'compare',
      after: 1,
      respond: { status: 200, body: JSON.stringify({ merge_base_commit: { sha: root }, ahead_by: 150, behind_by: 0, total_commits: 150, commits: [] }) },
    })
    const { github, store } = connect(fake.fetch)
    const error = await github.version(REPO, root, commits[149]).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'malformed' })
    expect(await store.getMany('range', [`${root}...${commits[149]}`])).toEqual([undefined])
  })

  test('a file list of 300 gives incomplete hints, one of 299 complete ones, and a response without a list incomplete ones', async () => {
    const objects = createObjects()
    const root = await objects.add({ 'base.txt': 'base\n' })
    const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`dir/f${i}.txt`, `${i}\n`]))
    const cut = await objects.add({ 'base.txt': 'base\n', ...many(320) }, { parents: [root] })
    const whole = await objects.add({ 'base.txt': 'base\n', ...many(299) }, { parents: [root] })
    const fake = createFakeGitHub(REPO, objects)
    const { github } = connect(fake.fetch)
    const cutAnswer = await github.version(REPO, root, cut)
    const wholeAnswer = await github.version(REPO, root, whole)
    if (cutAnswer.kind !== 'found' || wholeAnswer.kind !== 'found') throw new Error('expected ranges')
    expect([cutAnswer.meta.renames.complete, cutAnswer.meta.paths.length]).toEqual([false, 300])
    expect([wholeAnswer.meta.renames.complete, wholeAnswer.meta.paths.length]).toEqual([true, 299])

    const silent = createFakeGitHub(REPO, objects)
    silent.inject({
      on: 'compare',
      respond: { status: 200, body: JSON.stringify({ merge_base_commit: { sha: root }, ahead_by: 0, behind_by: 0, total_commits: 0, commits: [] }) },
    })
    const noList = await connect(silent.fetch).github.version(REPO, root, whole)
    expect(noList).toMatchObject({ kind: 'found', meta: { renames: { complete: false }, paths: [] } })
  })

  test('rename hints map each head path to its previous path, and paths list both; odd names pass through as they are', async () => {
    const objects = createObjects()
    const odd = 'dir b/we"ird name.txt'
    const root = await objects.add({ 'old.txt': 'same\n', 'keep.txt': 'keep\n', 'gone.txt': 'gone\n' })
    const head = await objects.add({ [odd]: 'same\n', 'keep.txt': 'kept, edited\n' }, { parents: [root] })
    const fake = createFakeGitHub(REPO, objects)
    fake.addRename(head, 'old.txt', odd)
    const answer = await connect(fake.fetch).github.version(REPO, root, head)
    if (answer.kind !== 'found') throw new Error('expected a range')
    expect(answer.meta.renames).toEqual({ complete: true, previous: new Map([[odd, 'old.txt']]) })
    expect([...answer.meta.paths].sort()).toEqual([odd, 'gone.txt', 'keep.txt', 'old.txt'].sort())
  })

  test('with several merge bases the one GitHub answers with is used', async () => {
    const objects = createObjects()
    const root = await objects.add({ 'f.txt': '0\n' })
    const left = await objects.add({ 'f.txt': 'left\n' }, { parents: [root] })
    const right = await objects.add({ 'f.txt': 'right\n' }, { parents: [root] })
    const tip = await objects.add({ 'f.txt': 'tip\n' }, { parents: [left, right] })
    const head = await objects.add({ 'f.txt': 'head\n' }, { parents: [right, left] })
    const answer = await connect(createFakeGitHub(REPO, objects).fetch).github.mergeBase(REPO, tip, head)
    if (answer.kind !== 'found') throw new Error('expected a range')
    expect([left, right]).toContain(answer.mergeBase)
    expect([answer.aheadBy, answer.behindBy]).toEqual([1, 1])
  })
})

describe('renamesBetween: where the files of one commit were in another', () => {
  /// root (old.txt) - ahead (new.txt, renamed)
  ///               \ aside (old.txt, x.txt)
  async function renamed() {
    const objects = createObjects()
    const root = await objects.add({ 'old.txt': 'same\n' })
    const ahead = await objects.add({ 'new.txt': 'same\n' }, { parents: [root] })
    const aside = await objects.add({ 'old.txt': 'same\n', 'x.txt': 'x\n' }, { parents: [root] })
    const fake = createFakeGitHub(REPO, objects)
    fake.addRename(ahead, 'old.txt', 'new.txt')
    return { objects, fake, root, ahead, aside }
  }
  const query = (fake: FakeGitHub) => compareUrls(fake).map((url) => url.slice(url.indexOf('/compare/') + 9))

  test('a descendant costs one request, compare/{from}...{to}?per_page=1&page=1, and its file list is the answer', async () => {
    const { fake, root, ahead } = await renamed()
    const { github } = connect(fake.fetch)
    expect(await github.renamesBetween(REPO, root, ahead)).toEqual({ complete: true, previous: new Map([['new.txt', 'old.txt']]) })
    expect(query(fake)).toEqual([`${root}...${ahead}?per_page=1&page=1`])
  })

  test('two commits that diverged cost a second request the other way round, and the two lists are joined at the merge base', async () => {
    const { objects, fake, root, ahead, aside } = await renamed()
    const { github } = connect(fake.fetch)
    expect(await github.renamesBetween(REPO, aside, ahead)).toEqual({ complete: true, previous: new Map([['new.txt', 'old.txt']]) })
    expect(query(fake)).toEqual([`${aside}...${ahead}?per_page=1&page=1`, `${ahead}...${aside}?per_page=1&page=1`])
    // Read the other way, the file `ahead` moved is back at its old path.
    expect(await github.renamesBetween(REPO, ahead, aside)).toEqual({ complete: true, previous: new Map([['old.txt', 'new.txt']]) })
    expect(await github.renamesBetween(REPO, ahead, root)).toEqual({ complete: true, previous: new Map([['old.txt', 'new.txt']]) })

    // Both sides moved the file: to one path, which is no rename between them, or to two.
    const same = await objects.add({ 'new.txt': 'same\n', 'y.txt': 'y\n' }, { parents: [root] })
    const other = await objects.add({ 'other.txt': 'same\n' }, { parents: [root] })
    fake.addRename(same, 'old.txt', 'new.txt')
    fake.addRename(other, 'old.txt', 'other.txt')
    expect(await github.renamesBetween(REPO, same, ahead)).toEqual({ complete: true, previous: new Map() })
    expect(await github.renamesBetween(REPO, other, ahead)).toEqual({ complete: true, previous: new Map([['new.txt', 'other.txt']]) })
  })

  test('each list is stored under its merge base and its head: asked again, by any client, nothing is requested', async () => {
    const { fake, root, ahead, aside } = await renamed()
    const { github, store } = connect(fake.fetch)
    const first = await github.renamesBetween(REPO, aside, ahead)
    expect((await store.getMany('renames', [`${root}...${ahead}`, `${root}...${aside}`])).map((stored) => stored !== undefined)).toEqual([true, true])
    const again = connect(fake.fetch, { store }).github
    expect(await again.renamesBetween(REPO, aside, ahead)).toEqual(first)
    expect(await again.renamesBetween(REPO, root, ahead)).toEqual(first)
    expect(compareUrls(fake)).toHaveLength(3)
    await store.putMany('renames', [[`${root}...${ahead}`, { complete: 'yes' }]])
    await again.renamesBetween(REPO, root, ahead)
    expect(compareUrls(fake)).toHaveLength(4)
  })

  test('a 404 and a cut list give incomplete hints and no second request; any other failure rejects and is not stored', async () => {
    const { objects, fake, root, ahead, aside } = await renamed()
    const { github, store } = connect(fake.fetch)
    expect(await github.renamesBetween(REPO, root, NO_COMMIT)).toEqual({ complete: false, previous: new Map() })
    expect(compareUrls(fake)).toHaveLength(1)

    const many = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`f${index}.txt`, 'x\n']))
    const wide = await objects.add(many, { parents: [root] })
    expect((await github.renamesBetween(REPO, root, wide)).complete).toBe(false)
    expect(await github.renamesBetween(REPO, aside, wide)).toEqual({ complete: false, previous: new Map() })
    expect(compareUrls(fake)).toHaveLength(3)

    fake.inject({ on: 'compare', respond: { status: 500 } })
    const error = await github.renamesBetween(REPO, root, ahead).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'http', status: 500 })
    expect(await store.getMany('renames', [`${root}...${ahead}`])).toEqual([undefined])
    expect(await github.renamesBetween(REPO, root, ahead)).toMatchObject({ complete: true })
  })
})

describe('ranges: the cache', () => {
  test('version stores the range under <tip>...<head> and the metadata under <mergeBase>...<head>; a second call, and mergeBase, then cost nothing', async () => {
    const { fake, root, tip, head } = await forked()
    const { github, store } = connect(fake.fetch)
    const first = await github.version(REPO, tip, head)
    expect((await store.getMany('range', [`${tip}...${head}`]))[0]).toEqual({ mergeBase: root, aheadBy: 3, behindBy: 2 })
    expect((await store.getMany('meta', [`${root}...${head}`]))[0]).toBeDefined()
    expect(await store.getMany('meta', [`${tip}...${head}`])).toEqual([undefined])

    const second = connect(fake.fetch, { store }).github
    expect(await second.version(REPO, tip, head)).toEqual(first)
    expect(await second.mergeBase(REPO, tip, head)).toEqual({ kind: 'found', mergeBase: root, aheadBy: 3, behindBy: 2 })
    expect(compareUrls(fake)).toHaveLength(1)
  })

  test('version answers from the cache only when it holds both the range and the metadata; mergeBase needs only the range', async () => {
    const { fake, root, tip, head } = await forked()
    const { github, store } = connect(fake.fetch)
    await github.mergeBase(REPO, tip, head)
    expect(await github.mergeBase(REPO, tip, head)).toMatchObject({ mergeBase: root })
    expect(compareUrls(fake)).toHaveLength(1)
    const answer = await github.version(REPO, tip, head)
    expect(answer).toMatchObject({ kind: 'found', mergeBase: root })
    expect(compareUrls(fake).map((url) => url.split('?')[1])).toEqual(['per_page=1&page=2', 'per_page=100&page=1'])

    // The metadata of the version (root, head) serves any tip whose merge base with head is root.
    expect(await github.version(REPO, root, head)).toMatchObject({ kind: 'found', mergeBase: root, aheadBy: 3, behindBy: 0 })
    expect(compareUrls(fake)).toHaveLength(3)
    await store.putMany('meta', [[`${root}...${head}`, { complete: 'yes' }]])
    await github.version(REPO, tip, head)
    expect(compareUrls(fake)).toHaveLength(4)
  })

  test('cached metadata whose commits have no parents, or a parent that is not a SHA, is a miss: it is asked again and stored whole', async () => {
    const { fake, root, tip, head, heads } = await forked()
    const { github, store } = connect(fake.fetch)
    const first = await github.version(REPO, tip, head)
    const key = `${root}...${head}`
    const [whole] = (await store.getMany('meta', [key])) as [{ commits: Record<string, unknown>[] }]
    expect(whole.commits.map((commit) => commit.parents)).toEqual([[root], [heads[0]], [heads[1]]])

    const withParents = (change: (parents: unknown) => unknown) => ({
      ...whole,
      commits: whole.commits.map(({ parents, ...commit }) => ({ ...commit, ...(change(parents) === undefined ? {} : { parents: change(parents) }) })),
    })
    const stale = [withParents(() => undefined), withParents(() => null), withParents(() => ['main']), withParents((parents) => [parents])]
    for (const [index, entry] of stale.entries()) {
      await store.putMany('meta', [[key, entry]])
      expect(await connect(fake.fetch, { store }).github.version(REPO, tip, head)).toEqual(first)
      expect(compareUrls(fake)).toHaveLength(2 + index)
      expect(await store.getMany('meta', [key])).toEqual([whole])
    }
  })

  test('a cached range of another shape is a miss; a failure is not cached and rejects', async () => {
    const { fake, tip, head } = await forked()
    const { github, store } = connect(fake.fetch)
    await store.putMany('range', [[`${tip}...${head}`, { mergeBase: 'not a sha', aheadBy: -1 }]])
    expect(await github.mergeBase(REPO, tip, head)).toMatchObject({ kind: 'found', aheadBy: 3 })
    expect(compareUrls(fake)).toHaveLength(1)

    const limited = createFakeGitHub(REPO, (await forked()).objects)
    limited.inject({ on: 'compare', respond: { status: 429, headers: { 'retry-after': '7' } } })
    const client = connect(limited.fetch, { now: () => 5000 })
    const error = await client.github.version(REPO, tip, head).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'rate-limited', resetAt: 12_000 })
    expect(await client.store.getMany('range', [`${tip}...${head}`])).toEqual([undefined])
    expect(await client.github.version(REPO, tip, head)).toMatchObject({ kind: 'found' })
  })

  test('without a token a cached range is answered and an uncached one rejects unauthorized with no request; an aborted signal rejects as aborted', async () => {
    const { fake, tip, head, root } = await forked()
    const { github, store } = connect(fake.fetch)
    const cached = await github.version(REPO, tip, head)
    const before = fake.requests.length
    const signedOut = connect(fake.fetch, { store, token: null }).github
    expect(await signedOut.version(REPO, tip, head)).toEqual(cached)
    expect(failureOf(await signedOut.mergeBase(REPO, root, head).catch((reason: unknown) => reason))).toEqual({ kind: 'unauthorized' })
    const controller = new AbortController()
    controller.abort()
    expect(failureOf(await github.version(REPO, tip, head, controller.signal).catch((reason: unknown) => reason))).toEqual({ kind: 'aborted' })
    expect(fake.requests).toHaveLength(before)
  })
})

describe('ranges: outside text in the path', () => {
  test('owner and name are encoded as path segments, so neither can add a segment or a query', async () => {
    const { fake, tip, head } = await forked()
    const { github } = connect(fake.fetch)
    const answer = await github.mergeBase({ owner: 'ex/../ample?x=1#', name: 're po' }, tip, head)
    expect(answer).toEqual({ kind: 'not-found' })
    expect(compareUrls(fake)).toEqual([
      `https://api.github.com/repos/ex%2F..%2Fample%3Fx%3D1%23/re%20po/compare/${tip}...${head}?per_page=1&page=2`,
    ])
    const error = await github.mergeBase({ owner: '..', name: 'repo' }, tip, head).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'malformed' })
    expect(fake.requests).toHaveLength(1)
  })
})
