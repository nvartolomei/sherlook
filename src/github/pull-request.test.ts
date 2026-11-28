import { describe, expect, test } from 'vitest'
import type { CommitSha } from '../core/types.ts'
import { createFakeGitHub } from '../testing/fake-github.ts'
import type { FakeGitHub, PullRequestFixture } from '../testing/types.ts'
import { PULL_REQUEST } from './queries.ts'
import { REPO, brokenStore, connect, createObjects } from './test-support.ts'
import type { ActivityEntry, PullRef, TimelineEvent } from './types.ts'

const PR: PullRef = { repo: REPO, number: 7 }
const T0 = Date.parse('2024-03-01T10:00:00Z')
const MINUTE = 60_000
const FETCHED_AT = 1_717_000_000_000

function failureOf(error: unknown) {
  return (error as { failure?: unknown }).failure
}

function endpoints(fake: FakeGitHub): string[] {
  return fake.requests.map((request) => request.endpoint)
}

function activityUrls(fake: FakeGitHub): string[] {
  return fake.requests.filter((request) => request.endpoint === 'activity').map((request) => request.url)
}

/// A repository with `count` commits in a chain, and a fixture over them:
/// commit 0 is the target tip, the last one the head.
async function setup(count: number, overrides: Partial<PullRequestFixture> = {}) {
  const objects = createObjects()
  const commits: CommitSha[] = []
  for (let i = 0; i < count; i++) {
    commits.push(await objects.add({ 'f.txt': `version ${i}\n` }, { parents: commits.slice(-1) }))
  }
  const fixture: PullRequestFixture = {
    pr: PR,
    title: 'A <b>title</b> & more',
    author: 'octo',
    state: 'OPEN',
    createdAt: T0,
    closedAt: null,
    mergedAt: null,
    baseRefName: 'main',
    baseRefOid: commits[0],
    headRefName: 'feature',
    headRefOid: commits[count - 1],
    headRepository: REPO,
    commitCount: 3,
    events: [],
    activity: [],
    ...overrides,
  }
  const fake = createFakeGitHub(REPO, objects)
  fake.addPullRequest(fixture)
  return { objects, commits, fixture, fake }
}

function push(before: CommitSha | null, after: CommitSha | null, at: number): ActivityEntry {
  return { kind: after === null ? 'deleted' : 'push', before, after, at, actor: 'octo' }
}

function pushes(commits: readonly CommitSha[], start: number, step = MINUTE): ActivityEntry[] {
  return commits.slice(1).map((after, index) => ({
    kind: 'force-push',
    before: commits[index],
    after,
    at: start + index * step,
    actor: 'octo',
  }))
}

