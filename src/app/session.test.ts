import { describe, expect, it } from 'vitest'
import type { CommitInfo, CompareInput, CompareObserver, CompareOutcome, Row, Sources } from '../core/types.ts'
import type { GitHub, GitHubFailure, PullRequestSnapshot, RangeAnswer } from '../github/types.ts'
import type { FakeNavigation, FakeTimers } from '../testing/fake-browser.ts'
import { createFakeNavigation, createFakeSettings, createFakeTimers } from '../testing/fake-browser.ts'
import { MAX_EXTRA_REQUESTS, MAX_UNASKED_CHECKS } from './needs.ts'
import { createSession } from './session.ts'
import { MAX_FINISHED_COMPARISONS, MIN_RETRY_WAIT_MS } from './state.ts'
import {
  commit,
  commitRow,
  comparison,
  fakeCore,
  fakeHistory,
  found,
  identicalRow,
  meta,
  oid,
  planned,
  PR,
  rebased,
  REPO,
  sha,
  snapshot,
} from './test-support.ts'
import type { CommitCheck, ComparisonView, PullView, Session, Settings, View, ViewName } from './types.ts'
import { pullRequestUrl } from './url.ts'

// ---------------------------------------------------------------------------
// A GitHub client and a `compare` whose calls stay open until the test answers them

interface Call {
  readonly name: 'cached' | 'pull' | 'range' | 'version' | 'upstream' | 'compare' | 'full'
  /// `tip...head` for a range or version, `from...to` for the renames
  /// between two bases, the four commits for a comparison, and those
  /// followed by a space and the row's key for a row in full.
  readonly what: string
  readonly signal: AbortSignal | undefined
  readonly input?: CompareInput
  readonly sources?: Sources
  readonly observer?: CompareObserver
  open: boolean
  resolve(value: unknown): void
  reject(error: unknown): void
}

function gitHubError(failure: GitHubFailure): Error {
  return Object.assign(new Error(failure.kind), { name: 'GitHubError', failure })
}

/// What GitHub answers in a test.
interface World {
  readonly snapshot: PullRequestSnapshot
  readonly cached?: PullRequestSnapshot | null
  /// By `tip...head`; a range not listed is not found.
  readonly ranges: Readonly<Record<string, RangeAnswer>>
  readonly rows?: readonly Row[]
  /// The commits of a version by its head, oldest first; one commit named
  /// after the head when not listed. A listed commit with a parent is also
  /// found as the range `parent...commit`.
  readonly commits?: Readonly<Record<string, readonly CommitInfo[]>>
}

interface Rig {
  readonly session: Session
  readonly navigation: FakeNavigation
  readonly settings: Settings
  readonly timers: FakeTimers
  readonly calls: Call[]
  /// The signal of each `trees` call.
  readonly treeSignals: (AbortSignal | undefined)[]
  readonly forgets: { done(): void }[]
  /// Calls not yet answered, aborted or not.
  open(name?: Call['name']): Call[]
  /// Lets promise callbacks run.
  flush(): Promise<void>
  /// Answers every open call from `world`, and those that follow, until none is open.
  settle(world: World): Promise<void>
}

const H1 = sha('1')
const H2 = sha('2')
const H3 = sha('3')
const TIP = sha('0')
const B1 = sha('a')
const B2 = sha('b')
const OTHER_PR = 'https://github.com/example/repo/pull/8'

interface RigOptions {
  readonly token?: string | null
  readonly github?: Partial<GitHub>
  /// `compare` reports this many listings before it returns its promise.
  readonly eagerListings?: number
}

function rig(search: string, options: RigOptions = {}): Rig {
  const calls: Call[] = []
  const treeSignals: Rig['treeSignals'] = []
  const forgets: Rig['forgets'] = []
  const call = <T>(name: Call['name'], what: string, signal?: AbortSignal, extra: Partial<Call> = {}): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const made: Call = {
        name,
        what,
        signal,
        ...extra,
        open: true,
        resolve: (value) => {
          made.open = false
          resolve(value as T)
        },
        reject: (error) => {
          made.open = false
          reject(error)
        },
      }
      calls.push(made)
    })
  const github: GitHub = {
    cachedPullRequest: (pr) => call('cached', pullRequestUrl(pr)),
    pullRequest: (pr, signal) => call('pull', pullRequestUrl(pr), signal),
    mergeBase: (_repo, tip, head, signal) => call('range', `${tip}...${head}`, signal),
    version: (_repo, tip, head, signal) => call('version', `${tip}...${head}`, signal),
    renamesBetween: (_repo, from, to, signal) => call('upstream', `${from}...${to}`, signal),
    trees: (_repo, signal) => {
      treeSignals.push(signal)
      return { listTrees: () => Promise.reject(new Error('the fake compare lists no tree')) }
    },
    blobs: () => ({ getBlobs: () => Promise.reject(new Error('the fake compare reads no blob')) }),
    forget: () => new Promise<void>((done) => forgets.push({ done })),
    ...options.github,
  }
  const compare = (input: CompareInput, sources: Sources, observer?: CompareObserver): Promise<CompareOutcome> => {
    const four = [input.old.base, input.old.head, input.new.base, input.new.head].join(',')
    if (options.eagerListings !== undefined) observer?.walked?.(options.eagerListings)
    return call('compare', four, treeSignals.at(-1), { input, sources, observer })
  }
  const rowInFull = (input: CompareInput, sources: Sources, key: string): Promise<Row | null> => {
    const four = [input.old.base, input.old.head, input.new.base, input.new.head].join(',')
    return call('full', `${four} ${key}`, treeSignals.at(-1), { input, sources })
  }
  const navigation = createFakeNavigation(search)
  const settings = createFakeSettings(options.token === undefined ? 'secret-token' : options.token)
  const timers = createFakeTimers(1_000_000)
  const session = createSession({
    core: { ...fakeCore, compare, rowInFull },
    history: fakeHistory,
    github,
    navigation,
    settings,
    timers,
    maxBlobBytes: 1000,
  })
  const flush = async () => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  }
  const open = (name?: Call['name']) => calls.filter((made) => made.open && (name === undefined || made.name === name))
  const settle = async (world: World) => {
    for (let round = 0; round < 50; round++) {
      await flush()
      const pending = open()
      if (pending.length === 0) return
      for (const made of pending) answer(made, world)
    }
    throw new Error('the session did not come to rest')
  }
  return { session, navigation, settings, timers, calls, treeSignals, forgets, open, flush, settle }
}

function answer(made: Call, world: World): void {
  if (made.signal?.aborted) return made.reject(gitHubError({ kind: 'aborted' }))
  const range = (): RangeAnswer => world.ranges[made.what] ?? { kind: 'not-found' }
  switch (made.name) {
    case 'cached':
      return made.resolve(world.cached ?? null)
    case 'pull':
      return made.resolve(world.snapshot)
    case 'range':
      return made.resolve(range())
    case 'version': {
      const [tip, head] = made.what.split('...')
      const paths = [`dir/${head[0]}.txt`]
      const ranged = range()
      if (ranged.kind === 'found') {
        return made.resolve({ ...ranged, meta: meta(paths, world.commits?.[head] ?? [commit(head[0])]) })
      }
      const listed = Object.values(world.commits ?? {}).flat()
      const alone = listed.find((candidate) => candidate.sha === head && candidate.parents[0] === tip)
      return made.resolve(alone ? { ...found(alone.parents[0]), meta: meta(paths, [alone]) } : ranged)
    }
    case 'upstream':
      return made.resolve(meta().renames)
    case 'compare': {
      const { old, new: next } = made.input!
      const commits = { b1: old.base, h1: old.head, b2: next.base, h2: next.head }
      return made.resolve({ kind: 'compared', comparison: comparison(commits, world.rows ?? []) })
    }
    case 'full': {
      const key = made.what.slice(made.what.indexOf(' ') + 1)
      return made.resolve(world.rows?.find((row) => row.key === key) ?? null)
    }
  }
}

/// Three pushes onto one target: H1 was built on B1, H2 and H3 on B2.
const WORLD: World = {
  snapshot: snapshot([H1, H2, H3]),
  ranges: {
    [`${TIP}...${H1}`]: found(B1),
    [`${TIP}...${H2}`]: found(B2),
    [`${TIP}...${H3}`]: found(B2, 2),
  },
}

function link(heads: { commit?: string; base?: string } = {}): string {
  const commitPart = heads.commit === undefined ? '' : `&commit=${heads.commit}`
  const basePart = heads.base === undefined ? '' : `&base=${heads.base}`
  return `?pull=${pullRequestUrl(PR)}${commitPart}${basePart}`
}

function pullOf(view: View): Extract<PullView, { kind: 'pull' }> {
  if (view.pull.kind !== 'pull') throw new Error(`the view shows ${view.pull.kind}, not a pull request`)
  return view.pull
}

function pairOf(view: View): Extract<ComparisonView, { kind: 'named' }> {
  const shown = pullOf(view).comparison
  if (shown?.kind !== 'named') throw new Error(`the comparison is ${shown?.kind ?? 'absent'}`)
  return shown
}

