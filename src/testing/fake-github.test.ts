import { describe, expect, test } from 'vitest'
import type { CommitSha, ObjectId } from '../core/types.ts'
import { createGitHub, createMemoryStore } from '../github/index.ts'
import { NO_COMMIT, REPO, TOKEN, createObjects, ids, lines } from '../github/test-support.ts'
import type { Objects } from '../github/test-support.ts'
import type { ActivityEntry, FetchLike } from '../github/types.ts'
import { createFakeGitHub } from './fake-github.ts'
import { createMemoryRepo } from './repo.ts'
import type { PullRequestFixture } from './types.ts'

const AUTH = { Authorization: `Bearer ${TOKEN}` }

async function graphql(fetch: FetchLike, query: string, variables: Record<string, unknown> = {}) {
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: AUTH,
    body: JSON.stringify({ query, variables }),
  })
  // The answer stays untyped JSON: the assertions read it by path.
  return response.json()
}

async function rest(fetch: FetchLike, path: string, headers: Record<string, string> = {}) {
  const response = await fetch(`https://api.github.com${path}`, { method: 'GET', headers: { ...AUTH, ...headers } })
  return { status: response.status, link: response.headers.get('link'), response }
}

async function small() {
  const objects = createObjects()
  const commit = await objects.add({
    'README.md': '# readme\n',
    'src/main.c': lines(12),
    'src/lib/util.c': lines(3),
    'tool.sh': { text: '#!/bin/sh\n', mode: 0o100755 },
  })
  return { objects, commit, fake: createFakeGitHub(REPO, objects) }
}

const OVER = 'query($owner:String!,$name:String!,$e:String!){repository(owner:$owner,name:$name){'
const VARS = { owner: 'example', name: 'repo' }

function fixture(base: CommitSha, head: CommitSha, more: Partial<PullRequestFixture> = {}): PullRequestFixture {
  return {
    pr: { repo: REPO, number: 3 },
    title: 'A title',
    author: 'octo',
    state: 'OPEN',
    createdAt: 1_700_000_000_000,
    closedAt: null,
    mergedAt: null,
    baseRefName: 'main',
    baseRefOid: base,
    headRefName: 'topic',
    headRefOid: head,
    headRepository: REPO,
    commitCount: 1,
    events: [],
    activity: [],
    ...more,
  }
}