describe('pull request: what one load returns', () => {
  test('the fields, timestamps as milliseconds, every kind of event and of activity entry, and fetchedAt from the injected clock', async () => {
    const events = (c: readonly CommitSha[]): TimelineEvent[] => [
      { kind: 'head-force-pushed', at: T0 + 1 * MINUTE, actor: 'octo', before: c[1], after: c[2] },
      { kind: 'base-force-pushed', at: T0 + 2 * MINUTE, actor: null, before: c[0], after: c[1] },
      { kind: 'base-changed', at: T0 + 3 * MINUTE, actor: 'maintainer', from: 'main', to: 'release', automatic: false },
      { kind: 'base-changed', at: T0 + 4 * MINUTE, actor: 'octo', from: 'release', to: 'main', automatic: true },
      { kind: 'closed', at: T0 + 4.5 * MINUTE, actor: 'octo' },
      { kind: 'reopened', at: T0 + 4.6 * MINUTE, actor: null },
    ]
    const { commits, fake } = await setup(4)
    const activity: ActivityEntry[] = [
      { kind: 'created', before: null, after: commits[1], at: T0 - MINUTE, actor: 'octo' },
      { kind: 'force-push', before: commits[1], after: commits[2], at: T0 + MINUTE, actor: 'octo' },
      { kind: 'push', before: commits[2], after: commits[3], at: T0 + 5 * MINUTE, actor: null },
      { kind: 'merge', before: commits[3], after: commits[3], at: T0 + 6 * MINUTE, actor: 'bot' },
      { kind: 'deleted', before: commits[3], after: null, at: T0 + 7 * MINUTE, actor: 'octo' },
    ]
    const fixture: PullRequestFixture = {
      pr: PR,
      title: 'A <b>title</b> & more',
      author: null,
      state: 'MERGED',
      createdAt: T0,
      closedAt: T0 + 6 * MINUTE,
      mergedAt: T0 + 6 * MINUTE,
      baseRefName: 'main',
      baseRefOid: commits[0],
      headRefName: 'feature',
      headRefOid: commits[3],
      headRepository: { owner: 'forker', name: 'fork' },
      commitCount: 3,
      events: events(commits),
      activity,
      // The branch stood at commit 1 when the pull request left it, and has moved on since.
      branches: { release: [push(commits[0], commits[1], T0), push(commits[1], commits[3], T0 + 8 * MINUTE)] },
    }
    fake.addPullRequest(fixture)
    const { github } = connect(fake.fetch, { now: () => FETCHED_AT })
    const snapshot = await github.pullRequest(PR)
    expect(snapshot).toEqual({
      pr: PR,
      title: fixture.title,
      author: null,
      state: 'MERGED',
      createdAt: T0,
      closedAt: T0 + 6 * MINUTE,
      mergedAt: T0 + 6 * MINUTE,
      baseRefName: 'main',
      baseRefOid: commits[0],
      headRefName: 'feature',
      headRefOid: commits[3],
      headRepository: { owner: 'forker', name: 'fork' },
      commitCount: 3,
      events: events(commits),
      activity: { status: 'complete', entries: [...activity].reverse() },
      earlierTargets: [{ name: 'release', tip: commits[1], leftAt: T0 + 4 * MINUTE }],
      fetchedAt: FETCHED_AT,
    })
    expect(endpoints(fake)).toEqual(['pull-request', 'activity', 'activity'])
    expect(activityUrls(fake)).toEqual([
      'https://api.github.com/repos/forker/fork/activity?ref=refs%2Fheads%2Ffeature&per_page=100',
      'https://api.github.com/repos/example/repo/activity?ref=refs%2Fheads%2Frelease&per_page=100',
    ])
  })

  test('a commit GitHub has collected is null in its event, and an all-zero id is null in the log; fails if either is kept as a SHA', async () => {
    const { commits, fake, fixture } = await setup(3)
    fake.addPullRequest({
      ...fixture,
      events: [{ kind: 'head-force-pushed', at: T0 + MINUTE, actor: 'octo', before: commits[1], after: commits[2] }],
      activity: [{ kind: 'created', before: null, after: commits[1], at: T0 - MINUTE, actor: 'octo' }],
    })
    fake.collect(commits[1])
    const snapshot = await connect(fake.fetch).github.pullRequest(PR)
    expect(snapshot.events).toEqual([{ kind: 'head-force-pushed', at: T0 + MINUTE, actor: 'octo', before: null, after: commits[2] }])
    expect(snapshot.activity).toMatchObject({ entries: [{ kind: 'created', before: null, after: commits[1] }] })
  })

  test('an activity type the client does not know is a push; an event type it did not ask for is malformed', async () => {
    const { commits, fake } = await setup(2)
    const entry = { before: commits[0], after: commits[1], timestamp: '2024-03-01T09:00:00Z', actor: { login: 'octo' } }
    fake.inject({ on: 'activity', respond: { status: 200, body: JSON.stringify([{ ...entry, activity_type: 'something_new' }, { ...entry, activity_type: 'constructor' }]) } })
    const snapshot = await connect(fake.fetch).github.pullRequest(PR)
    expect(snapshot.activity).toMatchObject({ status: 'complete', entries: [{ kind: 'push' }, { kind: 'push' }] })

    const odd = await setup(2)
    const page = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'MergedEvent', createdAt: '2024-03-01T09:00:00Z', actor: null }] }
    const node = { title: 't', author: null, state: 'OPEN', createdAt: '2024-03-01T09:00:00Z', closedAt: null, mergedAt: null, baseRefName: 'main', baseRefOid: commits[0], headRefName: 'f', headRefOid: commits[1], headRepository: null, commits: { totalCount: 1 }, timelineItems: page }
    odd.fake.inject({ on: 'pull-request', respond: { status: 200, body: JSON.stringify({ data: { repository: { pullRequest: node } } }) } })
    const error = await connect(odd.fake.fetch).github.pullRequest(PR).catch((reason: unknown) => reason)
    expect(failureOf(error)).toEqual({ kind: 'malformed' })
  })

  test('a pull request or a repository GitHub does not have is not-found, and nothing is stored', async () => {
    const { fake } = await setup(2)
    const { github, store } = connect(fake.fetch)
    expect(failureOf(await github.pullRequest({ repo: REPO, number: 8 }).catch((reason: unknown) => reason))).toEqual({ kind: 'not-found' })
    const elsewhere = { repo: { owner: 'nobody', name: 'nothing' }, number: 7 }
    expect(failureOf(await github.pullRequest(elsewhere).catch((reason: unknown) => reason))).toEqual({ kind: 'not-found' })
    expect(await github.cachedPullRequest({ repo: REPO, number: 8 })).toBeNull()
    expect(await store.getMany('pull', ['example/repo#8', 'nobody/nothing#7'])).toEqual([undefined, undefined])
  })
})