/// The four commits of the finished comparison on the page, as one string.
function shownFour(view: View): string {
  const { result } = pairOf(view)
  if (result.state !== 'ready') throw new Error(`the result is ${result.state}`)
  const { b1, h1, b2, h2 } = result.comparison.commits
  return [b1, h1, b2, h2].join(',')
}

// ---------------------------------------------------------------------------
// One commit compared alone
//
//   B1 - 4 - 5 - H1      old version: 4, 5, H1
//   B2 - 6 - 7 - H2      new version: 6 is 4 rebased, 7 is new, H2 is H1 rebased
//
// The commit list: 4 with 6, 7 added, H1 with H2, 5 dropped.

const [O1, O2, N1, N2] = ['4', '5', '6', '7'].map(sha)
const STACK: World = {
  snapshot: snapshot([H1, H2]),
  ranges: { [`${TIP}...${H1}`]: found(B1, 3), [`${TIP}...${H2}`]: found(B2, 3) },
  commits: {
    [H1]: [commit('4', 'a'), commit('5', '4'), commit('1', '5')],
    [H2]: [rebased(commit('4', 'a'), '6', 'b'), commit('7', '6'), rebased(commit('1', '5'), '2', '7')],
  },
}
/// STACK and a third push H3 on B2: the default pair is not PAIR.
const LATER_PUSH: World = { ...STACK, snapshot: snapshot([H1, H2, H3]), ranges: { ...STACK.ranges, [`${TIP}...${H3}`]: found(B2, 2) } }
/// STACK after a first push H3 on B1: H3 is another old head for H1 and H2.
const EARLIER_PUSH: World = { ...STACK, snapshot: snapshot([H3, H1, H2]), ranges: { ...STACK.ranges, [`${TIP}...${H3}`]: found(B1) } }
const PAIR = link({ commit: H2, base: H1 })
const WHOLE = [B1, H1, B2, H2].join(',')
const FIRST = [B1, O1, B2, N1].join(',')
const LAST = [O2, H1, N2, H2].join(',')
const ADDED = [N1, N1, N1, N2].join(',')
const NEW_VIEW = [B2, B2, B2, H2].join(',')
const OLD_VIEW = [B1, B1, B1, H1].join(',')
const focusLink = (only: string, onlyOld?: string) => `${PAIR}&only=${only}${onlyOld === undefined ? '' : `&onlyold=${onlyOld}`}`

const compared = (page: Rig) => page.calls.filter((made) => made.name === 'compare').map((made) => made.what)

function checksOf(view: View): readonly CommitCheck[] {
  const { commits } = pairOf(view)
  if (commits.state !== 'ready') throw new Error(`the commit list is ${commits.state}`)
  return commits.checks
}

/// Answers everything but `compare` until a comparison is waiting.
async function upToCompare(page: Rig, world: World = WORLD): Promise<Call> {
  for (let step = 0; step < 6; step++) {
    await page.flush()
    for (const made of page.open().filter((open) => open.name !== 'compare')) answer(made, world)
  }
  const running = page.open('compare').at(-1)
  if (!running) throw new Error('no comparison was started')
  return running
}

/// Answers everything but `compare`, and the call for `held` when one is
/// given, until a comparison of `four` is open.
async function upToComparison(page: Rig, world: World, four: string, held?: string): Promise<Call> {
  for (let step = 0; step < 12; step++) {
    await page.flush()
    const running = page.open('compare').find((made) => made.what === four)
    if (running) return running
    for (const made of page.open().filter((open) => open.name !== 'compare' && open.what !== held)) answer(made, world)
  }
  throw new Error(`no comparison of ${four} was started`)
}

/// Answers everything but comparisons until only comparisons are open.
async function upToComparisons(page: Rig, world: World): Promise<void> {
  for (let step = 0; step < 30; step++) {
    await page.flush()
    const others = page.open().filter((made) => made.name !== 'compare')
    if (others.length === 0) return
    for (const made of others) answer(made, world)
  }
  throw new Error('requests kept coming')
}

/// Two versions of `count` commits each, every one rewritten.
function rewritten(count: number): World {
  return {
    snapshot: snapshot([H1, H2]),
    ranges: { [`${TIP}...${H1}`]: found(B1, count), [`${TIP}...${H2}`]: found(B2, count) },
    commits: { [H1]: commitRow(count, 0x1000, B1, H1), [H2]: commitRow(count, 0x2000, B2, H2) },
  }
}

/// Answers every request as GitHub answers a token it refuses, until none is open.
async function refuseAll(page: Rig, failure: GitHubFailure = { kind: 'unauthorized' }): Promise<void> {
  for (let round = 0; round < 50; round++) {
    await page.flush()
    const pending = page.open()
    if (pending.length === 0) return
    for (const made of pending) made.reject(gitHubError(made.signal?.aborted ? { kind: 'aborted' } : failure))
  }
  throw new Error('requests kept coming')
}

const viewsOf = (page: Rig) => pairOf(page.session.getView()).views
const ROWS: World = { ...STACK, rows: [identicalRow('a.txt')] }
const fullOf = (page: Rig, view: ViewName = 'interdiff') => pairOf(page.session.getView()).views[view]?.full
const fullReads = (page: Rig) => page.calls.filter((made) => made.name === 'full')

describe('loading a URL', () => {
  it('a URL that names nothing valid writes nothing and requests nothing it does not name: no pull, a pull that is no pull request URL, a head that is not 40 hex digits', async () => {
    const cases: [string, (view: View) => unknown, unknown, string[]][] = [
      ['', (view) => view.pull, { kind: 'none' }, []],
      [`?pull=https://example.test/x%22y&commit=${H2}`, (view) => view.pull, { kind: 'invalid', text: 'https://example.test/x"y' }, []],
      [link({ commit: 'abc123' }), (view) => pullOf(view).comparison, { kind: 'unnamed', param: 'commit', text: 'abc123' }, ['cached', 'pull']],
    ]
    for (const [search, shown, expected, requested] of cases) {
      const page = rig(search)
      await page.settle(WORLD)
      expect(shown(page.session.getView()), search).toEqual(expected)
      expect(page.calls.map((made) => made.name).sort(), search).toEqual(requested)
      expect(page.navigation.writes, search).toEqual([])
    }
  })

  it('without a token reads the cache and fetches nothing', async () => {
    const page = rig(link(), { token: null })
    await page.settle(WORLD)
    expect(page.calls.map((made) => made.name)).toEqual(['cached'])
    expect(pullOf(page.session.getView()).history.fetch).toEqual({ state: 'needs-token' })
    expect(page.session.getView().hasToken).toBe(false)
  })
})