describe('the fake API: GraphQL is executed, not matched', () => {
  test('an answer holds the fields the query selects, under their aliases, and no others; fails if an unselected field leaks through', async () => {
    const { objects, commit, fake } = await small()
    const answer = await graphql(fake.fetch, `${OVER}root:object(expression:$e){__typename ... on Tree{entries{name mode}} ... on Blob{text}}}}`, { ...VARS, e: `${commit}:` })
    expect(answer.errors).toBeUndefined()
    expect(answer.data.repository.root.__typename).toBe('Tree')
    expect(Object.keys(answer.data.repository.root).sort()).toEqual(['__typename', 'entries'])
    expect(answer.data.repository.root.entries).toEqual(
      [...objects.tree(objects.oid(commit, ''))!].map(([name, entry]) => ({ name, mode: entry.mode })),
    )
  })

  test('a tree listing carries type, mode and id as GitHub does; a path that is a file answers as a Blob; a path, commit or id it does not have answers null with no error', async () => {
    const { objects, commit, fake } = await small()
    const fields = '{__typename ... on Tree{oid entries{name type mode oid}}}'
    const query = `query($owner:String!,$name:String!,$a:String!,$b:String!,$c:String!,$d:String!,$f:String!){repository(owner:$owner,name:$name){a:object(expression:$a)${fields} b:object(expression:$b)${fields} c:object(expression:$c)${fields} d:object(expression:$d)${fields} f:object(expression:$f)${fields}}}`
    const answer = await graphql(fake.fetch, query, { ...VARS, a: `${commit}:src`, b: `${commit}:README.md`, c: `${commit}:nowhere/else`, d: `${NO_COMMIT}:`, f: 'main:src' })
    expect(answer.errors).toBeUndefined()
    const { a, b, c, d, f } = answer.data.repository
    expect(a.oid).toBe(objects.oid(commit, 'src'))
    expect(a.entries).toEqual([
      { name: 'lib', type: 'tree', mode: 0o040000, oid: objects.oid(commit, 'src/lib') },
      { name: 'main.c', type: 'blob', mode: 0o100644, oid: objects.oid(commit, 'src/main.c') },
    ])
    expect(b).toEqual({ __typename: 'Blob' })
    // A branch name is never resolved: only a full commit id is.
    expect([c, d, f]).toEqual([null, null, null])
  })

  test('a tree listing that asks for the size of its entries is answered 502, as GitHub answers for a commit it has not served lately', async () => {
    const { commit, fake } = await small()
    const sized = `${OVER}root:object(expression:$e){... on Tree{entries{name size}}}}}`
    const response = await fake.fetch('https://api.github.com/graphql', { method: 'POST', headers: AUTH, body: JSON.stringify({ query: sized, variables: { ...VARS, e: `${commit}:` } }) })
    expect(response.status).toBe(502)
    expect(fake.requests.at(-1)?.endpoint).toBe('trees')
    // A blob's own size is another field, and is served.
    const blob = await graphql(fake.fetch, `${OVER}file:object(expression:$e){... on Blob{byteSize}}}}`, { ...VARS, e: `${commit}:README.md` })
    expect(blob.data.repository.file).toEqual({ byteSize: 9 })
  })

  test('a query GitHub would refuse has errors and no data: an unknown field, a syntax error, a scalar with subfields', async () => {
    const { commit, fake } = await small()
    for (const query of [
      `${OVER}object(expression:$e){nonsense}}}`,
      `${OVER}object(expression:$e){__typename`,
      `${OVER}object(expression:$e){__typename{deeper}}}}`,
      'not graphql at all %',
    ]) {
      const answer = await graphql(fake.fetch, query, { ...VARS, e: `${commit}:` })
      expect(answer.data).toBeUndefined()
      expect(answer.errors?.length).toBe(1)
    }
  })

  test('a repository or pull request it does not have is null with a NOT_FOUND error at its path, as GitHub answers', async () => {
    const { fake } = await small()
    const query = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){title}}}'
    expect(await graphql(fake.fetch, query, { owner: 'nobody', name: 'nothing', number: 1 })).toMatchObject({
      data: { repository: null },
      errors: [{ type: 'NOT_FOUND', path: ['repository'] }],
    })
    expect(await graphql(fake.fetch, query, { ...VARS, number: 99 })).toMatchObject({
      data: { repository: { pullRequest: null } },
      errors: [{ type: 'NOT_FOUND', path: ['repository', 'pullRequest'] }],
    })
  })

  test('blob text is cut at 512,000 bytes with isTruncated, a binary blob has no text, and a damaged blob is served altered by both endpoints', async () => {
    const objects = createObjects()
    const big = 'x'.repeat(600_000)
    const commit = await objects.add({ 'big.txt': big, 'bin.dat': Uint8Array.from([0, 159, 146, 150]), 'ok.txt': 'fine\n' })
    const fake = createFakeGitHub(REPO, objects)
    const fields = '{... on Blob{oid byteSize isBinary isTruncated text}}'
    const query = `query($owner:String!,$name:String!,$a:GitObjectID!,$b:GitObjectID!,$c:GitObjectID!,$d:GitObjectID!){repository(owner:$owner,name:$name){a:object(oid:$a)${fields} b:object(oid:$b)${fields} c:object(oid:$c)${fields} d:object(oid:$d)${fields}}}`
    const oids = { a: objects.oid(commit, 'big.txt'), b: objects.oid(commit, 'bin.dat'), c: objects.oid(commit, 'ok.txt'), d: objects.oid(commit, '') }
    fake.damage(oids.c)
    const { a, b, c, d } = (await graphql(fake.fetch, query, { ...VARS, ...oids })).data.repository
    expect({ ...a, text: a.text.length }).toEqual({ oid: oids.a, byteSize: 600_000, isBinary: false, isTruncated: true, text: 512_000 })
    expect(b).toEqual({ oid: oids.b, byteSize: 4, isBinary: true, isTruncated: false, text: null })
    expect(c.oid).toBe(oids.c)
    expect(c.text).not.toBe('fine\n')
    expect(d).toEqual({})

    const raw = await rest(fake.fetch, `/repos/example/repo/git/blobs/${oids.a}`, { Accept: 'application/vnd.github.raw' })
    expect((await raw.response.text()).length).toBe(600_000)
    const damaged = await rest(fake.fetch, `/repos/example/repo/git/blobs/${oids.c}`, { Accept: 'application/vnd.github.raw' })
    expect(await damaged.response.text()).toBe(c.text)
    expect((await rest(fake.fetch, `/repos/example/repo/git/blobs/${'9'.repeat(40)}`, { Accept: 'application/vnd.github.raw' })).status).toBe(404)
  })

  test('the timeline is paged by `first`, filtered by itemTypes, and a collected commit is null in it', async () => {
    const { objects, commit, fake } = await small()
    const other = await objects.add({ 'x.txt': 'x\n' }, { parents: [commit] })
    fake.addPullRequest(
      fixture(commit, other, {
        events: [
          { kind: 'head-force-pushed', at: 1_700_000_001_000, actor: 'octo', before: commit, after: other },
          { kind: 'base-changed', at: 1_700_000_002_000, actor: null, from: 'a', to: 'b', automatic: true },
          { kind: 'head-force-pushed', at: 1_700_000_003_000, actor: 'octo', before: other, after: commit },
        ],
      }),
    )
    fake.collect(other)
    const query = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){
      timelineItems(first:1,after:$cursor,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){pageInfo{hasNextPage endCursor} nodes{__typename ... on HeadRefForcePushedEvent{createdAt beforeCommit{oid} afterCommit{oid}}}}}}}`
    const first = (await graphql(fake.fetch, query, { ...VARS, number: 3, cursor: null })).data.repository.pullRequest.timelineItems
    expect(first.nodes).toEqual([{ __typename: 'HeadRefForcePushedEvent', createdAt: '2023-11-14T22:13:21Z', beforeCommit: { oid: commit }, afterCommit: null }])
    expect(first.pageInfo.hasNextPage).toBe(true)
    const second = (await graphql(fake.fetch, query, { ...VARS, number: 3, cursor: first.pageInfo.endCursor })).data.repository.pullRequest.timelineItems
    expect(second.nodes).toEqual([{ __typename: 'HeadRefForcePushedEvent', createdAt: '2023-11-14T22:13:23Z', beforeCommit: null, afterCommit: { oid: commit } }])
    expect(second.pageInfo.hasNextPage).toBe(false)
  })
})

describe('the fake API: compare follows from the commits\' parents', () => {
  /// The commits reachable from `sha`, itself included.
  function reach(objects: Objects, sha: CommitSha): Set<CommitSha> {
    const seen = new Set([sha])
    for (const commit of seen) for (const parent of objects.commit(commit)?.parents ?? []) seen.add(parent)
    return seen
  }

  test('for random histories: the merge base is a common ancestor that no other common ancestor descends from, ahead and behind count the commits only one side reaches, and the commits listed are the head\'s own, each with its parents in the repository\'s order, parents before children', async () => {
    let seed = 5
    const random = (bound: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % bound
    }
    for (let round = 0; round < 12; round++) {
      const objects = createObjects()
      const commits: CommitSha[] = [await objects.add({ 'f.txt': 'root\n' })]
      for (let i = 1; i < 14; i++) {
        const parents = [...new Set(Array.from({ length: 1 + random(2) }, () => commits[random(commits.length)]))]
        commits.push(await objects.add({ 'f.txt': `commit ${i}\n` }, { parents }))
      }
      const fake = createFakeGitHub(REPO, objects)
      for (let pair = 0; pair < 8; pair++) {
        const tip = commits[random(commits.length)]
        const head = commits[random(commits.length)]
        const { status, response } = await rest(fake.fetch, `/repos/example/repo/compare/${tip}...${head}?per_page=100&page=1`)
        expect(status).toBe(200)
        const body = (await response.json()) as { merge_base_commit: { sha: CommitSha }; ahead_by: number; behind_by: number; total_commits: number; commits: { sha: CommitSha; parents: { sha: CommitSha }[] }[] }
        const fromTip = reach(objects, tip)
        const fromHead = reach(objects, head)
        const common = [...fromHead].filter((sha) => fromTip.has(sha))
        expect(common).toContain(body.merge_base_commit.sha)
        expect(common.filter((sha) => sha !== body.merge_base_commit.sha && reach(objects, sha).has(body.merge_base_commit.sha))).toEqual([])
        const own = [...fromHead].filter((sha) => !fromTip.has(sha))
        expect(body.ahead_by).toBe(own.length)
        expect(body.total_commits).toBe(own.length)
        expect(body.behind_by).toBe([...fromTip].filter((sha) => !fromHead.has(sha)).length)
        expect(body.commits.map((commit) => commit.sha).sort()).toEqual([...own].sort())
        body.commits.forEach((commit, index) => {
          expect(commit.parents.map((parent) => parent.sha)).toEqual(objects.commit(commit.sha)?.parents)
          const earlier = new Set(body.commits.slice(0, index).map((before) => before.sha))
          for (const parent of commit.parents) expect(earlier.has(parent.sha) || fromTip.has(parent.sha)).toBe(true)
        })
      }
    }
  })

  test('commits are paged by per_page and page, the file list comes with page 1 only and holds at most 300 entries, and the Link header names a path the fake does not serve', async () => {
    const objects = createObjects()
    const root = await objects.add({ 'f.txt': 'root\n' })
    let head = root
    for (let i = 0; i < 5; i++) head = await objects.add({ 'f.txt': `${i}\n` }, { parents: [head] })
    const wide = await objects.add(Object.fromEntries(Array.from({ length: 310 }, (_, i) => [`d/f${i}.txt`, `${i}\n`])), { parents: [root] })
    const fake = createFakeGitHub(REPO, objects)
    const page = async (query: string, to = head) => {
      const { response, link } = await rest(fake.fetch, `/repos/example/repo/compare/${root}...${to}?${query}`)
      return { body: (await response.json()) as { commits: unknown[]; files?: unknown[]; total_commits: number }, link }
    }
    const first = await page('per_page=2&page=1')
    expect([first.body.commits.length, first.body.total_commits, first.body.files?.length]).toEqual([2, 5, 1])
    expect(first.link).toContain('rel="next"')
    const next = /<([^>]+)>; rel="next"/.exec(first.link ?? '')?.[1] ?? ''
    expect(next.startsWith('https://api.github.com/repositories/')).toBe(true)
    expect((await fake.fetch(next, { method: 'GET', headers: AUTH })).status).toBe(404)
    expect(fake.requests[fake.requests.length - 1].endpoint).toBe('other')

    const last = await page('per_page=2&page=3')
    expect([last.body.commits.length, 'files' in last.body]).toEqual([1, false])
    expect((await page('per_page=1&page=2')).body).toMatchObject({ commits: { length: 1 } })
    expect((await page('per_page=100&page=1', wide)).body.files).toHaveLength(300)
  })

  test('the file list names added, removed, modified and renamed files; an unknown or collected commit, unrelated histories and a two-dot range are 404', async () => {
    const objects = createObjects()
    const root = await objects.add({ 'keep.txt': 'keep\n', 'gone.txt': 'gone\n', 'old.txt': 'same\n', 'dir/deep.txt': 'deep\n' })
    const head = await objects.add({ 'keep.txt': 'changed\n', 'new.txt': 'same\n', 'added.txt': 'added\n', 'dir/deep.txt': 'deep\n' }, { parents: [root] })
    const unrelated = await objects.add({ 'else.txt': 'else\n' })
    const fake = createFakeGitHub(REPO, objects)
    fake.addRename(head, 'old.txt', 'new.txt')
    const { response } = await rest(fake.fetch, `/repos/example/repo/compare/${root}...${head}?per_page=100&page=1`)
    const files = ((await response.json()) as { files: { filename: string; status: string; previous_filename?: string }[] }).files
    expect(files.map((file) => [file.filename, file.status, file.previous_filename])).toEqual([
      ['added.txt', 'added', undefined],
      ['gone.txt', 'removed', undefined],
      ['keep.txt', 'modified', undefined],
      ['new.txt', 'renamed', 'old.txt'],
    ])
    for (const range of [`${NO_COMMIT}...${head}`, `${root}...${unrelated}`, `${root}..${head}`, `${root}`]) {
      expect((await rest(fake.fetch, `/repos/example/repo/compare/${range}?per_page=1&page=2`)).status).toBe(404)
    }
    fake.collect(head)
    expect((await rest(fake.fetch, `/repos/example/repo/compare/${root}...${head}?per_page=1&page=2`)).status).toBe(404)
    expect((await rest(fake.fetch, `/repos/other/repo/compare/${root}...${root}`)).status).toBe(404)
  })
})

describe('the fake API: the activity log, faults and the door', () => {
  test('the log is served newest first in pages, with the next cursor in a Link header, all-zero ids for no commit, and 404 when unavailable', async () => {
    const { objects, commit, fake } = await small()
    const other = await objects.add({ 'x.txt': 'x\n' })
    const activity: ActivityEntry[] = [
      { kind: 'created', before: null, after: commit, at: 1000, actor: 'octo' },
      { kind: 'push', before: commit, after: other, at: 3000, actor: null },
      { kind: 'deleted', before: other, after: null, at: 2000, actor: 'octo' },
    ]
    fake.addPullRequest(fixture(commit, other, { activity, headRefName: 'a/b c' }))
    const ref = encodeURIComponent('refs/heads/a/b c')
    const first = await rest(fake.fetch, `/repos/example/repo/activity?ref=${ref}&per_page=2`)
    expect(await first.response.json()).toMatchObject([
      { activity_type: 'push', before: commit, after: other, timestamp: '1970-01-01T00:00:03Z', actor: null },
      { activity_type: 'branch_deletion', before: other, after: '0'.repeat(40), actor: { login: 'octo' } },
    ])
    const cursor = new URL(/<([^>]+)>; rel="next"/.exec(first.link ?? '')![1]).searchParams.get('after')!
    const second = await rest(fake.fetch, `/repos/example/repo/activity?ref=${ref}&per_page=2&after=${encodeURIComponent(cursor)}`)
    expect(await second.response.json()).toMatchObject([{ activity_type: 'branch_creation', before: '0'.repeat(40), after: commit }])
    expect(second.link).toBeNull()
    expect(await (await rest(fake.fetch, '/repos/example/repo/activity?ref=refs%2Fheads%2Funknown')).response.json()).toEqual([])
    // GitHub lets a browser reuse the log for a minute; the fake says so and records whether a request opted out.
    expect(first.response.headers.get('cache-control')).toBe('private, max-age=60, s-maxage=60')
    await fake.fetch(`https://api.github.com/repos/example/repo/activity?ref=${ref}`, { method: 'GET', headers: AUTH, cache: 'no-store' })
    expect(fake.requests.slice(-2).map((request) => request.cache)).toEqual([null, 'no-store'])
    expect((await rest(fake.fetch, `/repos/example/repo/activity?ref=${ref}&after=tampered`)).status).toBe(422)

    fake.addPullRequest(fixture(commit, other, { activity: 'unavailable', headRefName: 'a/b c' }))
    expect((await rest(fake.fetch, `/repos/example/repo/activity?ref=${ref}`)).status).toBe(404)
  })

  test('a fault applies to matching requests after skipping `after` of them, `times` times, and to no other endpoint', async () => {
    const { commit, fake } = await small()
    fake.inject({ on: 'compare', after: 1, times: 2, respond: { status: 503, headers: { 'retry-after': '9' }, body: 'busy' } })
    fake.inject({ on: 'trees', respond: 'network-error' })
    const compare = () => rest(fake.fetch, `/repos/example/repo/compare/${commit}...${commit}?per_page=1&page=2`)
    expect([(await compare()).status, (await compare()).status, (await compare()).status, (await compare()).status]).toEqual([200, 503, 503, 200])
    await expect(graphql(fake.fetch, `${OVER}object(expression:$e){__typename}}}`, { ...VARS, e: `${commit}:` })).rejects.toThrow(TypeError)
    expect((await graphql(fake.fetch, `${OVER}object(expression:$e){__typename}}}`, { ...VARS, e: `${commit}:` })).data.repository.object.__typename).toBe('Tree')
    expect(fake.requests.map((request) => request.endpoint)).toEqual(['compare', 'compare', 'compare', 'compare', 'trees', 'trees'])
  })

  test('a URL outside https://api.github.com is refused and recorded; a request without a token is 401; an aborted signal rejects as fetch does', async () => {
    const { commit, fake } = await small()
    for (const url of ['https://github.com/example/repo', 'http://api.github.com/graphql', 'https://api.github.com.evil.example/graphql', 'https://evil.example/https://api.github.com/']) {
      await expect(fake.fetch(url, { method: 'GET', headers: AUTH })).rejects.toThrow(TypeError)
    }
    expect(fake.requests.map((request) => request.endpoint)).toEqual(['other', 'other', 'other', 'other'])
    const unsigned = await fake.fetch(`https://api.github.com/repos/example/repo/compare/${commit}...${commit}`, { method: 'GET', headers: {} })
    expect(unsigned.status).toBe(401)
    const controller = new AbortController()
    controller.abort()
    await expect(fake.fetch('https://api.github.com/graphql', { method: 'POST', headers: AUTH, body: '{}', signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('the fake API over the shared in-memory repository', () => {
  test('the client reads a MemoryRepo through the fake as the repository holds it: listings, verified text, and the range between two commits', async () => {
    const repo = createMemoryRepo()
    const base = repo.add({ 'a.txt': lines(5), 'dir/b.txt': 'b\n' })
    const head = repo.add({ 'a.txt': lines(6), 'dir/b.txt': 'b\n', 'dir/c.txt': 'c\n' }, { parents: [base] })
    const fake = createFakeGitHub(REPO, repo)
    const client = createGitHub({ token: () => TOKEN, store: createMemoryStore(), ids, fetch: fake.fetch, now: () => 0 })

    const [root, dir] = await client.trees(REPO).listTrees([
      { commit: head, dir: '' },
      { commit: head, dir: 'dir' },
    ])
    if (root.kind !== 'listing' || dir.kind !== 'listing') throw new Error('expected listings')
    expect(root.entries.get('a.txt')).toEqual(repo.entryAt(head, 'a.txt'))
    expect(dir.entries.get('c.txt')).toEqual(repo.entryAt(head, 'dir/c.txt'))
    expect(dir.oid).toBe(repo.entryAt(head, 'dir')?.oid)

    const entry = repo.entryAt(head, 'a.txt')!
    const blobs = await client.blobs(REPO).getBlobs([{ oid: entry.oid, maxBytes: 1000 }])
    expect(blobs.get(entry.oid as ObjectId)).toEqual({ kind: 'text', text: repo.textAt(head, 'a.txt') })

    const range = await client.version(REPO, base, head)
    expect(range).toMatchObject({ kind: 'found', mergeBase: base, aheadBy: 1, behindBy: 0 })
    if (range.kind !== 'found') throw new Error('expected a range')
    expect(range.meta.commits.map((commit) => commit.sha)).toEqual([head])
    expect([...range.meta.paths].sort()).toEqual(['a.txt', 'dir/c.txt'])
  })
})