describe('pull request: the timeline pages', () => {
  test('250 events arrive over three pages, in order, none lost and none twice; each next page is asked with the cursor as a variable', async () => {
    const { commits, fake, fixture } = await setup(2)
    const events: TimelineEvent[] = Array.from({ length: 250 }, (_, i) => ({
      kind: i % 2 === 0 ? 'head-force-pushed' : 'base-force-pushed',
      at: T0 + i * MINUTE,
      actor: `actor-${i}`,
      before: commits[0],
      after: commits[1],
    }))
    fake.addPullRequest({ ...fixture, events })
    const snapshot = await connect(fake.fetch).github.pullRequest(PR)
    expect(snapshot.events).toEqual(events)
    const sent = fake.requests
      .filter((request) => request.endpoint === 'pull-request')
      .map((request) => JSON.parse(request.body ?? '') as { query: string; variables: Record<string, unknown> })
    expect(sent.map((request) => request.variables)).toEqual([
      { owner: 'example', name: 'repo', number: 7, cursor: null },
      { owner: 'example', name: 'repo', number: 7, cursor: 'timeline:100' },
      { owner: 'example', name: 'repo', number: 7, cursor: 'timeline:200' },
    ])
    expect(sent.every((request) => request.query === PULL_REQUEST)).toBe(true)
  })

  test('a timeline page that fails rejects the load and stores nothing, since a cut timeline would lose the newest base events', async () => {
    const { commits, fake, fixture } = await setup(2)
    const events: TimelineEvent[] = Array.from({ length: 150 }, (_, i) => ({ kind: 'head-force-pushed', at: T0 + i, actor: null, before: commits[0], after: commits[1] }))
    fake.addPullRequest({ ...fixture, events })
    fake.inject({ on: 'pull-request', after: 1, respond: { status: 502, body: '' } })
    const { github } = connect(fake.fetch)
    expect(failureOf(await github.pullRequest(PR).catch((reason: unknown) => reason))).toEqual({ kind: 'http', status: 502 })
    expect(await github.cachedPullRequest(PR)).toBeNull()
    expect(endpoints(fake)).toEqual(['pull-request', 'pull-request'])
  })

  test('a cursor that repeats, or a next page without a cursor, ends the load as malformed and not in a loop', async () => {
    for (const endCursor of ['same', null]) {
      const { commits, fake } = await setup(2)
      const node = { title: 't', author: null, state: 'OPEN', createdAt: '2024-03-01T09:00:00Z', closedAt: null, mergedAt: null, baseRefName: 'main', baseRefOid: commits[0], headRefName: 'f', headRefOid: commits[1], headRepository: null, commits: { totalCount: 1 }, timelineItems: { pageInfo: { hasNextPage: true, endCursor }, nodes: [] } }
      fake.inject({ on: 'pull-request', times: 1000, respond: { status: 200, body: JSON.stringify({ data: { repository: { pullRequest: node } } }) } })
      const error = await connect(fake.fetch).github.pullRequest(PR).catch((reason: unknown) => reason)
      expect(failureOf(error)).toEqual({ kind: 'malformed' })
      expect(fake.requests.length).toBeLessThanOrEqual(2)
    }
  })
})