describe('writing the URL', () => {
  it('rewrites the URL to the one it names by one replaceState, only once the fetch has answered: defaults filled in, upper case and escapes made canonical; no entry added', async () => {
    const page = rig(link())
    await page.flush()
    page.open('cached')[0].resolve(snapshot([H1, H2]))
    await page.flush()
    expect(pairOf(page.session.getView()).key).toBe(`${H2}:${H1}`)
    expect(page.navigation.writes).toEqual([])
    await page.settle(WORLD)
    expect(page.navigation.writes).toEqual([{ how: 'replace', search: link({ commit: H3, base: H2 }) }])
    expect(page.navigation.entries).toHaveLength(1)

    const escaped = rig(`?pull=${encodeURIComponent(pullRequestUrl(PR) + '/files')}&commit=${'B'.repeat(40)}&base=${H1}`)
    await escaped.settle({ ...WORLD, snapshot: snapshot([H1, B2]), ranges: {} })
    expect(escaped.navigation.writes).toEqual([{ how: 'replace', search: link({ commit: B2, base: H1 }) }])
    expect(escaped.navigation.entries).toHaveLength(1)
  })

  it('each choice writes one pushState naming what it chose: selectNew, selectOld, selectCommit per line kind (pair, added, dropped, null), selectView (the interdiff takes view out), openPullRequest', async () => {
    const page = rig(link({ commit: H3, base: H2 }))
    await page.settle(LATER_PUSH)
    page.session.selectNew(H2)
    page.session.selectOld('none')
    page.session.selectOld(H1)
    await page.settle(LATER_PUSH)
    for (const index of [0, 1, 2, 3, null]) page.session.selectCommit(index)
    for (const view of ['new', 'old', 'interdiff'] as const) page.session.selectView(view)
    expect(page.session.openPullRequest('github.com/example/repo/pull/8/files')).toBe(true)
    expect(page.navigation.writes).toEqual(
      [
        PAIR,
        link({ commit: H2, base: 'none' }),
        PAIR,
        focusLink(N1, O1),
        focusLink(N2),
        focusLink(H2, H1),
        `${PAIR}&onlyold=${O2}`,
        PAIR,
        `${PAIR}&view=new`,
        `${PAIR}&view=old`,
        PAIR,
        `?pull=${OTHER_PR}`,
      ].map((search) => ({ how: 'push', search })),
    )
  })

  it('keeps old before new: a new head at or before the old one moves old to the push before it, or to none; an old head at or after the new one moves new to the push after it', async () => {
    const cases: [string, (session: Session) => void, string][] = [
      [link({ commit: H3, base: H1 }), (session) => session.selectNew(H2), link({ commit: H2, base: H1 })],
      [link({ commit: H3, base: H2 }), (session) => session.selectNew(H2), link({ commit: H2, base: H1 })],
      [link({ commit: H3, base: H2 }), (session) => session.selectNew(H1), link({ commit: H1, base: 'none' })],
      [link({ commit: H3, base: H1 }), (session) => session.selectOld(H2), link({ commit: H3, base: H2 })],
      [link({ commit: H2, base: H1 }), (session) => session.selectOld(H2), link({ commit: H3, base: H2 })],
      [link({ commit: H1, base: 'none' }), (session) => session.selectOld(H2), link({ commit: H3, base: H2 })],
    ]
    for (const [search, choose, chosen] of cases) {
      const page = rig(search)
      await page.settle(WORLD)
      choose(page.session)
      expect(page.navigation.writes, search).toEqual([{ how: 'push', search: chosen }])
    }
  })

  it('a choice that names nothing new writes nothing, requests nothing and tells nobody: the new or old head shown, a disabled push, an old head with no push after it to move the new one to, a line or view before the history answered, an index outside the list, the line focused, null without a focus, text that is no pull request URL, a view not available or already shown, loadView of a view not available', async () => {
    const gone: World = { ...WORLD, ranges: { ...WORLD.ranges, [`${TIP}...${H1}`]: { kind: 'not-found' } } }
    const unavailable = (session: Session) => {
      const { available } = pairOf(session.getView()).view
      for (const view of ['interdiff', 'new', 'old'] as const) {
        if (!available.includes(view)) session.loadView(view)
        session.selectView(view)
      }
    }
    const cases: [string, World | null, (session: Session) => void][] = [
      [
        link({ commit: H3, base: H2 }),
        WORLD,
        (session) => {
          session.selectNew(H3)
          session.selectOld(H2)
          session.selectOld(H3)
        },
      ],
      [link({ commit: H3, base: H1 }), gone, (session) => session.selectNew(H1)],
      [
        PAIR,
        null,
        (session) => {
          session.selectCommit(0)
          session.selectView('new')
        },
      ],
      [focusLink(N2), STACK, (session) => [4, -1, 0.5, Number.NaN, 1].forEach((index) => session.selectCommit(index))],
      [
        PAIR,
        STACK,
        (session) => {
          session.selectCommit(null)
          session.selectView('interdiff')
          expect(session.openPullRequest('https://github.com/example/re"po/pull/7')).toBe(false)
        },
      ],
      ...[`${link({ commit: H2, base: 'none' })}&view=old`, `${focusLink(N2)}&view=old`, `${PAIR}&onlyold=${O2}`, `${focusLink('abc')}&view=new`].map(
        (search): [string, World, (session: Session) => void] => [search, STACK, unavailable],
      ),
    ]
    for (const [search, world, choose] of cases) {
      const page = rig(search)
      const rest = () => (world === null ? page.flush() : page.settle(world))
      await rest()
      const [before, calls] = [page.session.getView(), page.calls.length]
      let told = 0
      page.session.subscribe(() => void (told += 1))
      choose(page.session)
      await rest()
      expect([page.session.getView() === before, page.calls.length, told, page.navigation.writes], search).toEqual([true, calls, 0, []])
    }
  })

  it('another new head, old head or pull request drops the focus and the view in the same write, and opens the pull request named', async () => {
    const page = rig(`${focusLink(N1, O1)}&view=new`)
    await page.settle(EARLIER_PUSH)
    page.session.selectNew(H1)
    page.navigation.back()
    page.session.selectOld(H3)
    page.navigation.back()
    expect(page.session.openPullRequest(` ${OTHER_PR} `)).toBe(true)
    expect(page.navigation.writes).toEqual([
      { how: 'push', search: link({ commit: H1, base: H3 }) },
      { how: 'push', search: link({ commit: H2, base: H3 }) },
      { how: 'push', search: `?pull=${OTHER_PR}` },
    ])
    expect(page.open('pull').map((made) => made.what)).toEqual([OTHER_PR])
  })

  it('opening the pull request the URL names fetches it again and keeps the comparison the URL names', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    await page.settle(WORLD)
    expect(page.session.openPullRequest(` ${pullRequestUrl(PR)}/files `)).toBe(true)
    expect(page.open('pull')).toHaveLength(1)
    // The history fetched before stays on the page as a cached one.
    expect(pullOf(page.session.getView()).history.shown?.from).toBe('cache')

    await page.settle(WORLD)
    expect(pullOf(page.session.getView()).history.shown?.from).toBe('network')
    expect(pairOf(page.session.getView()).key).toBe(`${H2}:${H1}`)
    expect(page.navigation.writes).toEqual([])
  })

  it('a link opened without a token shows its own comparison once a token is given and its pull request opened again: another pair, or no focus, falsifies it', async () => {
    const world = LATER_PUSH
    for (const search of [PAIR, focusLink(N1, O1)]) {
      const page = rig(search, { token: null })
      await page.settle(world)
      page.session.setToken('a-token')
      expect(page.session.openPullRequest(pullOf(page.session.getView()).url)).toBe(true)
      await page.settle(world)
      expect(page.navigation.search()).toBe(search)
      expect(page.navigation.writes).toEqual([])
      expect(page.calls.filter((made) => made.name === 'pull')).toHaveLength(1)
      expect(pairOf(page.session.getView()).key).toBe(`${H2}:${H1}`)
      expect(shownFour(page.session.getView())).toBe(search === PAIR ? WHOLE : FIRST)
    }
  })

  it('a second open while the fetch runs starts no second fetch', async () => {
    const page = rig('')
    page.session.openPullRequest(pullRequestUrl(PR))
    page.session.openPullRequest(pullRequestUrl(PR))
    await page.flush()
    expect(page.calls.filter((made) => made.name === 'pull')).toHaveLength(1)
    expect(page.navigation.writes).toEqual([{ how: 'push', search: link() }])
  })

  it('never puts the token in the address bar', async () => {
    const page = rig(link())
    await page.settle(WORLD)
    page.session.setToken('another-secret')
    page.session.selectNew(H2)
    page.session.selectOld('none')
    await page.settle(WORLD)
    for (const entry of [...page.navigation.entries, ...page.navigation.writes.map((write) => write.search)]) {
      expect(entry).not.toContain('secret')
    }
    expect(JSON.stringify(page.session.getView())).not.toContain('secret')
  })
})

describe('Back and Forward', () => {
  it('Back and Forward over a row, a view and a focus show what is stored: each compared once, nothing fetched again, nothing written', async () => {
    const page = rig(link())
    await page.settle(LATER_PUSH)
    const choices = [
      () => page.session.selectNew(H2),
      () => page.session.selectView('new'),
      () => page.session.selectView('old'),
      () => page.session.selectCommit(1),
    ]
    for (const choose of choices) {
      choose()
      await page.settle(LATER_PUSH)
    }
    // Entry by entry: the default pair, PAIR, its two views, and the added line under view=old.
    const stored: [ViewName, string][] = [
      ['interdiff', [B2, H2, B2, H3].join(',')],
      ['interdiff', WHOLE],
      ['new', NEW_VIEW],
      ['old', OLD_VIEW],
      ['new', ADDED],
    ]
    // The commit checks of a list left are trimmed and asked again: they are not counted.
    const asked = () => ({
      compared: stored.map(([, four]) => compared(page).filter((what) => what === four).length),
      fetched: page.calls.filter((made) => made.name !== 'compare').length,
      written: page.navigation.writes.length,
    })
    const before = asked()
    expect(before.compared).toEqual(stored.map(() => 1))
    const shown = async () => {
      await page.flush()
      return [pairOf(page.session.getView()).view.shown, shownFour(page.session.getView())]
    }
    expect(await shown()).toEqual(stored[4])
    for (let entry = 3; entry >= 0; entry--) {
      expect(page.navigation.back()).toBe(true)
      expect(await shown(), `back to ${entry}`).toEqual(stored[entry])
    }
    expect(page.navigation.back()).toBe(false)
    for (let entry = 1; entry < stored.length; entry++) {
      expect(page.navigation.forward()).toBe(true)
      expect(await shown(), `forward to ${entry}`).toEqual(stored[entry])
    }
    expect(asked()).toEqual(before)

    page.session.selectCommit(null)
    expect(await shown()).toEqual(['old', OLD_VIEW])
    expect(asked()).toEqual({ ...before, written: before.written + 1 })
  })

  it('Back to an entry left before its fetch answered fills it in with replaceState and adds none', async () => {
    const page = rig(link())
    await page.flush()
    page.session.openPullRequest('https://github.com/example/repo/pull/8')
    await page.flush()
    expect(page.navigation.entries).toEqual([link(), '?pull=https://github.com/example/repo/pull/8'])

    page.navigation.back()
    await page.settle(WORLD)
    expect(page.navigation.entries).toEqual([link({ commit: H3, base: H2 }), '?pull=https://github.com/example/repo/pull/8'])
    expect(page.navigation.writes.filter((write) => write.how === 'push')).toHaveLength(1)
  })
})

describe('a superseded selection', () => {
  it('an answer or report of a request the URL left never reaches the page: a version under another row, a comparison and its observer under another old head, a focus under another focus, a view under another view, checks under another old head or pull request', async () => {
    const late = (made: Call, four: Parameters<typeof comparison>[0]) => {
      made.observer?.walked?.(3)
      made.observer?.planned?.([planned('late.txt')])
      made.observer?.row?.(0, identicalRow('late.txt'))
      made.resolve({ kind: 'compared', comparison: comparison(four, [identicalRow('late.txt')]) })
    }
    const checksLeft = (leave: (page: Rig) => void) => async () => {
      const page = rig(PAIR)
      await upToComparisons(page, STACK)
      answer(page.open('compare')[0], STACK)
      await upToComparisons(page, STACK)
      const checks = page.open('compare')
      expect(checks.map((made) => made.what)).toEqual([FIRST, LAST])
      leave(page)
      await page.flush()
      return { page, left: checks, answer: () => checks.forEach((made) => late(made, { b1: B1, h1: O1, b2: B2, h2: N1 })) }
    }
    const scenarios: Record<string, () => Promise<{ page: Rig; left: Call[]; answer(): void }>> = {
      'a version under another pair': async () => {
        const page = rig(PAIR)
        await page.flush()
        page.open('cached')[0].resolve(null)
        page.open('pull')[0].resolve(WORLD.snapshot)
        await page.flush()
        const forH1 = page.open('version').find((made) => made.what === `${TIP}...${H1}`)!
        page.session.selectOld(H2)
        await page.flush()
        return { page, left: [forH1], answer: () => forH1.resolve({ ...found(B1), meta: meta() }) }
      },
      'a comparison under another old head': async () => {
        const page = rig(PAIR)
        await page.settle({ ...WORLD, rows: [] })
        page.session.selectOld(H2)
        const running = await upToCompare(page)
        expect(pairOf(page.session.getView()).result).toEqual({ state: 'loading', listings: 0, partial: null })
        page.session.selectOld(H1)
        await page.flush()
        return { page, left: [running], answer: () => late(running, { b1: B2, h1: H2, b2: B2, h2: H3 }) }
      },
      'a focus under another focus': async () => {
        const page = rig(focusLink(N2))
        const running = await upToComparison(page, STACK, ADDED)
        page.session.selectCommit(0)
        await page.settle(STACK)
        expect(shownFour(page.session.getView())).toBe(FIRST)
        return { page, left: [running], answer: () => late(running, { b1: N1, h1: N1, b2: N1, h2: N2 }) }
      },
      'a view under another view': async () => {
        const page = rig(`${PAIR}&view=new`)
        const running = await upToComparison(page, STACK, NEW_VIEW)
        page.session.selectView('old')
        await page.settle(STACK)
        expect(shownFour(page.session.getView())).toBe(OLD_VIEW)
        return { page, left: [running], answer: () => late(running, { b1: B2, h1: B2, b2: B2, h2: H2 }) }
      },
      'checks under another old head': checksLeft((page) => page.session.selectOld('none')),
      'checks under another pull request': checksLeft((page) => void page.session.openPullRequest('github.com/example/repo/pull/8')),
    }
    for (const [name, scenario] of Object.entries(scenarios)) {
      const { page, left, answer: answerLate } = await scenario()
      expect(left.map((made) => made.signal?.aborted), name).toEqual(left.map(() => true))
      const before = page.session.getView()
      answerLate()
      await page.flush()
      expect(page.session.getView(), name).toBe(before)
    }
  })

  it('a request aborted and started again under the same key takes nothing from the first', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    const untilCompare = async () => {
      for (let step = 0; step < 4; step++) {
        await page.flush()
        for (const made of page.open().filter((open) => open.name !== 'compare')) answer(made, WORLD)
      }
    }
    await untilCompare()
    const [first] = page.open('compare')
    page.session.selectOld(H2)
    await untilCompare()
    page.navigation.back()
    await untilCompare()
    const second = page.open('compare').find((made) => made.what === first.what && made !== first)!
    expect(first.signal?.aborted).toBe(true)
    expect(second.signal?.aborted).toBe(false)

    first.observer?.walked?.(9)
    first.reject(gitHubError({ kind: 'network' }))
    await page.flush()
    expect(pairOf(page.session.getView()).result).toEqual({ state: 'loading', listings: 0, partial: null })

    second.observer?.walked?.(2)
    expect(pairOf(page.session.getView()).result).toEqual({ state: 'loading', listings: 2, partial: null })
  })

  it('shows what the observer reports at once, and tells listeners once per turn', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    let told = 0
    page.session.subscribe(() => {
      told += 1
    })
    for (let step = 0; step < 4; step++) {
      await page.flush()
      for (const made of page.open().filter((open) => open.name !== 'compare')) answer(made, WORLD)
    }
    const [running] = page.open('compare')
    await page.flush()
    told = 0

    running.observer?.walked?.(1)
    running.observer?.planned?.([planned('a.txt'), planned('b.txt')])
    running.observer?.row?.(1, identicalRow('b.txt'))
    const result = pairOf(page.session.getView()).result
    expect(result.state === 'loading' && result.partial?.rows.map((row) => row?.path ?? null)).toEqual([null, 'b.txt'])
    expect(told).toBe(0)
    await page.flush()
    expect(told).toBe(1)

    const same = page.session.getView()
    await page.flush()
    expect(page.session.getView()).toBe(same)
    expect(told).toBe(1)
  })
})

describe('failures and retry', () => {
  it('a failure stays in its own place and is not asked again until Retry, which asks it once: the fetch, a refused comparison, a view asked for, a row in full, a check; the page\'s own result stays the same object', async () => {
    const network = gitHubError({ kind: 'network' })
    const refusal = { kind: 'tree-unknown', at: 'h2', commit: H2, dir: 'src', why: 'failed' } as const
    interface Failing {
      readonly world: World
      fail(page: Rig): Promise<void>
      /// What the page shows where the failure is.
      place(view: View): unknown
      readonly failed: unknown
      readonly done: unknown
      asked(page: Rig): number
      /// Whether the page's own comparison is another request than the one that failed.
      readonly own: boolean
    }
    const cases: Record<string, Failing> = {
      'the fetch': {
        world: WORLD,
        fail: async (page) => {
          await page.flush()
          page.open('cached')[0].resolve(null)
          page.open('pull')[0].reject(gitHubError({ kind: 'sso' }))
          await page.flush()
          page.navigation.forward()
          page.session.loadLarge([oid('c')])
        },
        place: (view) => pullOf(view).history.fetch,
        failed: { state: 'failed', failure: { kind: 'sso' }, retryAt: null },
        done: { state: 'done' },
        asked: (page) => page.calls.filter((made) => made.name === 'pull').length,
        own: false,
      },
      'a refused comparison': {
        world: WORLD,
        fail: async (page) => (await upToCompare(page)).resolve({ kind: 'refused', refusal }),
        place: (view) => pairOf(view).result,
        failed: { state: 'refused', refusal },
        done: { state: 'ready' },
        asked: (page) => compared(page).filter((what) => what === WHOLE).length,
        own: false,
      },
      'a view asked for': {
        world: STACK,
        fail: async (page) => {
          await page.settle(STACK)
          page.session.loadView('old')
          await page.flush()
          page.open('compare').find((made) => made.what === OLD_VIEW)!.reject(network)
        },
        place: (view) => pairOf(view).views.old?.result,
        failed: { state: 'failed', failure: { kind: 'network' } },
        done: { state: 'ready' },
        asked: (page) => compared(page).filter((what) => what === OLD_VIEW).length,
        own: true,
      },
      'a row in full': {
        world: ROWS,
        fail: async (page) => {
          await page.settle(ROWS)
          page.session.loadRowInFull('interdiff', 'a.txt')
          await page.flush()
          fullReads(page)[0].reject(network)
        },
        place: (view) => pairOf(view).views.interdiff?.full,
        failed: { 'a.txt': { state: 'failed', failure: { kind: 'network' }, retryAt: null } },
        done: { 'a.txt': { state: 'ready' } },
        asked: (page) => fullReads(page).length,
        own: true,
      },
      'a check': {
        world: STACK,
        fail: async (page) => {
          await upToComparisons(page, STACK)
          answer(page.open('compare')[0], STACK)
          await upToComparisons(page, STACK)
          page.open('compare').find((made) => made.what === FIRST)!.reject(network)
        },
        place: (view) => checksOf(view),
        failed: [{ state: 'failed', failure: { kind: 'network' } }, { state: 'none' }, { state: 'ready' }, { state: 'none' }],
        done: [{ state: 'ready' }, { state: 'none' }, { state: 'ready' }, { state: 'none' }],
        asked: (page) => compared(page).filter((what) => what === FIRST).length,
        own: true,
      },
    }
    for (const [name, failing] of Object.entries(cases)) {
      const page = rig(name === 'the fetch' ? link() : PAIR)
      await failing.fail(page)
      await page.settle(failing.world)
      expect(failing.place(page.session.getView()), name).toMatchObject(failing.failed as object)
      expect([failing.asked(page), page.timers.pending, page.open()], name).toEqual([1, 0, []])
      const own = failing.own ? pairOf(page.session.getView()).result : null
      if (own) expect(own.state, name).toBe('ready')

      page.session.retry()
      await page.settle(failing.world)
      expect(failing.place(page.session.getView()), name).toMatchObject(failing.done as object)
      expect(failing.asked(page), name).toBe(2)
      if (own) expect(pairOf(page.session.getView()).result, name).toBe(own)
    }
  })

  it('a throw before the request and an abort nobody asked for each fail only that request, as internal, and start nothing again', async () => {
    let thrown = 0
    const throwing = rig(link(), {
      github: {
        pullRequest: () => {
          thrown += 1
          throw new RangeError('no such endpoint')
        },
      },
    })
    await throwing.settle(WORLD)
    expect(pullOf(throwing.session.getView()).history.fetch).toEqual({
      state: 'failed',
      failure: { kind: 'internal', message: 'no such endpoint' },
      retryAt: null,
    })
    expect(thrown).toBe(1)

    const aborted = rig(link())
    await aborted.flush()
    aborted.open('cached')[0].resolve(null)
    aborted.open('pull')[0].reject(gitHubError({ kind: 'aborted' }))
    await aborted.settle(WORLD)
    expect(pullOf(aborted.session.getView()).history.fetch).toMatchObject({ state: 'failed', failure: { kind: 'internal' } })
    expect(aborted.calls.filter((made) => made.name === 'pull')).toHaveLength(1)
  })

  it('a rate limit whose reset time is already past here is retried by the timer, never in the turn it failed: a clock ahead of GitHub\'s would send requests without end', async () => {
    const page = rig(link())
    const resetAt = page.timers.now() - 60_000
    await page.flush()
    page.open('cached')[0].resolve(null)
    for (let round = 1; round <= 3; round++) {
      await page.flush()
      page.open('pull')[0].reject(gitHubError({ kind: 'rate-limited', resetAt }))
      await page.flush()
      const retryAt = page.timers.now() + MIN_RETRY_WAIT_MS
      expect(page.calls.filter((made) => made.name === 'pull'), `round ${round}`).toHaveLength(round)
      expect(pullOf(page.session.getView()).history.fetch).toEqual({
        state: 'failed',
        failure: { kind: 'rate-limited', resetAt },
        retryAt,
      })
      expect(page.timers.pending).toBe(1)
      page.timers.advanceTo(retryAt - 1)
      expect(page.open('pull')).toHaveLength(0)
      page.timers.advanceTo(retryAt)
      expect(page.open('pull')).toHaveLength(1)
    }
  })
})