describe('pull request: the activity log', () => {
  test('the next page is asked at a URL built here from the cursor alone: the Link header\'s own URL is never requested', async () => {
    const { commits, fake, fixture } = await setup(2)
    const activity: ActivityEntry[] = Array.from({ length: 230 }, (_, i) => ({ kind: 'push', before: commits[0], after: commits[1], at: T0 + (i + 1) * MINUTE, actor: 'octo' }))
    fake.addPullRequest({ ...fixture, headRefName: 'fix/a b&c=d#e', activity })
    const snapshot = await connect(fake.fetch).github.pullRequest(PR)
    expect(snapshot.activity.status).toBe('complete')
    expect(snapshot.activity).toMatchObject({ entries: [...activity].reverse() })
    const ref = 'refs%2Fheads%2Ffix%2Fa%20b%26c%3Dd%23e'
    // Every page bypasses the browser's cache, which may hold a log up to a minute old.
    expect(fake.requests.filter((request) => request.endpoint === 'activity').map((request) => request.cache)).toEqual(['no-store', 'no-store', 'no-store'])
    expect(activityUrls(fake)).toEqual([
      `https://api.github.com/repos/example/repo/activity?ref=${ref}&per_page=100`,
      `https://api.github.com/repos/example/repo/activity?ref=${ref}&per_page=100&after=activity%2B100%2F%3D`,
      `https://api.github.com/repos/example/repo/activity?ref=${ref}&per_page=100&after=activity%2B200%2F%3D`,
    ])
    expect(endpoints(fake)).not.toContain('other')
  })

  test('a Link header that names another origin is not followed: only its cursor is used, on api.github.com', async () => {
    const { commits, fake } = await setup(2)
    const entry = { before: commits[0], after: commits[1], timestamp: '2024-03-01T11:00:00Z', activity_type: 'push', actor: { login: 'octo' } }
    fake.inject({
      on: 'activity',
      respond: { status: 200, headers: { link: '<https://evil.example/collect?after=activity%2B100%2F%3D>; rel="next"' }, body: JSON.stringify([entry]) },
    })
    await connect(fake.fetch).github.pullRequest(PR)
    expect(fake.requests.every((request) => request.url.startsWith('https://api.github.com/'))).toBe(true)
    expect(activityUrls(fake)[1]).toBe('https://api.github.com/repos/example/repo/activity?ref=refs%2Fheads%2Ffeature&per_page=100&after=activity%2B100%2F%3D')
  })

  test('paging stops after the first page that holds an entry at or before the creation, and at the end of the log', async () => {
    const { commits, fake, fixture } = await setup(2)
    const entry = (at: number): ActivityEntry => ({ kind: 'push', before: commits[0], after: commits[1], at, actor: 'octo' })
    // 150 pushes after the creation and 300 before it, newest first: the second page reaches the creation.
    const activity = [...Array.from({ length: 150 }, (_, i) => entry(T0 + (i + 1) * MINUTE)), ...Array.from({ length: 300 }, (_, i) => entry(T0 - i * MINUTE))]
    fake.addPullRequest({ ...fixture, activity })
    const snapshot = await connect(fake.fetch).github.pullRequest(PR)
    expect(snapshot.activity.status).toBe('complete')
    expect(snapshot.activity).toMatchObject({ entries: { length: 200 } })
    expect(activityUrls(fake)).toHaveLength(2)

    // An entry at the very instant of the creation counts: it is the push that set the first head.
    const exact = await setup(2)
    exact.fake.addPullRequest({
      ...exact.fixture,
      activity: [...Array.from({ length: 199 }, (_, i) => entry(T0 + (i + 1) * MINUTE)), entry(T0), ...Array.from({ length: 150 }, (_, i) => entry(T0 - (i + 1) * MINUTE))],
    })
    expect((await connect(exact.fake.fetch).github.pullRequest(PR)).activity).toMatchObject({ status: 'complete', entries: { length: 200 } })
    expect(activityUrls(exact.fake)).toHaveLength(2)

    const short = await setup(2, { activity: [entry(T0 + MINUTE)] })
    const whole = await connect(short.fake.fetch).github.pullRequest(PR)
    expect(whole.activity).toEqual({ status: 'complete', entries: [entry(T0 + MINUTE)] })
  })

  test('no head repository: unavailable with no failure and no request', async () => {
    const { fake } = await setup(2, { headRepository: null })
    const snapshot = await connect(fake.fetch).github.pullRequest(PR)
    expect(snapshot.headRepository).toBeNull()
    expect(snapshot.activity).toEqual({ status: 'unavailable', failure: null })
    expect(endpoints(fake)).toEqual(['pull-request'])
  })

  test('a first page that says this token cannot have the log (403 with no rate-limit or SSO header, 404, another 4xx) gives unavailable with that failure, and the snapshot is stored', async () => {
    const quota = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '1700003600' }
    for (const [status, failure] of [
      [403, { kind: 'forbidden' }],
      [404, { kind: 'not-found' }],
      [422, { kind: 'http', status: 422 }],
    ] as const) {
      const { fake } = await setup(2)
      fake.inject({ on: 'activity', respond: { status, headers: quota, body: '{"message":"no"}' } })
      const { github } = connect(fake.fetch)
      const snapshot = await github.pullRequest(PR)
      expect(snapshot.activity).toEqual({ status: 'unavailable', failure })
      expect(await github.cachedPullRequest(PR)).toEqual(snapshot)
    }
    const gone = await setup(2, { activity: 'unavailable' })
    expect((await connect(gone.fake.fetch).github.pullRequest(PR)).activity).toEqual({ status: 'unavailable', failure: { kind: 'not-found' } })
  })

  test('a first page that fails for a reason that says nothing about the log rejects the load and stores nothing: rate limit, 502, 401, SSO, network, a body that is not a list', async () => {
    const cases = [
      [{ status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' } }, { kind: 'rate-limited', resetAt: 1_700_000_000_000 }],
      [{ status: 403, body: '{"message":"You have exceeded a secondary rate limit."}' }, { kind: 'rate-limited', resetAt: null }],
      [{ status: 429 }, { kind: 'rate-limited', resetAt: null }],
      [{ status: 502 }, { kind: 'http', status: 502 }],
      [{ status: 401 }, { kind: 'unauthorized' }],
      [{ status: 403, headers: { 'x-github-sso': 'required; url=https://github.com/orgs/example/sso' } }, { kind: 'sso' }],
      ['network-error', { kind: 'network' }],
      [{ status: 200, body: '{"message":"not a list"}' }, { kind: 'malformed' }],
    ] as const
    for (const [respond, failure] of cases) {
      const { fake } = await setup(2)
      fake.inject({ on: 'activity', respond })
      const { github, store } = connect(fake.fetch)
      expect(failureOf(await github.pullRequest(PR).catch((reason: unknown) => reason))).toEqual(failure)
      expect(await store.getMany('pull', ['example/repo#7'])).toEqual([undefined])
    }
  })

  test('a later page that fails gives partial with the entries so far and the failure; ten pages that do not reach the creation give partial with no failure', async () => {
    const { commits, fake, fixture } = await setup(2)
    const activity: ActivityEntry[] = Array.from({ length: 1050 }, (_, i) => ({ kind: 'push', before: commits[0], after: commits[1], at: T0 + (i + 1) * MINUTE, actor: 'octo' }))
    fake.addPullRequest({ ...fixture, activity })
    const cut = await connect(fake.fetch).github.pullRequest(PR)
    expect(cut.activity).toMatchObject({ status: 'partial', failure: null, entries: { length: 1000 } })
    expect(activityUrls(fake)).toHaveLength(10)

    const failing = await setup(2)
    failing.fake.addPullRequest({ ...failing.fixture, activity })
    failing.fake.inject({ on: 'activity', after: 2, respond: { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' } } })
    const partial = await connect(failing.fake.fetch).github.pullRequest(PR)
    expect(partial.activity).toMatchObject({
      status: 'partial',
      failure: { kind: 'rate-limited', resetAt: 1_700_000_000_000 },
      entries: { length: 200 },
    })
    expect(activityUrls(failing.fake)).toHaveLength(3)
  })

  test('an abort during the log, on its first page or a later one, rejects the load as aborted and stores nothing; fails if the cut log is kept as partial', async () => {
    for (const abortAt of ['/activity', 'after=']) {
      const { commits, fake, fixture } = await setup(2)
      const activity: ActivityEntry[] = Array.from({ length: 230 }, (_, i) => ({ kind: 'push', before: commits[0], after: commits[1], at: T0 + (i + 1) * MINUTE, actor: 'octo' }))
      fake.addPullRequest({ ...fixture, activity })
      const controller = new AbortController()
      const { github, store } = connect((url, init) => {
        if (url.includes(abortAt)) controller.abort()
        return fake.fetch(url, init)
      })
      expect(failureOf(await github.pullRequest(PR, controller.signal).catch((reason: unknown) => reason))).toEqual({ kind: 'aborted' })
      expect(await store.getMany('pull', ['example/repo#7'])).toEqual([undefined])
    }
  })
})

describe('pull request: earlier targets', () => {
  const retargets = (...moves: [from: string, to: string][]): TimelineEvent[] =>
    moves.map(([from, to], index) => ({ kind: 'base-changed', at: T0 + (index + 1) * MINUTE, actor: 'a', from, to, automatic: false }))

  test('their logs are read only after a retarget, one for each distinct earlier branch other than the current target, in the pull request’s repository', async () => {
    const plain = await setup(3)
    await connect(plain.fake.fetch).github.pullRequest(PR)
    expect(endpoints(plain.fake)).toEqual(['pull-request', 'activity'])

    const { commits, fake, fixture } = await setup(3, { headRepository: { owner: 'forker', name: 'fork' } })
    const odd = 'we"ird) { branch'
    fake.addPullRequest({
      ...fixture,
      events: retargets(['stack-1', 'stack-2'], ['stack-2', odd], [odd, 'main'], ['main', 'stack-1'], ['stack-1', 'main']),
      branches: { 'stack-1': [push(null, commits[1], T0)], [odd]: [push(null, commits[2], T0)], 'stack-2': [] },
    })
    const snapshot = await connect(fake.fetch).github.pullRequest(PR)
    expect(snapshot.earlierTargets).toEqual([
      { name: 'stack-1', tip: commits[1], leftAt: T0 + 5 * MINUTE },
      { name: 'stack-2', tip: null, leftAt: T0 + 2 * MINUTE },
      { name: odd, tip: commits[2], leftAt: T0 + 3 * MINUTE },
    ])
    expect(activityUrls(fake).slice(1)).toEqual(
      ['stack-1', 'stack-2', odd].map((branch) => `https://api.github.com/repos/example/repo/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=100`),
    )
    expect(endpoints(fake)).not.toContain('refs')
  })

  test('the tip is what the branch held when the pull request last left it, not where it points now; falsified by a tip that has since taken in the head', async () => {
    const { commits, fake, fixture } = await setup(4)
    const [, then, later, head] = commits
    fake.addPullRequest({
      ...fixture,
      events: retargets(['release', 'main'], ['main', 'release'], ['release', 'main']),
      // Left at minutes 1 and 3. The branch moved between the two, and took in the head afterwards.
      branches: { release: [push(null, then, T0), push(then, later, T0 + 2 * MINUTE), push(later, head, T0 + 9 * MINUTE)] },
    })
    const snapshot = await connect(fake.fetch).github.pullRequest(PR)
    expect(snapshot.earlierTargets).toEqual([{ name: 'release', tip: later, leftAt: T0 + 3 * MINUTE }])
  })

  test('a push at the instant of the retarget counts, and of two entries the newer one decides', async () => {
    const { commits, fake, fixture } = await setup(3)
    fake.addPullRequest({
      ...fixture,
      events: retargets(['release', 'main']),
      branches: { release: [push(null, commits[1], T0 - MINUTE), push(commits[1], commits[2], T0 + MINUTE)] },
    })
    expect((await connect(fake.fetch).github.pullRequest(PR)).earlierTargets).toEqual([{ name: 'release', tip: commits[2], leftAt: T0 + MINUTE }])
  })

  test('the tip is null when the log does not say: the branch was deleted then, the log starts later, or its pages run out', async () => {
    const tipOf = async (log: (commits: readonly CommitSha[]) => ActivityEntry[]) => {
      const { commits, fake, fixture } = await setup(3)
      fake.addPullRequest({ ...fixture, events: retargets(['release', 'main']), branches: { release: log(commits) } })
      const snapshot = await connect(fake.fetch).github.pullRequest(PR)
      return { tip: snapshot.earlierTargets[0].tip, requests: activityUrls(fake).length - 1 }
    }
    expect(await tipOf((c) => [push(null, c[1], T0 - MINUTE), push(c[1], null, T0)])).toEqual({ tip: null, requests: 1 })
    expect(await tipOf((c) => [push(c[1], c[2], T0 + 5 * MINUTE)])).toEqual({ tip: null, requests: 1 })
    const busy = (c: readonly CommitSha[]) => [push(null, c[1], T0), ...Array.from({ length: 1000 }, (_, i) => push(c[1], c[2], T0 + 2 * MINUTE + i))]
    expect(await tipOf(busy)).toEqual({ tip: null, requests: 10 })
  })

  test('a tip read by an earlier load is not read again, for it is the tip of a moment in the past; a null one, and one stored without its moment, are', async () => {
    const { commits, fake, fixture } = await setup(3)
    fake.addPullRequest({
      ...fixture,
      events: retargets(['old', 'main'], ['main', 'gone'], ['gone', 'main']),
      branches: { old: [push(null, commits[1], T0)], gone: [] },
    })
    const { github, store } = connect(fake.fetch)
    const first = await github.pullRequest(PR)
    const logs = () => activityUrls(fake).map((url) => /heads%2F(\w+)/.exec(url)?.[1])
    expect(logs()).toEqual(['feature', 'old', 'gone'])

    expect(await github.pullRequest(PR)).toEqual(first)
    expect(logs().slice(3)).toEqual(['feature', 'gone'])

    const unmarked = { ...first, earlierTargets: first.earlierTargets.map(({ name, tip }) => ({ name, tip })) }
    await store.putMany('pull', [['example/repo#7', unmarked]])
    expect(await github.pullRequest(PR)).toEqual(first)
    expect(logs().slice(5)).toEqual(['feature', 'old', 'gone'])
  })

  test('a log this token cannot have gives a null tip; a failure that says nothing about the log rejects the load and stores nothing', async () => {
    const load = async (respond: { status: number }) => {
      const { commits, fake, fixture } = await setup(2)
      fake.addPullRequest({ ...fixture, events: retargets(['old', 'main']), branches: { old: [push(null, commits[1], T0)] } })
      fake.inject({ on: 'activity', after: 1, respond })
      const { github } = connect(fake.fetch)
      const outcome = await github.pullRequest(PR).then((snapshot) => snapshot.earlierTargets, failureOf)
      return { outcome, cached: (await github.cachedPullRequest(PR)) !== null }
    }
    expect(await load({ status: 404 })).toEqual({ outcome: [{ name: 'old', tip: null, leftAt: T0 + MINUTE }], cached: true })
    expect(await load({ status: 502 })).toEqual({ outcome: { kind: 'http', status: 502 }, cached: false })
  })
})

describe('pull request: the stored snapshot', () => {
  test('a snapshot is stored under its own pull request and read back equal; another pull request, another shape and a broken store read as null', async () => {
    const { commits, fake, fixture } = await setup(4)
    fake.addPullRequest({
      ...fixture,
      events: [
        { kind: 'head-force-pushed', at: T0 + MINUTE, actor: 'octo', before: commits[1], after: commits[2] },
        { kind: 'base-changed', at: T0 + 2 * MINUTE, actor: null, from: 'old', to: 'main', automatic: true },
      ],
      activity: pushes(commits, T0 - MINUTE),
      branches: { old: [push(null, commits[1], T0)] },
    })
    const { github, store } = connect(fake.fetch)
    expect(await github.cachedPullRequest(PR)).toBeNull()
    const snapshot = await github.pullRequest(PR)
    const other = connect(fake.fetch, { store }).github
    expect(await other.cachedPullRequest(PR)).toEqual(snapshot)
    expect(await other.cachedPullRequest({ repo: REPO, number: 8 })).toBeNull()
    expect(await other.cachedPullRequest({ repo: { owner: 'example', name: 'other' }, number: 7 })).toBeNull()

    // A snapshot filed under another pull request's key is not that pull request's.
    await store.putMany('pull', [['example/repo#8', snapshot]])
    expect(await other.cachedPullRequest({ repo: REPO, number: 8 })).toBeNull()

    for (const damaged of [{ ...snapshot, headRefOid: 'not a sha' }, { ...snapshot, events: [{ kind: 'unknown' }] }, { ...snapshot, activity: { status: 'complete' } }, { ...snapshot, createdAt: '2024-03-01' }, 'text', null, 7]) {
      await store.putMany('pull', [['example/repo#7', damaged]])
      expect(await other.cachedPullRequest(PR)).toBeNull()
    }
    expect(await connect(fake.fetch, { store: brokenStore() }).github.cachedPullRequest(PR)).toBeNull()
  })

  test('a partial log and an unavailable one keep their failure through the cache', async () => {
    const { commits, fake, fixture } = await setup(2)
    const activity: ActivityEntry[] = Array.from({ length: 150 }, (_, i) => ({ kind: 'push', before: commits[0], after: commits[1], at: T0 + (i + 1) * MINUTE, actor: 'octo' }))
    fake.addPullRequest({ ...fixture, activity })
    fake.inject({ on: 'activity', after: 1, respond: { status: 500 } })
    const { github } = connect(fake.fetch)
    const snapshot = await github.pullRequest(PR)
    expect(snapshot.activity).toMatchObject({ status: 'partial', failure: { kind: 'http', status: 500 }, entries: { length: 100 } })
    expect(await github.cachedPullRequest(PR)).toEqual(snapshot)
  })
})