describe('a new token', () => {
  it('is stored trimmed, blank text ignored, and asks again for all the old one was refused or not shown: the failed fetch, a failed pair on Back, a head it could not see', async () => {
    const fetch = rig(link(), { token: 'stale' })
    await fetch.flush()
    fetch.open('cached')[0].resolve(null)
    fetch.open('pull')[0].reject(gitHubError({ kind: 'unauthorized' }))
    await fetch.flush()
    fetch.session.setToken('   ')
    expect(fetch.settings.token()).toBe('stale')
    expect(fetch.open('pull')).toHaveLength(0)
    fetch.session.setToken('  fresh\n')
    expect(fetch.settings.token()).toBe('fresh')
    expect(fetch.open('pull')).toHaveLength(1)
    expect(fetch.session.getView().hasToken).toBe(true)

    const pair = rig(PAIR, { token: 'stale' })
    await pair.flush()
    pair.open('cached')[0].resolve(WORLD.snapshot)
    await refuseAll(pair)
    expect(pairOf(pair.session.getView()).old).toMatchObject({ state: 'failed', failure: { kind: 'unauthorized' } })
    pair.session.selectOld(H2)
    await refuseAll(pair)
    pair.session.setToken('fresh')
    await pair.settle(WORLD)
    expect(shownFour(pair.session.getView())).toBe([B2, H2, B2, H3].join(','))
    pair.navigation.back()
    await pair.settle(WORLD)
    expect(shownFour(pair.session.getView())).toBe(WHOLE)

    // GitHub answers 404 for a repository the token cannot see; for a range the client gives that as a value.
    const blind = rig(PAIR, { token: 'blind' })
    const enabled = () => pullOf(blind.session.getView()).history.shown?.rows.map((row) => row.enabled)
    await blind.flush()
    blind.open('cached')[0].resolve(WORLD.snapshot)
    for (let round = 0; round < 5; round++) {
      await blind.flush()
      for (const made of blind.open()) {
        if (made.name === 'pull') made.reject(gitHubError({ kind: 'not-found' }))
        else made.resolve({ kind: 'not-found' })
      }
    }
    expect(pairOf(blind.session.getView())).toMatchObject({ old: { state: 'unavailable' }, new: { state: 'unavailable' } })
    expect(enabled()).toEqual([false, false, true])
    blind.session.setToken('fresh')
    await blind.settle(WORLD)
    expect(enabled()).toEqual([true, true, true])
    expect(shownFour(blind.session.getView())).toBe(WHOLE)
  })

  it('aborts what the old one sent and sends it again: the answer to the old token is not shown as the new one\'s', async () => {
    const page = rig(link(), { token: 'stale' })
    await page.flush()
    page.open('cached')[0].resolve(null)
    await page.flush()
    const [first] = page.open('pull')
    page.session.setToken('fresh')
    page.session.openPullRequest(pullRequestUrl(PR))
    await page.flush()
    expect(first.signal?.aborted).toBe(true)
    expect(page.calls.filter((made) => made.name === 'pull')).toHaveLength(2)

    first.reject(gitHubError({ kind: 'unauthorized' }))
    await page.flush()
    expect(pullOf(page.session.getView()).history.fetch).toEqual({ state: 'loading' })
    await page.settle(WORLD)
    expect(pullOf(page.session.getView()).history.fetch).toEqual({ state: 'done' })
    expect(page.calls.filter((made) => made.name === 'pull')).toHaveLength(2)
  })
})

describe('running a comparison', () => {
  it('asks for the renames between its two bases only when `compare` does, under the comparison\'s own signal', async () => {
    const page = rig(PAIR)
    const running = await upToCompare(page)
    expect(page.calls.filter((made) => made.name === 'upstream')).toEqual([])

    const hints = running.input!.renames.upstream()
    await page.flush()
    const [asked] = page.open('upstream')
    expect(asked.what).toBe(`${B1}...${B2}`)
    expect(asked.signal).toBe(running.signal)
    const moved = { complete: true, previous: new Map([['lib/1.txt', 'dir/1.txt']]) }
    asked.resolve(moved)
    expect(await hints).toBe(moved)
  })

  it('applies a change made while requests are being started, and starts nothing twice: a report before `compare` returns, selectOld inside trees(), loadLarge inside version()', async () => {
    const eager = rig(PAIR, { eagerListings: 4 })
    await upToCompare(eager)
    expect(pairOf(eager.session.getView()).result).toEqual({ state: 'loading', listings: 4, partial: null })
    expect(eager.calls.filter((made) => made.name === 'compare')).toHaveLength(1)

    let inTrees = true
    const trees: Rig = rig(PAIR, {
      github: {
        trees: (_repo, signal) => {
          trees.treeSignals.push(signal)
          if (inTrees) {
            inTrees = false
            trees.session.selectOld('none')
          }
          return { listTrees: () => Promise.reject(new Error('unused')) }
        },
      },
    })
    await trees.settle(WORLD)
    expect(trees.treeSignals[0]?.aborted).toBe(true)
    expect(shownFour(trees.session.getView())).toBe(NEW_VIEW)

    let inVersion = true
    const version: Rig = rig(PAIR, {
      github: {
        version: (_repo, tip, head) => {
          if (inVersion) {
            inVersion = false
            version.session.loadLarge([oid('c')])
          }
          return new Promise(() => version.calls.push({ name: 'version', what: `${tip}...${head}` } as Call))
        },
      },
    })
    await version.flush()
    version.open('cached')[0].resolve(null)
    version.open('pull')[0].resolve(WORLD.snapshot)
    await version.flush()
    expect(version.calls.filter((made) => made.name === 'version').map((made) => made.what)).toEqual([`${TIP}...${H2}`, `${TIP}...${H1}`])
  })
})

describe('local data', () => {
  it('signing out leaves no token, no recent list, no result and no request, and empties the cache', async () => {
    const page = rig(PAIR)
    const running = await upToCompare(page)
    page.session.signOut()
    await page.flush()
    expect(page.settings.token()).toBeNull()
    expect(page.settings.recent()).toEqual([])
    expect(page.forgets).toHaveLength(1)
    expect(running.signal?.aborted).toBe(true)
    expect(page.session.getView()).toEqual({
      hasToken: false,
      recent: [],
      pull: {
        kind: 'pull',
        pr: PR,
        url: pullRequestUrl(PR),
        history: { shown: null, fetch: { state: 'needs-token' } },
        comparison: null,
      },
    })
    expect(page.navigation.writes).toEqual([])
  })

  it('after signing out no cache read shows a history: one answered late, and the next made only once the cache was emptied', async () => {
    const late = rig(link(), { token: null })
    await late.flush()
    const [read] = late.open('cached')
    late.session.signOut()
    read.resolve(WORLD.snapshot)
    await late.flush()
    expect(pullOf(late.session.getView()).history.shown).toBeNull()

    const page = rig(link())
    await page.settle(WORLD)
    const reads = () => page.calls.filter((made) => made.name === 'cached').length
    expect(reads()).toBe(1)
    page.session.signOut()
    await page.flush()
    expect(reads()).toBe(1)
    page.forgets[0].done()
    await page.flush()
    expect(reads()).toBe(2)
    page.open('cached')[0].resolve(null)
    await page.flush()
    expect(pullOf(page.session.getView()).history.shown).toBeNull()
  })

  it('empties the cache again once every call open at sign-out has ended, and reads it only then: a call that holds its answer still writes it (versions, a tree listing, a blob batch)', async () => {
    const held: (() => void)[] = []
    const hold = <T>(value: T) => new Promise<T>((resolve) => held.push(() => resolve(value)))
    const github: Partial<GitHub> = {
      trees: () => ({ listTrees: () => hold([]) }),
      blobs: () => ({ getBlobs: () => hold(new Map()) }),
    }
    const listAndRead = async (page: Rig) => {
      const running = await upToCompare(page)
      void running.sources?.trees.listTrees([{ commit: H2, dir: '' }])
      void running.sources?.blobs.getBlobs([{ oid: oid('c'), maxBytes: 1 }])
      return held.splice(0)
    }
    /// Opens calls and gives the ways to end them, in the order they end.
    const opens: Record<string, (page: Rig) => Promise<(() => void)[]>> = {
      'two versions': async (page) => {
        await page.flush()
        page.open('cached')[0].resolve(null)
        page.open('pull')[0].resolve(WORLD.snapshot)
        await page.flush()
        const [first, second] = page.open('version')
        return [() => answer(first, WORLD), () => second.resolve({ ...found(B1), meta: meta() })]
      },
      'a tree listing, then a blob batch': listAndRead,
      'a blob batch, then a tree listing': async (page) => (await listAndRead(page)).reverse(),
    }
    for (const [name, open] of Object.entries(opens)) {
      const page = rig(PAIR, { github })
      const ends = await open(page)
      const reads = () => page.calls.filter((made) => made.name === 'cached').length
      page.session.signOut()
      await page.flush()
      expect(page.forgets, name).toHaveLength(1)
      page.forgets[0].done()
      for (const end of ends.slice(0, -1)) {
        end()
        await page.flush()
        expect([page.forgets.length, reads()], name).toEqual([1, 1])
      }
      ends.at(-1)!()
      await page.flush()
      expect([page.forgets.length, reads()], name).toEqual([2, 1])
      page.forgets[1].done()
      await page.flush()
      expect(reads(), name).toBe(2)
      expect(pullOf(page.session.getView()).history.shown, name).toBeNull()
    }
  })
})

describe('dispose', () => {
  it('aborts what runs, cancels the timer, stops listening, and nothing arriving later is shown or told', async () => {
    const page = rig(PAIR)
    await page.flush()
    page.open('cached')[0].resolve(WORLD.snapshot)
    page.open('pull')[0].reject(gitHubError({ kind: 'rate-limited', resetAt: page.timers.now() + 1_000 }))
    const running = await upToCompare(page)
    expect(page.timers.pending).toBe(1)
    let told = 0
    page.session.subscribe(() => {
      told += 1
    })
    await page.flush()
    told = 0
    const before = page.session.getView()

    page.session.dispose()
    expect(running.signal?.aborted).toBe(true)
    expect(page.timers.pending).toBe(0)
    running.observer?.walked?.(4)
    running.reject(gitHubError({ kind: 'rate-limited', resetAt: page.timers.now() + 10 }))
    page.navigation.back()
    page.session.selectNew(H1)
    page.session.retry()
    page.timers.advanceTo(page.timers.now() + 10_000)
    await page.flush()
    expect(page.session.getView()).toBe(before)
    expect(told).toBe(0)
    expect(page.timers.pending).toBe(0)
    expect(page.open('pull')).toEqual([])
    expect(page.navigation.writes).toEqual([])
  })
})

describe('what a file of the list asks for', () => {
  it('a row in full is read once, with its comparison\'s input, writes no URL, and nothing is done for a comparison not ready, a row it lacks or a view not drawn', async () => {
    const page = rig(PAIR)
    const own = await upToComparison(page, ROWS, WHOLE)
    const ignored = () => {
      page.session.loadRowInFull('interdiff', 'gone.txt')
      page.session.loadRowInFull('new', 'a.txt')
    }
    page.session.loadRowInFull('interdiff', 'a.txt')
    ignored()
    answer(own, ROWS)
    await page.settle(ROWS)
    const [before, calls] = [page.session.getView(), page.calls.length]
    let told = 0
    page.session.subscribe(() => void (told += 1))
    ignored()
    await page.settle(ROWS)
    expect([page.session.getView() === before, page.calls.length, told, fullOf(page)]).toEqual([true, calls, 0, {}])

    page.session.loadRowInFull('interdiff', 'a.txt')
    page.session.loadRowInFull('interdiff', 'a.txt')
    await page.flush()
    expect(fullOf(page)).toEqual({ 'a.txt': { state: 'loading' } })
    await page.settle(ROWS)
    expect(fullReads(page).map((made) => made.what)).toEqual([`${WHOLE} a.txt`])
    expect(fullReads(page)[0].input).toMatchObject({ old: own.input!.old, new: own.input!.new, limits: own.input!.limits })
    expect(fullOf(page)).toEqual({ 'a.txt': { state: 'ready', row: identicalRow('a.txt') } })
    expect(page.navigation.writes).toEqual([])
  })

  it('"load anyway" compares again: the row read before is not shown, and is read again under the new comparison once that has ended', async () => {
    const page = rig(PAIR)
    await page.settle(ROWS)
    page.session.loadRowInFull('interdiff', 'a.txt')
    await page.flush()
    const first = fullReads(page)[0]
    page.session.loadLarge([oid('e')])
    await page.flush()
    expect(first.signal?.aborted).toBe(true)
    expect(fullOf(page)).toEqual({ 'a.txt': { state: 'loading' } })
    const again = page.open('compare').find((made) => made.what === WHOLE && made.input?.limits.exempt.has(oid('e')))!
    expect(page.open('full').filter((made) => !made.signal?.aborted)).toEqual([])

    answer(first, ROWS)
    await page.flush()
    expect(fullOf(page)).toEqual({ 'a.txt': { state: 'loading' } })
    answer(again, ROWS)
    await page.flush()
    const second = page.open('full').find((made) => !made.signal?.aborted)!
    expect(second.input?.limits.exempt).toEqual(new Set([oid('e')]))
    answer(second, ROWS)
    await page.flush()
    expect(fullOf(page)).toEqual({ 'a.txt': { state: 'ready', row: identicalRow('a.txt') } })
  })

  it('a view or a row in full asked for ends with the sides: another new head, old head, commit or pull request stops it, and Back does not ask again', async () => {
    const world: World = { ...EARLIER_PUSH, rows: [identicalRow('a.txt')] }
    const asks = [
      { what: NEW_VIEW, ask: (page: Rig) => page.session.loadView('new'), shown: (page: Rig) => viewsOf(page).new },
      { what: `${WHOLE} a.txt`, ask: (page: Rig) => page.session.loadRowInFull('interdiff', 'a.txt'), shown: (page: Rig) => fullOf(page)?.['a.txt'] ?? null },
    ]
    const leaves = [
      (page: Rig) => page.session.selectNew(H1),
      (page: Rig) => page.session.selectOld(H3),
      (page: Rig) => page.session.selectCommit(0),
      (page: Rig) => void page.session.openPullRequest(OTHER_PR),
    ]
    for (const { what, ask, shown } of asks) {
      const asked = (page: Rig) => page.calls.filter((made) => made.what === what)
      for (const [index, leave] of leaves.entries()) {
        for (const answered of [false, true]) {
          const name = `${what}, leave ${index}, answered ${answered}`
          const page = rig(PAIR)
          await page.settle(world)
          ask(page)
          await page.flush()
          const [running] = asked(page)
          if (answered) await page.settle(world)
          leave(page)
          await page.settle(world)
          expect(running.signal?.aborted, name).toBe(!answered)
          expect(page.navigation.back(), name).toBe(true)
          await page.settle(world)
          expect(shown(page), name).toBeNull()
          expect(asked(page), name).toHaveLength(1)
        }
      }
    }
  })
})

describe('commit checks', () => {
  const live = (page: Rig, name?: Call['name']) => page.open(name).filter((made) => !made.signal?.aborted)

  it(`runs ${MAX_EXTRA_REQUESTS} requests at most at a time, makes none twice, and keeps every result while its list is shown`, async () => {
    const count = MAX_FINISHED_COMPARISONS + 4
    const world = rewritten(count)
    const page = rig(PAIR)
    await upToComparisons(page, world)
    answer(page.open('compare')[0], world)
    for (let round = 0; round < 200; round++) {
      await page.flush()
      const open = live(page)
      expect(open.length, `round ${round}`).toBeLessThanOrEqual(MAX_EXTRA_REQUESTS)
      if (open.length === 0) break
      answer(open[round % open.length], world)
    }
    expect(checksOf(page.session.getView()).map((check) => check.state)).toEqual(Array.from({ length: count }, () => 'ready'))
    expect(compared(page)).toHaveLength(count + 1)
    expect(new Set(page.calls.map((made) => `${made.name} ${made.what}`)).size).toBe(page.calls.length)

    for (let index = 0; index < count; index++) {
      page.session.selectCommit(index)
      await page.flush()
      expect(pairOf(page.session.getView()).result.state, `line ${index}`).toBe('ready')
    }
    page.session.selectCommit(null)
    await page.flush()
    expect(shownFour(page.session.getView())).toBe(WHOLE)
    expect(compared(page)).toHaveLength(count + 1)
  })

  it('a rate limit starts no further check, and the timer resumes the list: GitHub would refuse every one of them', async () => {
    const world = rewritten(8)
    const page = rig(PAIR)
    await upToComparisons(page, world)
    answer(page.open('compare')[0], world)
    await page.flush()
    const asked = page.calls.length
    const resetAt = page.timers.now() + 60_000
    const [refused, ...others] = live(page)
    expect(others).toHaveLength(MAX_EXTRA_REQUESTS - 1)
    refused.reject(gitHubError({ kind: 'rate-limited', resetAt }))
    await page.flush()
    for (const made of others) answer(made, world)
    await page.flush()
    expect(page.calls).toHaveLength(asked)
    expect(page.timers.pending).toBe(1)
    expect(new Set(checksOf(page.session.getView()).map((check) => check.state))).toEqual(new Set(['failed', 'loading']))

    page.timers.advanceTo(resetAt + 1000)
    await page.settle(world)
    expect(new Set(checksOf(page.session.getView()).map((check) => check.state))).toEqual(new Set(['ready']))
    expect(new Set(page.calls.slice(asked).map((made) => `${made.name} ${made.what}`)).size).toBe(page.calls.length - asked)
  })

  it(`a list of more than ${MAX_UNASKED_CHECKS} lines is checked only after checkCommits, and then every line`, async () => {
    const world = rewritten(MAX_UNASKED_CHECKS + 1)
    const page = rig(PAIR)
    page.session.checkCommits()
    await page.settle(world)
    expect(compared(page)).toEqual([WHOLE])
    expect(new Set(checksOf(page.session.getView()).map((check) => check.state))).toEqual(new Set(['not-asked']))

    page.session.checkCommits()
    await page.flush()
    expect(live(page).length).toBe(MAX_EXTRA_REQUESTS)
    expect(new Set(checksOf(page.session.getView()).map((check) => check.state))).toEqual(new Set(['loading']))
    await page.settle(world)
    expect(new Set(checksOf(page.session.getView()).map((check) => check.state))).toEqual(new Set(['ready']))
    expect(compared(page)).toHaveLength(MAX_UNASKED_CHECKS + 2)

    // The list was asked for, not the page: the same list is still asked for after Back.
    page.session.selectOld('none')
    await page.settle(world)
    page.navigation.back()
    await page.settle(world)
    expect(new Set(checksOf(page.session.getView()).map((check) => check.state))).toEqual(new Set(['ready']))
  })
})

// ---------------------------------------------------------------------------
// A random walk of everything that can happen to a session

function random(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Every push rewrote the two commits of the first; the third added one between them.
const REWRITTEN: World = {
  ...WORLD,
  rows: [identicalRow('a.txt')],
  commits: {
    [H1]: [commit('4', 'a'), commit('1', '4')],
    [H2]: [rebased(commit('4', 'a'), '6', 'b'), rebased(commit('1', '4'), '2', '6')],
    [H3]: [rebased(commit('4', 'a'), '8', 'b'), commit('9', '8'), rebased(commit('1', '4'), '3', '9')],
  },
}
const WORLDS: Readonly<Record<string, World>> = {
  [pullRequestUrl(PR)]: REWRITTEN,
  [OTHER_PR]: { ...REWRITTEN, snapshot: snapshot([H2, null, H1], { pr: { repo: REPO, number: 8 }, title: 'Another' }) },
}

/// One thing the reviewer does: each may push at most one history entry.
function act(page: Rig, pick: () => number): void {
  const heads = [H1, H2, H3, sha('7')] as const
  const actions: (() => void)[] = [
    () => page.session.selectNew(heads[Math.floor(pick() * heads.length)]),
    () => page.session.selectOld(pick() < 0.3 ? 'none' : heads[Math.floor(pick() * heads.length)]),
    () => page.session.openPullRequest(pick() < 0.5 ? pullRequestUrl(PR) : OTHER_PR),
    () => page.session.openPullRequest('not a pull request'),
    () => page.session.retry(),
    () => page.session.setToken('secret-token-2'),
    () => page.session.loadLarge([oid(pick() < 0.5 ? 'c' : 'd')]),
    () => (pick() < 0.2 ? page.session.signOut() : page.session.retry()),
    () => page.session.selectCommit(pick() < 0.25 ? null : Math.floor(pick() * 4)),
    () => page.session.selectCommit(Math.floor(pick() * 3)),
    () => {
      const view = (['interdiff', 'new', 'old'] as const)[Math.floor(pick() * 3)]
      return pick() < 0.5 ? page.session.selectView(view) : page.session.loadView(view)
    },
    () => {
      // A press on a row of a view drawn ready, as the page makes it, else on any.
      const { pull } = page.session.getView()
      const views = pull.kind === 'pull' && pull.comparison?.kind === 'named' ? Object.entries(pull.comparison.views) : []
      const ready = views.flatMap(([name, other]) => (other?.result.state === 'ready' ? [name as ViewName] : []))
      const choices = ready.length > 0 ? ready : (['interdiff', 'new', 'old'] as const)
      page.session.loadRowInFull(choices[Math.floor(pick() * choices.length)], 'a.txt')
    },
    () => page.session.checkCommits(),
  ]
  actions[Math.floor(pick() * actions.length)]()
}

/// One thing the world does: none may push.
function happen(page: Rig, pick: () => number): void {
  const open = page.open()
  const chance = pick()
  if (chance < 0.1) return void page.navigation.back()
  if (chance < 0.2) return void page.navigation.forward()
  if (chance < 0.25) return page.timers.advanceTo(page.timers.now() + 30_000)
  if (chance < 0.3) return page.forgets.forEach((forget) => forget.done())
  const made = open[Math.floor(pick() * open.length)]
  if (!made) return
  const kind = pick()
  if (made.name === 'compare' && kind < 0.5) {
    made.observer?.walked?.(Math.floor(pick() * 9))
    made.observer?.planned?.([planned('a.txt')])
    if (kind < 0.25) made.observer?.row?.(0, identicalRow('a.txt'))
    return
  }
  if (made.name === 'cached') return made.resolve(pick() < 0.5 ? null : WORLDS[made.what].snapshot)
  // A row in full says which request it answers.
  if (made.name === 'full' && kind < 0.6 && !made.signal?.aborted) return made.resolve({ ...identicalRow('a.txt'), path: made.what })
  if (kind < 0.6) return answer(made, WORLDS[made.what] ?? REWRITTEN)
  if (kind < 0.8) return made.reject(gitHubError({ kind: 'rate-limited', resetAt: page.timers.now() + 20_000 }))
  made.reject(gitHubError({ kind: 'network' }))
}

/// What a correct session never shows. Returns one line per violation.
function violations(page: Rig): string[] {
  const view = page.session.getView()
  const found: string[] = []
  const running = (name: Call['name'], what: (made: Call) => boolean) =>
    page.open(name).filter((made) => !made.signal?.aborted && what(made))
  const url = new URLSearchParams(page.navigation.search())
  if ((view.pull.kind === 'none') !== ((url.get('pull') ?? '') === '')) found.push('the page and the URL disagree on `pull`')
  if (page.session.getView() !== view) found.push('getView gave two objects with no change between')
  if (page.open('pull').filter((made) => !made.signal?.aborted).length > 1) found.push('two fetches run')
  const comparing = page.open('compare').filter((made) => !made.signal?.aborted)
  if (new Set(comparing.map((made) => made.what)).size < comparing.length) found.push('one comparison runs twice')
  const shownFour = view.pull.kind === 'pull' && view.pull.comparison?.kind === 'named' ? view.pull.comparison.four : null
  const own = shownFour && [shownFour.b1, shownFour.h1, shownFour.b2, shownFour.h2].join(',')
  if (comparing.filter((made) => made.what !== own).length > MAX_EXTRA_REQUESTS) found.push('too many checks run')
  if (view.pull.kind !== 'pull') return found

  const { history, comparison: shown, url: pull } = view.pull
  if (url.get('pull') !== pull) found.push('the pull request shown is not the URL\'s')
  if (history.fetch.state === 'loading' && running('pull', (made) => made.what === pull).length !== 1) {
    found.push('the history says loading and no fetch runs')
  }
  if (history.shown && pullRequestUrl(history.shown.snapshot.pr) !== pull) found.push('a history of another pull request')
  if (shown?.kind !== 'named') return found

  const named = (param: string) => (/^[0-9a-f]{40}$/.test(url.get(param) ?? '') ? url.get(param) : null)
  if (named('commit') && shown.selection.new.sha !== named('commit')) found.push('the new head is not the URL\'s')
  if (named('base') && (shown.selection.old === 'none' || shown.selection.old.sha !== named('base'))) {
    found.push('the old head is not the URL\'s')
  }
  if (url.get('base') === 'none' && shown.selection.old !== 'none') found.push('base=none shows an old head')
  for (const [side, head] of [['new', shown.selection.new], ['old', shown.selection.old]] as const) {
    if (head === 'none' || shown[side].state !== 'resolving') continue
    const asked = (made: Call) => made.what.endsWith(`...${head.sha}`)
    if (running('range', asked).length + running('version', asked).length === 0) {
      found.push(`the ${side} version says resolving and no request for it runs`)
    }
  }
  const { result, four, focus } = shown
  const [only, onlyOld] = [url.get('only') ?? '', url.get('onlyold') ?? '']
  if ((focus === null) !== (only === '' && onlyOld === '')) found.push('the page and the URL disagree on the focus')

  // The sides the URL names: the whole versions, or the commits of its focus.
  const usable = focus?.state !== 'unusable'
  const names =
    focus === null ? { old: shown.selection.old !== 'none', new: true } : { old: usable && onlyOld !== '', new: usable && only !== '' }
  const available = [names.old && names.new ? 'interdiff' : [], names.new ? 'new' : [], names.old ? 'old' : []].flat()
  const asked = url.get('view') === 'new' || url.get('view') === 'old' ? url.get('view')! : 'interdiff'
  const showing = available.includes(asked) ? asked : (available[0] ?? asked)
  if (shown.view.shown !== showing) found.push(`the view shown is ${shown.view.shown}, not ${showing}`)
  if (shown.view.available.join() !== available.join()) found.push(`the views offered are ${shown.view.available.join()}, not ${available.join()}`)
  // A ready focus has the URL's commits: each one the view reads, and none the URL does not name.
  if (focus?.state === 'ready') {
    for (const [one, param, read] of [[focus.new, only, showing !== 'old'], [focus.old, onlyOld, showing !== 'new']] as const) {
      if (one ? one.sha !== param : param !== '' && read) found.push(`the focused commit is not the URL's ${param}`)
    }
  }

  // The commit whose diff the files are: the head of the side the view shows.
  const side = showing === 'old' ? 'old' : 'new'
  const head = shown.selection[side]
  const subject = focus === null ? (head === 'none' ? null : head.sha) : side === 'old' ? onlyOld : only
  if (four && four.h2 !== subject) found.push('the four commits are not of the side the view shows')
  if (four && showing !== 'interdiff' && (four.b1 !== four.b2 || four.h1 !== four.b2)) found.push('a side\'s own diff is not against its base')
  if (focus?.state === 'ready' && four && four.b2 !== focus[side]?.parents[0]) found.push('a focused commit is not compared on its parent')
  if (!usable && (four !== null || result.state !== 'blocked')) found.push('something is compared under an unusable focus')
  if (focus?.state === 'pending') {
    if (four !== null) found.push('four commits are shown before the commits the view reads are found')
    if (result.state !== 'blocked' && result.state !== 'pending') found.push(`a result is ${result.state} under a focus that is not ready`)
  }
  const fourText = four && [four.b1, four.h1, four.b2, four.h2].join(',')
  if (result.state === 'loading' && running('compare', (made) => made.what === fourText).length !== 1) {
    found.push('the result says loading and no comparison of these four commits runs')
  }
  if (result.state === 'ready') {
    const { b1, h1, b2, h2 } = result.comparison.commits
    if ([b1, h1, b2, h2].join(',') !== fourText) found.push('a result of other commits than the four shown')
    if (h2 !== subject) found.push('a result of another commit than the one the view shows')
  }
  // Every view drawn follows the rules of the one shown, and only an available one is drawn.
  const { views } = shown
  if (views[showing as ViewName]?.four !== four || views[showing as ViewName]?.result !== result) {
    found.push('the view shown is not `four` and `result`')
  }
  for (const name of ['interdiff', 'new', 'old'] as const) {
    const other = views[name]
    if (other === null || name === showing) continue
    if (!available.includes(name)) found.push(`the ${name} view is drawn and not available`)
    const otherSubject = focus === null ? (shown.selection[name === 'old' ? 'old' : 'new'] as { sha?: string }).sha : name === 'old' ? onlyOld : only
    const text = other.four && [other.four.b1, other.four.h1, other.four.b2, other.four.h2].join(',')
    if (other.four && other.four.h2 !== otherSubject) found.push(`the ${name} view is not of its own side`)
    if (other.four && name !== 'interdiff' && (other.four.b1 !== other.four.b2 || other.four.h1 !== other.four.b2)) {
      found.push(`the ${name} view is not against its base`)
    }
    if (other.result.state === 'loading' && running('compare', (made) => made.what === text).length !== 1) {
      found.push(`the ${name} view says loading and no comparison of its four commits runs`)
    }
    if (other.result.state === 'ready') {
      const { b1, h1, b2, h2 } = other.result.comparison.commits
      if ([b1, h1, b2, h2].join(',') !== text) found.push(`the ${name} view is a result of other commits`)
    }
  }
  for (const [name, other] of Object.entries(views)) {
    const text = other?.four && [other.four.b1, other.four.h1, other.four.b2, other.four.h2].join(',')
    for (const [key, full] of Object.entries(other?.full ?? {})) {
      if (full.state !== 'ready' || full.row === null) continue
      if (full.row.path !== `${text} ${key}`) found.push(`a row in full of the ${name} view answers another request`)
      if (other?.result.state !== 'ready') found.push(`a row in full of the ${name} view is shown while its comparison is ${other?.result.state}`)
    }
  }
  if (shown.commits.state === 'ready') {
    const { pairs, checks } = shown.commits
    if (checks.length !== pairs.length) found.push('the checks are not one per line')
    pairs.forEach((line, index) => {
      const differ = line.kind === 'paired' && line.old.sha !== line.new.sha
      if ((checks[index].state === 'none') === differ) found.push(`line ${index} is checked wrongly: ${checks[index].state}`)
    })
  }
  return found
}

describe('whatever happens, in any order', () => {
  it('the page shows only what its URL names, loading means a request runs, only a choice adds an entry, and one pass of reconcile leaves nothing to do', async () => {
    const reached = new Set<string>()
    for (let seed = 1; seed <= 400; seed++) {
      const pick = random(seed)
      // With H3 as the old head the list has a dropped line: the commit H3 added.
      const page = rig(pick() < 0.5 ? link() : link({ commit: H2, base: [H1, H3, 'none'][Math.floor(pick() * 3)] }))
      let told = 0
      page.session.subscribe(() => {
        told += 1
      })
      await page.flush()
      for (let step = 0; step < 80; step++) {
        const pushes = page.navigation.writes.filter((write) => write.how === 'push').length
        const before = page.session.getView()
        const acting = pick() < 0.3
        told = 0
        if (acting) act(page, pick)
        else happen(page, pick)
        await page.flush()
        const added = page.navigation.writes.filter((write) => write.how === 'push').length - pushes
        const problems = violations(page)
        if (added > (acting ? 1 : 0)) problems.push(`${added} entries were added`)
        if (told > 0 !== (page.session.getView() !== before)) problems.push(`listeners were told ${told} times`)
        expect(problems, `seed ${seed}, step ${step}`).toEqual([])
        const shown = page.session.getView().pull
        if (shown.kind === 'pull' && shown.comparison?.kind === 'named') {
          const { focus, result, commits, view } = shown.comparison
          if (focus) reached.add(`focus ${focus.state}, result ${result.state}`)
          reached.add(`${focus ? 'focus' : 'whole'} ${view.shown}, result ${result.state}`)
          if (focus?.state === 'ready' && focus.new === null) reached.add('a dropped commit')
          if (commits.state === 'ready') for (const check of commits.checks) reached.add(`check ${check.state}`)
          for (const [name, other] of Object.entries(shown.comparison.views)) {
            if (other && name !== view.shown) reached.add(`asked ${other.result.state}`)
            for (const full of Object.values(other?.full ?? {})) reached.add(`full ${full.state}`)
          }
        }

        // The requests already follow the URL: looking again changes nothing.
        const rest = { calls: page.calls.length, writes: page.navigation.writes.length, view: page.session.getView() }
        const running = page.open().filter((made) => !made.signal?.aborted)
        page.navigation.pop()
        await page.flush()
        expect(
          {
            calls: page.calls.length,
            writes: page.navigation.writes.length,
            aborted: running.filter((made) => made.signal?.aborted).length,
            sameView: page.session.getView() === rest.view,
          },
          `seed ${seed}, step ${step}: a second look`,
        ).toEqual({ calls: rest.calls, writes: rest.writes, aborted: 0, sameView: true })
      }
      page.session.dispose()
    }
    // The walk is worth nothing for the focus, the views and the checks unless it gets to them.
    const views = ['whole', 'focus'].flatMap((mode) => ['interdiff', 'new', 'old'].map((view) => `${mode} ${view}, result ready`))
    const states = ['check failed', 'check loading', 'check ready', 'focus ready, result loading', 'focus ready, result ready']
    states.push('asked loading', 'asked ready', 'asked failed', 'full loading', 'full ready', 'full failed')
    expect([...states, ...views, 'a dropped commit'].filter((state) => !reached.has(state))).toEqual([])
  })
})
