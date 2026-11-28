import { describe, expect, it } from 'vitest'
import type { CommitInfo, CompareInput, CompareObserver, CompareOutcome, Row, Sources, TreeLookup } from '../core/types.ts'
import type { GitHub, GitHubFailure, PullRequestSnapshot, RangeAnswer, RepoRef } from '../github/types.ts'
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
  /// `trees` calls: the repository and the prefetch each was given.
  readonly treeCalls: { repo: RepoRef; signal: AbortSignal | undefined; ahead: readonly TreeLookup[] | undefined }[]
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
  const treeCalls: Rig['treeCalls'] = []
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
    trees: (repo, signal, ahead) => {
      treeCalls.push({ repo, signal, ahead })
      return { listTrees: () => Promise.reject(new Error('the fake compare lists no tree')) }
    },
    blobs: () => ({ getBlobs: () => Promise.reject(new Error('the fake compare reads no blob')) }),
    forget: () => new Promise<void>((done) => forgets.push({ done })),
    ...options.github,
  }
  const compare = (input: CompareInput, sources: Sources, observer?: CompareObserver): Promise<CompareOutcome> => {
    const four = [input.old.base, input.old.head, input.new.base, input.new.head].join(',')
    if (options.eagerListings !== undefined) observer?.walked?.(options.eagerListings)
    return call('compare', four, treeCalls.at(-1)?.signal, { input, sources, observer })
  }
  const rowInFull = (input: CompareInput, sources: Sources, key: string): Promise<Row | null> => {
    const four = [input.old.base, input.old.head, input.new.base, input.new.head].join(',')
    return call('full', `${four} ${key}`, treeCalls.at(-1)?.signal, { input, sources })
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
  return { session, navigation, settings, timers, calls, treeCalls, forgets, open, flush, settle }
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

describe('loading a URL', () => {
  it('shows the pair the URL names, at the bases GitHub gave: another pair or another base falsifies it', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    await page.settle(WORLD)
    const pair = pairOf(page.session.getView())
    expect(pair.key).toBe(`${H2}:${H1}`)
    expect(pair.four).toEqual({ b1: B1, h1: H1, b2: B2, h2: H2 })
    expect(shownFour(page.session.getView())).toBe([B1, H1, B2, H2].join(','))
    expect(page.navigation.writes).toEqual([])
  })

  it('without `pull` shows the start page and requests nothing', async () => {
    const page = rig('')
    await page.flush()
    expect(page.session.getView().pull).toEqual({ kind: 'none' })
    expect(page.calls).toEqual([])
  })

  it('with a `pull` that is no pull request URL requests nothing and is not loading', async () => {
    const page = rig('?pull=https://example.test/x%22y&commit=' + H2)
    await page.flush()
    expect(page.session.getView().pull).toEqual({ kind: 'invalid', text: 'https://example.test/x"y' })
    expect(page.calls).toEqual([])
    expect(page.navigation.writes).toEqual([])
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
  it('fills in a default with one replaceState, and only once the fetch has answered', async () => {
    const page = rig(link())
    await page.flush()
    page.open('cached')[0].resolve(snapshot([H1, H2]))
    await page.flush()
    expect(pairOf(page.session.getView()).key).toBe(`${H2}:${H1}`)
    expect(page.navigation.writes).toEqual([])

    await page.settle(WORLD)
    expect(page.navigation.writes).toEqual([{ how: 'replace', search: link({ commit: H3, base: H2 }) }])
    expect(page.navigation.entries).toHaveLength(1)
  })

  it('writes each choice with exactly one pushState', async () => {
    const page = rig(link({ commit: H3, base: H2 }))
    await page.settle(WORLD)

    page.session.selectRow(1)
    page.session.selectOld('none')
    page.session.selectOld(H1)
    expect(page.session.openPullRequest('github.com/example/repo/pull/8/files')).toBe(true)
    await page.flush()
    expect(page.navigation.writes).toEqual([
      { how: 'push', search: link({ commit: H2, base: H1 }) },
      { how: 'push', search: link({ commit: H2, base: 'none' }) },
      { how: 'push', search: link({ commit: H2, base: H1 }) },
      { how: 'push', search: `?pull=${OTHER_PR}` },
    ])
  })

  it('does not write a choice that is already the URL', async () => {
    const page = rig(link({ commit: H3, base: H2 }))
    await page.settle(WORLD)
    page.session.selectRow(2)
    page.session.selectOld(H2)
    expect(page.navigation.writes).toEqual([])
  })

  it('opening another pull request drops the old pair in the same write', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    await page.settle(WORLD)
    expect(page.session.openPullRequest(` ${OTHER_PR} `)).toBe(true)
    expect(page.navigation.writes).toEqual([{ how: 'push', search: `?pull=${OTHER_PR}` }])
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
    // A third push: the default pair is not the link's.
    const world: World = { ...STACK, snapshot: snapshot([H1, H2, H3]), ranges: { ...STACK.ranges, [`${TIP}...${H3}`]: found(B2, 2) } }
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

  it('refuses text that is no pull request URL and changes nothing', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    await page.settle(WORLD)
    const before = page.session.getView()
    const calls = page.calls.length
    expect(page.session.openPullRequest('https://github.com/example/re"po/pull/7')).toBe(false)
    expect(page.session.getView()).toBe(before)
    expect(page.calls).toHaveLength(calls)
    expect(page.navigation.writes).toEqual([])
  })

  it('a second open while the fetch runs starts no second fetch', async () => {
    const page = rig('')
    page.session.openPullRequest(pullRequestUrl(PR))
    page.session.openPullRequest(pullRequestUrl(PR))
    await page.flush()
    expect(page.calls.filter((made) => made.name === 'pull')).toHaveLength(1)
    expect(page.navigation.writes).toEqual([{ how: 'push', search: link() }])
  })

  it('never rewrites a URL with a SHA that is not 40 hex digits, and compares nothing', async () => {
    const page = rig(link({ commit: 'abc123' }))
    await page.settle(WORLD)
    expect(pullOf(page.session.getView()).comparison).toEqual({ kind: 'unnamed', param: 'commit', text: 'abc123' })
    expect(page.navigation.writes).toEqual([])
    expect(page.calls.map((made) => made.name).sort()).toEqual(['cached', 'pull'])
  })

  it('rewrites an upper-case SHA and an escaped pull to the canonical form, by replaceState', async () => {
    const page = rig(`?pull=${encodeURIComponent(pullRequestUrl(PR) + '/files')}&commit=${'B'.repeat(40)}&base=${H1}`)
    await page.settle({ ...WORLD, snapshot: snapshot([H1, B2]), ranges: {} })
    expect(page.navigation.writes).toEqual([{ how: 'replace', search: link({ commit: B2, base: H1 }) }])
  })

  it('never puts the token in the address bar', async () => {
    const page = rig(link())
    await page.settle(WORLD)
    page.session.setToken('another-secret')
    page.session.selectRow(1)
    page.session.selectOld('none')
    await page.settle(WORLD)
    for (const entry of [...page.navigation.entries, ...page.navigation.writes.map((write) => write.search)]) {
      expect(entry).not.toContain('secret')
    }
    expect(JSON.stringify(page.session.getView())).not.toContain('secret')
  })
})

describe('Back and Forward', () => {
  it('Back to a URL without `pull` shows the start page, with nothing of the pull request left', async () => {
    const page = rig('')
    page.session.openPullRequest(pullRequestUrl(PR))
    await page.settle(WORLD)
    expect(page.session.getView().pull.kind).toBe('pull')
    page.navigation.back()
    await page.flush()
    expect(page.session.getView().pull).toEqual({ kind: 'none' })
    expect(page.open()).toEqual([])
  })

  it('Back from a filled-in default leaves the app: the default added no entry', async () => {
    const page = rig(link())
    await page.settle(WORLD)
    expect(page.navigation.back()).toBe(false)
  })

  it('Back after a choice shows the previous pair, Forward the choice, and neither writes', async () => {
    const page = rig(link())
    await page.settle(WORLD)
    page.session.selectRow(1)
    await page.settle(WORLD)
    const chosen = shownFour(page.session.getView())
    const writes = page.navigation.writes.length

    expect(page.navigation.back()).toBe(true)
    await page.settle(WORLD)
    expect(pairOf(page.session.getView()).key).toBe(`${H3}:${H2}`)
    expect(shownFour(page.session.getView())).toBe([B2, H2, B2, H3].join(','))

    expect(page.navigation.forward()).toBe(true)
    await page.settle(WORLD)
    expect(shownFour(page.session.getView())).toBe(chosen)
    expect(page.navigation.back()).toBe(true)
    expect(page.navigation.back()).toBe(false)
    expect(page.navigation.writes).toHaveLength(writes)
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
  it('answers for pair A that arrive under pair B leave the view the same object', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    await page.flush()
    page.open('cached')[0].resolve(null)
    page.open('pull')[0].resolve(WORLD.snapshot)
    await page.flush()
    const ofA = page.open('version')
    expect(ofA.map((made) => made.what).sort()).toEqual([`${TIP}...${H1}`, `${TIP}...${H2}`])

    page.session.selectRow(2)
    await page.flush()
    const before = page.session.getView()
    expect(pairOf(before).key).toBe(`${H3}:${H2}`)

    // H1 is no longer needed: its request was aborted. A client that
    // answers all the same must not reach the page.
    const forH1 = ofA.find((made) => made.what.endsWith(H1))!
    expect(forH1.signal?.aborted).toBe(true)
    forH1.resolve({ ...found(B1), meta: meta() })
    await page.flush()
    expect(page.session.getView()).toBe(before)
  })

  it('aborts a running comparison, ignores what its observer says later, and leaves nothing loading', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    await page.settle({ ...WORLD, rows: [] })
    page.session.selectRow(2)
    for (let step = 0; step < 4; step++) {
      await page.flush()
      for (const made of page.open().filter((open) => open.name !== 'compare')) answer(made, WORLD)
    }
    const [running] = page.open('compare')
    expect(pairOf(page.session.getView()).result).toEqual({ state: 'loading', listings: 0, partial: null })

    page.session.selectOld(H1)
    await page.flush()
    expect(running.signal?.aborted).toBe(true)
    const before = page.session.getView()
    running.observer?.walked?.(3)
    running.observer?.planned?.([planned('a.txt')])
    running.observer?.row?.(0, identicalRow('a.txt'))
    running.resolve({ kind: 'compared', comparison: comparison({ b1: B2, h1: H2, b2: B2, h2: H3 }, []) })
    await page.flush()
    expect(page.session.getView()).toBe(before)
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
    page.session.selectRow(2)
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

describe('failures and retry', () => {
  it('a failed fetch is shown in the history slot and not repeated until Retry', async () => {
    const page = rig(link())
    await page.flush()
    page.open('cached')[0].resolve(null)
    page.open('pull')[0].reject(gitHubError({ kind: 'sso' }))
    await page.flush()
    expect(pullOf(page.session.getView()).history.fetch).toEqual({
      state: 'failed',
      failure: { kind: 'sso' },
      retryAt: null,
    })
    page.navigation.forward()
    page.session.loadLarge([oid('c')])
    await page.flush()
    expect(page.calls.filter((made) => made.name === 'pull')).toHaveLength(1)
    expect(page.timers.pending).toBe(0)

    page.session.retry()
    await page.settle(WORLD)
    expect(pullOf(page.session.getView()).history.fetch).toEqual({ state: 'done' })
  })

  it('a rate limit with a reset time is retried by the timer one second after it, and not before', async () => {
    const page = rig(link())
    const resetAt = page.timers.now() + 60_000
    await page.flush()
    page.open('cached')[0].resolve(null)
    page.open('pull')[0].reject(gitHubError({ kind: 'rate-limited', resetAt }))
    await page.flush()
    expect(pullOf(page.session.getView()).history.fetch).toMatchObject({ state: 'failed', retryAt: resetAt + 1000 })

    page.timers.advanceTo(resetAt + 999)
    expect(page.open('pull')).toHaveLength(0)
    page.timers.advanceTo(resetAt + 1000)
    expect(page.open('pull')).toHaveLength(1)
    await page.settle(WORLD)
    expect(page.timers.pending).toBe(0)
    expect(shownFour(page.session.getView())).toBe([B2, H2, B2, H3].join(','))
  })

  it('a failed range fails its own version and blocks the comparison', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    await page.flush()
    page.open('cached')[0].resolve(null)
    page.open('pull')[0].resolve(WORLD.snapshot)
    await page.flush()
    for (const made of page.open('version')) {
      if (made.what.endsWith(H1)) made.reject(gitHubError({ kind: 'network' }))
      else answer(made, WORLD)
    }
    await page.flush()
    const pair = pairOf(page.session.getView())
    expect(pair.old).toEqual({ state: 'failed', failure: { kind: 'network' }, retryAt: null })
    expect(pair.new.state).toBe('based')
    expect(pair.result).toEqual({ state: 'blocked' })
    expect(page.open()).toEqual([])
  })

  it('a rate limit during content keeps the rows reported, and the timer finishes the comparison', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    const first = await upToCompare(page)
    const resetAt = page.timers.now() + 60_000
    first.observer?.planned?.([planned('a.txt'), planned('b.txt')])
    first.observer?.row?.(0, identicalRow('a.txt'))
    first.reject(gitHubError({ kind: 'rate-limited', resetAt }))
    await page.flush()
    const failed = pairOf(page.session.getView()).result
    expect(failed).toMatchObject({ state: 'failed', failure: { kind: 'rate-limited', resetAt }, retryAt: resetAt + 1000 })
    expect(failed.state === 'failed' && failed.partial?.rows.map((row) => row?.path ?? null)).toEqual(['a.txt', null])

    page.timers.advanceTo(resetAt + 1000)
    const second = page.open('compare')
    expect(second).toHaveLength(1)
    expect(second[0].what).toBe(first.what)
    await page.settle(WORLD)
    expect(shownFour(page.session.getView())).toBe(first.what)
  })

  it('a throw before the request is a failure of that request, not of the page', async () => {
    const page = rig(link(), {
      github: {
        pullRequest: () => {
          throw new RangeError('no such endpoint')
        },
      },
    })
    await page.flush()
    expect(pullOf(page.session.getView()).history.fetch).toEqual({
      state: 'failed',
      failure: { kind: 'internal', message: 'no such endpoint' },
      retryAt: null,
    })
  })

  it('a rejection that is no GitHubError is shown with its message', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    const running = await upToCompare(page)
    running.reject(new TypeError('rows is not iterable'))
    await page.flush()
    expect(pairOf(page.session.getView()).result).toEqual({
      state: 'failed',
      failure: { kind: 'internal', message: 'rows is not iterable' },
      retryAt: null,
      partial: null,
    })
  })

  it('never stores an abort: one the session did not ask for is shown as a defect', async () => {
    const page = rig(link())
    await page.flush()
    page.open('cached')[0].resolve(null)
    page.open('pull')[0].reject(gitHubError({ kind: 'aborted' }))
    await page.flush()
    expect(pullOf(page.session.getView()).history.fetch).toMatchObject({ state: 'failed', failure: { kind: 'internal' } })
    expect(page.open('pull')).toEqual([])
  })

  it('Retry runs a refused comparison again', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    const running = await upToCompare(page)
    const refusal = { kind: 'tree-unknown', at: 'h2', commit: H2, dir: 'src', why: 'failed' } as const
    running.resolve({ kind: 'refused', refusal })
    await page.flush()
    expect(pairOf(page.session.getView()).result).toEqual({ state: 'refused', refusal })
    page.session.retry()
    await page.settle(WORLD)
    expect(shownFour(page.session.getView())).toBe(running.what)
  })

  it('a new token is stored trimmed and retries what failed; empty text is ignored', async () => {
    const page = rig(link(), { token: 'stale' })
    await page.flush()
    page.open('cached')[0].resolve(null)
    page.open('pull')[0].reject(gitHubError({ kind: 'unauthorized' }))
    await page.flush()
    page.session.setToken('   ')
    expect(page.settings.token()).toBe('stale')
    expect(page.open('pull')).toHaveLength(0)

    page.session.setToken('  fresh\n')
    expect(page.settings.token()).toBe('fresh')
    expect(page.open('pull')).toHaveLength(1)
    expect(page.session.getView().hasToken).toBe(true)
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

describe('a new token', () => {
  it('keeps no failure of the old one: a pair that failed is asked again on Back, with nothing to retry by hand', async () => {
    const page = rig(link({ commit: H2, base: H1 }), { token: 'stale' })
    await page.flush()
    page.open('cached')[0].resolve(WORLD.snapshot)
    await refuseAll(page)
    expect(pairOf(page.session.getView()).old).toMatchObject({ state: 'failed', failure: { kind: 'unauthorized' } })
    page.session.selectRow(2)
    await refuseAll(page)

    page.session.setToken('fresh')
    await page.settle(WORLD)
    expect(shownFour(page.session.getView())).toBe([B2, H2, B2, H3].join(','))
    page.navigation.back()
    await page.settle(WORLD)
    expect(shownFour(page.session.getView())).toBe([B1, H1, B2, H2].join(','))
  })

  it('asks again for a head the old one could not see: its row would stay disabled until a reload', async () => {
    const page = rig(link({ commit: H2, base: H1 }), { token: 'blind' })
    const enabled = () => pullOf(page.session.getView()).history.shown?.rows.map((row) => row.enabled)
    await page.flush()
    page.open('cached')[0].resolve(WORLD.snapshot)
    // GitHub answers 404 for a repository the token cannot see; for a range the client gives that as a value.
    for (let round = 0; round < 5; round++) {
      await page.flush()
      for (const made of page.open()) {
        if (made.name === 'pull') made.reject(gitHubError({ kind: 'not-found' }))
        else made.resolve({ kind: 'not-found' })
      }
    }
    expect(pairOf(page.session.getView())).toMatchObject({ old: { state: 'unavailable' }, new: { state: 'unavailable' } })
    expect(enabled()).toEqual([false, false, true])

    page.session.setToken('fresh')
    await page.settle(WORLD)
    expect(enabled()).toEqual([true, true, true])
    expect(shownFour(page.session.getView())).toBe([B1, H1, B2, H2].join(','))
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

  it('keeps the history on the page, as a cached one, while it is fetched again', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    await page.settle(WORLD)
    page.session.setToken('fresh')
    expect(pullOf(page.session.getView()).history).toMatchObject({ shown: { from: 'cache' }, fetch: { state: 'loading' } })
    expect(pairOf(page.session.getView()).key).toBe(`${H2}:${H1}`)
    await page.settle(WORLD)
    expect(shownFour(page.session.getView())).toBe([B1, H1, B2, H2].join(','))
    expect(page.navigation.writes).toEqual([])
  })
})

describe('bases', () => {
  const OTHER = sha('9')
  const retargeted = snapshot([H1, H2], { earlierTargets: [{ name: 'release', tip: OTHER, leftAt: 1500 }] })

  it('asks every candidate tip before it compares, then the metadata of the chosen base', async () => {
    const page = rig(link({ commit: H2, base: 'none' }))
    await page.flush()
    page.open('cached')[0].resolve(null)
    page.open('pull')[0].resolve(retargeted)
    await page.flush()
    const ranges = page.open('range')
    expect(ranges.map((made) => made.what)).toEqual([`${TIP}...${H2}`, `${OTHER}...${H2}`])

    ranges[0].resolve(found(B1, 5))
    await page.flush()
    expect(pairOf(page.session.getView()).new).toEqual({ state: 'resolving' })
    expect(page.open().map((made) => made.name)).toEqual(['range'])

    ranges[1].resolve(found(B2, 1))
    await page.flush()
    expect(pairOf(page.session.getView()).new).toMatchObject({ state: 'based', version: { base: B2, head: H2 } })
    expect(page.open().map((made) => `${made.name} ${made.what}`)).toEqual([`version ${B2}...${H2}`])

    await page.settle({ snapshot: retargeted, ranges: { [`${B2}...${H2}`]: found(B2, 1) } })
    expect(shownFour(page.session.getView())).toBe([B2, B2, B2, H2].join(','))
  })

  it('one candidate costs one request per head', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    await page.settle(WORLD)
    expect(page.calls.filter((made) => made.name === 'range' || made.name === 'version').map((made) => made.what)).toEqual([
      `${TIP}...${H2}`,
      `${TIP}...${H1}`,
    ])
  })

  it('a head that is its own base needs no metadata request', async () => {
    const page = rig(link({ commit: H2, base: 'none' }))
    const merged = { [`${TIP}...${H2}`]: found(H2, 0), [`${OTHER}...${H2}`]: found(H2, 0) }
    await page.settle({ snapshot: retargeted, ranges: merged })
    expect(page.calls.filter((made) => made.name === 'version')).toEqual([])
    expect(shownFour(page.session.getView())).toBe([H2, H2, H2, H2].join(','))
  })

  it('a head with no base blocks the comparison and disables its row, also after another pair is selected', async () => {
    const page = rig(link({ commit: H3, base: H1 }))
    const gone = { ...WORLD.ranges, [`${TIP}...${H1}`]: { kind: 'not-found' } as const }
    await page.settle({ ...WORLD, ranges: gone })
    const pair = pairOf(page.session.getView())
    expect(pair.old).toEqual({ state: 'unavailable' })
    expect(pair.result).toEqual({ state: 'blocked' })
    expect(page.calls.filter((made) => made.name === 'compare')).toEqual([])
    const enabled = () => pullOf(page.session.getView()).history.shown?.rows.map((row) => row.enabled)
    expect(enabled()).toEqual([false, true, true])

    page.session.selectRow(1)
    await page.settle({ ...WORLD, ranges: gone })
    expect(enabled()).toEqual([false, true, true])
    const writes = page.navigation.writes.length
    page.session.selectRow(0)
    expect(page.navigation.writes).toHaveLength(writes)
  })
})

describe('running a comparison', () => {
  it('makes its sources for the pull request repository, with the roots and the directories above both file lists', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    const running = await upToCompare(page)
    expect(page.treeCalls).toHaveLength(1)
    expect(page.treeCalls[0].repo).toEqual(REPO)
    const commits = [B1, H1, B2, H2]
    expect(page.treeCalls[0].ahead).toEqual([
      ...commits.map((commit) => ({ commit, dir: '' })),
      ...commits.map((commit) => ({ commit, dir: 'dir' })),
    ])
    expect(running.input?.limits).toEqual({ maxBlobBytes: 1000, exempt: new Set() })
    expect(running.input?.renames.new.complete).toBe(true)
  })

  it('hands `compare` the request for the renames between its two bases, under the comparison\'s own signal, and makes none itself', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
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
    expect(page.calls.filter((made) => made.name === 'upstream')).toHaveLength(1)
  })

  it('old = none is the same call with the empty version at the new base', async () => {
    const page = rig(link({ commit: H2, base: 'none' }))
    const running = await upToCompare(page)
    expect(running.input?.old).toEqual({ base: B2, head: B2 })
    expect(running.input?.new).toEqual({ base: B2, head: H2 })
    expect(page.calls.filter((made) => made.name === 'version').map((made) => made.what)).toEqual([`${TIP}...${H2}`])
    expect(pairOf(page.session.getView()).old).toEqual({ state: 'empty', at: B2 })
  })

  it('takes a report made before `compare` returns, and still runs one comparison', async () => {
    const page = rig(link({ commit: H2, base: H1 }), { eagerListings: 4 })
    await upToCompare(page)
    expect(pairOf(page.session.getView()).result).toEqual({ state: 'loading', listings: 4, partial: null })
    expect(page.calls.filter((made) => made.name === 'compare')).toHaveLength(1)
  })

  it('does not lose a change made while it starts requests: the page would wait for a request nobody made', async () => {
    let interrupt = true
    const page: Rig = rig(link({ commit: H2, base: H1 }), {
      github: {
        trees: (_repo, signal) => {
          page.treeCalls.push({ repo: REPO, signal, ahead: undefined })
          if (interrupt) {
            interrupt = false
            page.session.selectOld('none')
          }
          return { listTrees: () => Promise.reject(new Error('unused')) }
        },
      },
    })
    await page.settle(WORLD)
    expect(page.treeCalls[0].signal?.aborted).toBe(true)
    expect(shownFour(page.session.getView())).toBe([B2, B2, B2, H2].join(','))
  })

  it('starts each request once, also when a change arrives while requests are being started', async () => {
    let interrupt = true
    const page: Rig = rig(link({ commit: H2, base: H1 }), {
      github: {
        version: (_repo, tip, head) => {
          if (interrupt) {
            interrupt = false
            page.session.loadLarge([oid('c')])
          }
          return new Promise(() => page.calls.push({ name: 'version', what: `${tip}...${head}` } as Call))
        },
      },
    })
    await page.flush()
    page.open('cached')[0].resolve(null)
    page.open('pull')[0].resolve(WORLD.snapshot)
    await page.flush()
    expect(page.calls.filter((made) => made.name === 'version').map((made) => made.what)).toEqual([
      `${TIP}...${H2}`,
      `${TIP}...${H1}`,
    ])
  })

  it('"load anyway" compares again with those blobs exempt', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    await page.settle(WORLD)
    page.session.loadLarge([oid('c')])
    const again = await upToCompare(page)
    expect(again.input?.limits.exempt).toEqual(new Set([oid('c')]))
    expect(page.calls.filter((made) => made.name === 'compare')).toHaveLength(2)
    expect(pairOf(page.session.getView()).result.state).toBe('loading')
  })
})

describe('local data', () => {
  it('a fetched pull request goes first in the recent list, in the view and in the settings', async () => {
    const page = rig(link())
    expect(page.session.getView().recent).toEqual([])
    await page.settle(WORLD)
    const entry = { url: pullRequestUrl(PR), title: WORLD.snapshot.title }
    expect(page.session.getView().recent).toEqual([entry])
    expect(page.settings.recent()).toEqual([entry])
  })

  it('signing out leaves no token, no recent list, no result and no request, and empties the cache', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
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

  it('reads the cache again only after it was emptied: a read that raced the delete could bring the history back', async () => {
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

  it('empties the cache again once the calls it aborted have ended, and reads it only then: a call that holds its answer still writes it', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    await page.flush()
    page.open('cached')[0].resolve(null)
    page.open('pull')[0].resolve(WORLD.snapshot)
    await page.flush()
    const [first, second] = page.open('version')
    const reads = () => page.calls.filter((made) => made.name === 'cached').length

    page.session.signOut()
    await page.flush()
    expect(page.forgets).toHaveLength(1)
    page.forgets[0].done()
    answer(first, WORLD)
    await page.flush()
    expect([page.forgets.length, reads()]).toEqual([1, 1])

    second.resolve({ ...found(B1), meta: meta() })
    await page.flush()
    expect([page.forgets.length, reads()]).toEqual([2, 1])
    page.forgets[1].done()
    await page.flush()
    expect(reads()).toBe(2)
    expect(pullOf(page.session.getView()).history.shown).toBeNull()
  })

  it('counts a blob batch and a tree listing of a running comparison among those calls', async () => {
    const ends: (() => void)[] = []
    const held = <T>(value: T) => new Promise<T>((resolve) => ends.push(() => resolve(value)))
    const page = rig(link({ commit: H2, base: H1 }), {
      github: {
        trees: () => ({ listTrees: () => held([]) }),
        blobs: () => ({ getBlobs: () => held(new Map()) }),
      },
    })
    const running = await upToCompare(page)
    void running.sources?.trees.listTrees([{ commit: H2, dir: '' }])
    void running.sources?.blobs.getBlobs([{ oid: oid('c'), maxBytes: 1 }])

    page.session.signOut()
    ends[0]()
    await page.flush()
    expect(page.forgets).toHaveLength(1)
    ends[1]()
    await page.flush()
    expect(page.forgets).toHaveLength(2)
  })

  it('a cache read answered after signing out shows nothing', async () => {
    const page = rig(link(), { token: null })
    await page.flush()
    const [read] = page.open('cached')
    page.session.signOut()
    read.resolve(WORLD.snapshot)
    await page.flush()
    expect(pullOf(page.session.getView()).history.shown).toBeNull()
  })

  it('shows a cached history while the fetch runs, and the fetched one after', async () => {
    const page = rig(link())
    await page.flush()
    page.open('cached')[0].resolve(snapshot([H1, H2]))
    await page.flush()
    expect(pullOf(page.session.getView()).history).toMatchObject({ shown: { from: 'cache' }, fetch: { state: 'loading' } })
    page.open('pull')[0].resolve(WORLD.snapshot)
    await page.flush()
    expect(pullOf(page.session.getView()).history).toMatchObject({ shown: { from: 'network' }, fetch: { state: 'done' } })
  })
})

describe('dispose', () => {
  it('cancels a retry that was waiting for a rate limit', async () => {
    const page = rig(link())
    await page.flush()
    page.open('cached')[0].resolve(null)
    page.open('pull')[0].reject(gitHubError({ kind: 'rate-limited', resetAt: page.timers.now() + 1_000 }))
    await page.flush()
    expect(page.timers.pending).toBe(1)
    page.session.dispose()
    expect(page.timers.pending).toBe(0)
    page.timers.advanceTo(page.timers.now() + 10_000)
    expect(page.open('pull')).toEqual([])
  })

  it('aborts what runs, cancels the timer, stops listening, and nothing arriving later is shown or told', async () => {
    const page = rig(link({ commit: H2, base: H1 }))
    const running = await upToCompare(page)
    let told = 0
    page.session.subscribe(() => {
      told += 1
    })
    await page.flush()
    told = 0
    const before = page.session.getView()

    page.session.dispose()
    expect(running.signal?.aborted).toBe(true)
    running.observer?.walked?.(4)
    running.reject(gitHubError({ kind: 'rate-limited', resetAt: page.timers.now() + 10 }))
    page.navigation.back()
    page.session.selectRow(0)
    page.session.retry()
    await page.flush()
    expect(page.session.getView()).toBe(before)
    expect(told).toBe(0)
    expect(page.timers.pending).toBe(0)
    expect(page.navigation.writes).toEqual([])
  })
})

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
const PAIR = link({ commit: H2, base: H1 })
const WHOLE = [B1, H1, B2, H2].join(',')
const FIRST = [B1, O1, B2, N1].join(',')
const LAST = [O2, H1, N2, H2].join(',')
const ADDED = [N1, N1, N1, N2].join(',')
const DROPPED = [O1, O1, O1, O2].join(',')
const focusLink = (only: string, onlyOld?: string) => `${PAIR}&only=${only}${onlyOld === undefined ? '' : `&onlyold=${onlyOld}`}`

const compared = (page: Rig) => page.calls.filter((made) => made.name === 'compare').map((made) => made.what)

function checksOf(view: View): readonly CommitCheck[] {
  const { commits } = pairOf(view)
  if (commits.state !== 'ready') throw new Error(`the commit list is ${commits.state}`)
  return commits.checks
}

describe('one commit of the list', () => {
  it('a link with only and onlyold compares those two commits, each on its parent, and not the whole versions', async () => {
    const page = rig(focusLink(N1, O1))
    await page.settle(STACK)
    const pair = pairOf(page.session.getView())
    expect(pair.focus).toMatchObject({ state: 'ready', new: { sha: N1 }, old: { sha: O1 } })
    expect(pair.four).toEqual({ b1: B1, h1: O1, b2: B2, h2: N1 })
    expect(shownFour(page.session.getView())).toBe(FIRST)
    expect(pair.key).toBe(`${H2}:${H1}`)
    expect(compared(page)).toContain(FIRST)
    expect(compared(page)).not.toContain(WHOLE)
    expect(page.navigation.writes).toEqual([])
  })

  it('selectCommit writes what the line has with one pushState: both for a pair, only for an added commit, onlyold for a dropped one; null removes both', async () => {
    const page = rig(PAIR)
    page.session.selectCommit(0)
    await page.settle(STACK)
    expect(page.navigation.writes).toEqual([])

    page.session.selectCommit(0)
    page.session.selectCommit(1)
    page.session.selectCommit(2)
    page.session.selectCommit(3)
    page.session.selectCommit(null)
    expect(page.navigation.writes).toEqual([
      { how: 'push', search: focusLink(N1, O1) },
      { how: 'push', search: focusLink(N2) },
      { how: 'push', search: focusLink(H2, H1) },
      { how: 'push', search: `${PAIR}&onlyold=${O2}` },
      { how: 'push', search: PAIR },
    ])
    await page.settle(STACK)
    expect(pairOf(page.session.getView()).focus).toBeNull()
    expect(shownFour(page.session.getView())).toBe(WHOLE)
  })

  it('a dropped commit is opened like any other line: compared alone on its parent, as the old view', async () => {
    const page = rig(PAIR)
    await page.settle(STACK)
    page.session.selectCommit(3)
    await page.settle(STACK)
    const pair = pairOf(page.session.getView())
    expect(pair.focus).toEqual({ state: 'ready', new: null, old: STACK.commits![H1][1] })
    expect(pair.view).toEqual({ shown: 'old', available: ['old'] })
    expect(pair.four).toEqual({ b1: O1, h1: O1, b2: O1, h2: O2 })
    expect(shownFour(page.session.getView())).toBe(DROPPED)
    expect(page.calls.filter((made) => made.name === 'compare' && made.what === DROPPED)[0].input).toMatchObject({
      old: { base: O1, head: O1 },
      new: { base: O1, head: O2 },
    })
  })

  it('an index outside the list and a choice that is already the URL write nothing', async () => {
    const page = rig(focusLink(N2))
    await page.settle(STACK)
    const before = page.session.getView()
    for (const index of [4, -1, 0.5, Number.NaN]) page.session.selectCommit(index)
    page.session.selectCommit(1)
    await page.flush()
    expect(page.navigation.writes).toEqual([])
    expect(page.session.getView()).toBe(before)

    const whole = rig(PAIR)
    await whole.settle(STACK)
    whole.session.selectCommit(null)
    expect(whole.navigation.writes).toEqual([])
  })

  it('another row, another old head and another pull request drop the focus in the same write', async () => {
    const world: World = { ...STACK, snapshot: snapshot([H3, H1, H2]), ranges: { ...STACK.ranges, [`${TIP}...${H3}`]: found(B1) } }
    const page = rig(focusLink(N1, O1))
    await page.settle(world)
    page.session.selectRow(1)
    page.navigation.back()
    page.session.selectOld(H3)
    page.navigation.back()
    page.session.openPullRequest(OTHER_PR)
    expect(page.navigation.writes).toEqual([
      { how: 'push', search: link({ commit: H1, base: H3 }) },
      { how: 'push', search: link({ commit: H2, base: H3 }) },
      { how: 'push', search: `?pull=${OTHER_PR}` },
    ])
  })

  it('filling in the default heads keeps only and onlyold as they were written', async () => {
    const page = rig(`${link()}&only=${N1}&onlyold=${O1}`)
    await page.settle(STACK)
    expect(page.navigation.writes).toEqual([{ how: 'replace', search: focusLink(N1, O1) }])
    expect(shownFour(page.session.getView())).toBe(FIRST)

    const unusable = rig(`${link()}&only=abc`)
    await unusable.settle(STACK)
    expect(unusable.navigation.writes).toEqual([{ how: 'replace', search: focusLink('abc') }])
    expect(pairOf(unusable.session.getView())).toMatchObject({
      focus: { state: 'unusable', param: 'only', text: 'abc', why: 'not-a-sha' },
      result: { state: 'blocked' },
      four: null,
    })
    expect(compared(unusable)).not.toContain(WHOLE)
  })

  it('Back from a focus shows the whole versions, Forward the focus, and neither compares again or writes', async () => {
    const page = rig(PAIR)
    await page.settle(STACK)
    page.session.selectCommit(1)
    await page.settle(STACK)
    expect(shownFour(page.session.getView())).toBe(ADDED)
    const [calls, writes] = [page.calls.length, page.navigation.writes.length]

    expect(page.navigation.back()).toBe(true)
    await page.flush()
    expect(pairOf(page.session.getView()).focus).toBeNull()
    expect(shownFour(page.session.getView())).toBe(WHOLE)
    expect(page.navigation.forward()).toBe(true)
    await page.flush()
    expect(pairOf(page.session.getView()).focus).toMatchObject({ state: 'ready', new: { sha: N2 }, old: null })
    expect(shownFour(page.session.getView())).toBe(ADDED)
    expect([page.calls.length, page.navigation.writes.length]).toEqual([calls, writes])
  })

  it('answers for one focus that arrive under another leave the view the same object', async () => {
    const page = rig(focusLink(N2))
    for (let step = 0; step < 6; step++) {
      await page.flush()
      for (const made of page.open().filter((open) => open.name !== 'compare')) answer(made, STACK)
    }
    const running = page.open('compare').find((made) => made.what === ADDED)!
    page.session.selectCommit(0)
    await page.settle(STACK)
    expect(running.signal?.aborted).toBe(true)
    const before = page.session.getView()
    expect(shownFour(before)).toBe(FIRST)

    running.observer?.planned?.([planned('late.txt')])
    running.resolve({ kind: 'compared', comparison: comparison({ b1: N1, h1: N1, b2: N1, h2: N2 }, [identicalRow('late.txt')]) })
    await page.flush()
    expect(page.session.getView()).toBe(before)
  })
})

const NEW_VIEW = [B2, B2, B2, H2].join(',')
const OLD_VIEW = [B1, B1, B1, H1].join(',')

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

describe('the view switch', () => {
  it('selectView writes the view with one pushState and takes it out for the interdiff; the view on the page writes nothing', async () => {
    const page = rig(PAIR)
    page.session.selectView('new')
    await page.settle(STACK)
    expect(page.navigation.writes).toEqual([])

    for (const view of ['interdiff', 'new', 'new', 'old', 'interdiff'] as const) page.session.selectView(view)
    expect(page.navigation.writes).toEqual([
      { how: 'push', search: `${PAIR}&view=new` },
      { how: 'push', search: `${PAIR}&view=old` },
      { how: 'push', search: PAIR },
    ])
  })

  it('shows each view as the same comparison of another two versions; fails if a view is a diff of other commits', async () => {
    for (const [view, four] of [['new', NEW_VIEW], ['old', OLD_VIEW]] as const) {
      const page = rig(`${PAIR}&view=${view}`)
      await page.settle(STACK)
      expect(pairOf(page.session.getView()).view).toEqual({ shown: view, available: ['interdiff', 'new', 'old'] })
      expect(shownFour(page.session.getView())).toBe(four)
      expect(compared(page)).not.toContain(WHOLE)
      const [base, head] = view === 'new' ? [B2, H2] : [B1, H1]
      const call = page.calls.find((made) => made.name === 'compare' && made.what === four)!
      expect(call.input).toMatchObject({ old: { base, head: base }, new: { base, head } })
      expect(page.navigation.writes).toEqual([])
    }
  })

  it('writes nothing for a view the URL names no side for, and shows the first it can in place of the URL\'s', async () => {
    const cases: [string, 'new' | 'old', string][] = [
      [`${link({ commit: H2, base: 'none' })}&view=old`, 'new', NEW_VIEW],
      [`${focusLink(N2)}&view=old`, 'new', ADDED],
      [`${PAIR}&onlyold=${O2}`, 'old', DROPPED],
    ]
    for (const [search, only, four] of cases) {
      const page = rig(search)
      await page.settle(STACK)
      expect(pairOf(page.session.getView()).view).toEqual({ shown: only, available: [only] })
      expect(shownFour(page.session.getView())).toBe(four)
      for (const view of ['interdiff', 'new', 'old'] as const) page.session.selectView(view)
      expect(page.navigation.writes, search).toEqual([])
    }
    const unusable = rig(`${focusLink('abc')}&view=new`)
    await unusable.settle(STACK)
    expect(pairOf(unusable.session.getView()).view).toEqual({ shown: 'new', available: [] })
    for (const view of ['interdiff', 'new', 'old'] as const) unusable.session.selectView(view)
    expect(unusable.navigation.writes).toEqual([])
  })

  it('selectCommit keeps the view, and a view the commit has none of comes back with the whole versions', async () => {
    const page = rig(`${PAIR}&view=old`)
    await page.settle(STACK)
    const shown = () => pairOf(page.session.getView()).view.shown
    page.session.selectCommit(0)
    await page.settle(STACK)
    expect([shown(), shownFour(page.session.getView())]).toEqual(['old', [B1, B1, B1, O1].join(',')])
    page.session.selectCommit(1)
    await page.settle(STACK)
    expect([shown(), shownFour(page.session.getView())]).toEqual(['new', ADDED])
    page.session.selectCommit(null)
    await page.settle(STACK)
    expect([shown(), shownFour(page.session.getView())]).toEqual(['old', OLD_VIEW])
    expect(page.navigation.writes).toEqual([
      { how: 'push', search: `${focusLink(N1, O1)}&view=old` },
      { how: 'push', search: `${focusLink(N2)}&view=old` },
      { how: 'push', search: `${PAIR}&view=old` },
    ])
  })

  it('another row, another old head and another pull request drop the view in the same write', async () => {
    const world: World = { ...STACK, snapshot: snapshot([H3, H1, H2]), ranges: { ...STACK.ranges, [`${TIP}...${H3}`]: found(B1) } }
    const page = rig(`${focusLink(N1, O1)}&view=new`)
    await page.settle(world)
    page.session.selectRow(1)
    page.navigation.back()
    page.session.selectOld(H3)
    page.navigation.back()
    page.session.openPullRequest(OTHER_PR)
    expect(page.navigation.writes).toEqual([
      { how: 'push', search: link({ commit: H1, base: H3 }) },
      { how: 'push', search: link({ commit: H2, base: H3 }) },
      { how: 'push', search: `?pull=${OTHER_PR}` },
    ])
  })

  it('filling in the default heads keeps the view as it was written', async () => {
    const page = rig(`${link()}&view=old`)
    await page.settle(STACK)
    expect(page.navigation.writes).toEqual([{ how: 'replace', search: `${PAIR}&view=old` }])
    expect(shownFour(page.session.getView())).toBe(OLD_VIEW)
  })

  it('compares each view once: a switch back, Back and Forward show what is stored, and none of them compares again or writes', async () => {
    const page = rig(PAIR)
    await page.settle(STACK)
    page.session.selectView('new')
    await page.settle(STACK)
    page.session.selectView('old')
    await page.settle(STACK)
    for (const four of [WHOLE, NEW_VIEW, OLD_VIEW]) expect(compared(page).filter((what) => what === four)).toHaveLength(1)
    const [calls, writes] = [page.calls.length, page.navigation.writes.length]

    const shown = async () => {
      await page.flush()
      return [pairOf(page.session.getView()).view.shown, shownFour(page.session.getView())]
    }
    expect(page.navigation.back()).toBe(true)
    expect(await shown()).toEqual(['new', NEW_VIEW])
    expect(page.navigation.back()).toBe(true)
    expect(await shown()).toEqual(['interdiff', WHOLE])
    expect(page.navigation.forward()).toBe(true)
    expect(await shown()).toEqual(['new', NEW_VIEW])
    expect(page.navigation.forward()).toBe(true)
    expect(await shown()).toEqual(['old', OLD_VIEW])
    expect([page.calls.length, page.navigation.writes.length]).toEqual([calls, writes])

    page.session.selectView('interdiff')
    expect(await shown()).toEqual(['interdiff', WHOLE])
    expect(page.calls.length).toBe(calls)
  })

  it('compares a side without the other one: the new view is ready while the old head has not answered', async () => {
    const page = rig(`${PAIR}&view=new`)
    const running = await upToComparison(page, STACK, NEW_VIEW, `${TIP}...${H1}`)
    expect(page.open('version').map((made) => made.what)).toEqual([`${TIP}...${H1}`])
    answer(running, STACK)
    await page.flush()
    expect(pairOf(page.session.getView())).toMatchObject({ old: { state: 'resolving' }, result: { state: 'ready' } })
    expect(shownFour(page.session.getView())).toBe(NEW_VIEW)
  })

  it('asks for nothing of a focused commit the view does not show before it compares', async () => {
    const [ofNew, ofOld] = [`${B2}...${N1}`, `${B1}...${O1}`]
    const asked = async (search: string, four: string) => {
      const page = rig(search)
      await upToComparison(page, STACK, four)
      return page.calls.filter((made) => made.name === 'version').map((made) => made.what)
    }
    expect(await asked(focusLink(N1, O1), FIRST)).toEqual(expect.arrayContaining([ofNew, ofOld]))
    const underNew = await asked(`${focusLink(N1, O1)}&view=new`, [B2, B2, B2, N1].join(','))
    expect([underNew.includes(ofNew), underNew.includes(ofOld)]).toEqual([true, false])
    const underOld = await asked(`${focusLink(N1, O1)}&view=old`, [B1, B1, B1, O1].join(','))
    expect([underOld.includes(ofNew), underOld.includes(ofOld)]).toEqual([false, true])
  })

  it('answers for one view that arrive under another leave the view the same object', async () => {
    const page = rig(`${PAIR}&view=new`)
    const running = await upToComparison(page, STACK, NEW_VIEW)
    page.session.selectView('old')
    await page.settle(STACK)
    expect(running.signal?.aborted).toBe(true)
    const before = page.session.getView()
    expect(shownFour(before)).toBe(OLD_VIEW)

    running.observer?.planned?.([planned('late.txt')])
    running.resolve({ kind: 'compared', comparison: comparison({ b1: B2, h1: B2, b2: B2, h2: H2 }, [identicalRow('late.txt')]) })
    await page.flush()
    expect(page.session.getView()).toBe(before)
  })
})

describe('views asked for by a file of the list', () => {
  const viewsOf = (page: Rig) => pairOf(page.session.getView()).views
  const count = (page: Rig, four: string) => compared(page).filter((what) => what === four).length

  it('requests nothing for a view nobody asked for', async () => {
    const page = rig(PAIR)
    await page.settle(STACK)
    expect(compared(page)).toEqual([WHOLE, FIRST, LAST])
    expect([viewsOf(page).new, viewsOf(page).old]).toEqual([null, null])
  })

  it('loadView compares the view once, writes no URL, and is the same object a later press on the title line shows, compared nothing again', async () => {
    const page = rig(PAIR)
    await page.settle(STACK)
    page.session.loadView('new')
    page.session.loadView('new')
    await page.settle(STACK)
    expect(page.navigation.writes).toEqual([])
    const asked = viewsOf(page).new
    expect(asked).toMatchObject({ four: { b1: B2, h1: B2, b2: B2, h2: H2 }, result: { state: 'ready' } })
    expect(count(page, NEW_VIEW)).toBe(1)

    page.session.loadView('new')
    page.session.selectView('new')
    await page.settle(STACK)
    expect(pairOf(page.session.getView()).result).toBe(asked?.result)
    expect(viewsOf(page).new).toBe(asked)
    expect(count(page, NEW_VIEW)).toBe(1)
  })

  it('never delays the page\'s own comparison: it starts once that has ended, before the checks', async () => {
    const page = rig(PAIR)
    const own = await upToComparison(page, STACK, WHOLE)
    page.session.loadView('old')
    await upToComparison(page, STACK, WHOLE)
    expect(page.open('compare').map((made) => made.what)).toEqual([WHOLE])
    answer(own, STACK)
    await page.flush()
    expect(compared(page)).toEqual([WHOLE, OLD_VIEW])
    await page.settle(STACK)
    expect(compared(page)).toEqual([WHOLE, OLD_VIEW, FIRST, LAST])
    expect(viewsOf(page).old?.result.state).toBe('ready')
  })

  it('does nothing for a view that is not available: no request, no change, nobody told', async () => {
    for (const search of [link({ commit: H2, base: 'none' }), focusLink(N2), `${PAIR}&onlyold=${O2}`, focusLink('abc')]) {
      const page = rig(search)
      await page.settle(STACK)
      const [before, calls] = [page.session.getView(), page.calls.length]
      let told = 0
      page.session.subscribe(() => void (told += 1))
      const shown = pairOf(before).view
      for (const view of ['interdiff', 'new', 'old'] as const) if (!shown.available.includes(view)) page.session.loadView(view)
      await page.settle(STACK)
      expect([page.session.getView() === before, page.calls.length, told], search).toEqual([true, calls, 0])
    }
  })

  it('a failed view is failed on its own, and Retry compares it again', async () => {
    const page = rig(PAIR)
    await page.settle(STACK)
    page.session.loadView('old')
    await page.flush()
    page.open('compare').find((made) => made.what === OLD_VIEW)!.reject(gitHubError({ kind: 'network' }))
    await page.settle(STACK)
    expect(viewsOf(page).old?.result).toMatchObject({ state: 'failed', failure: { kind: 'network' } })
    expect(pairOf(page.session.getView()).result.state).toBe('ready')
    page.session.retry()
    await page.settle(STACK)
    expect(viewsOf(page).old?.result.state).toBe('ready')
    expect(count(page, OLD_VIEW)).toBe(2)
  })

  it('stays while the sides stay, whatever the view shown', async () => {
    const page = rig(PAIR)
    await page.settle(STACK)
    page.session.loadView('old')
    await page.settle(STACK)
    const asked = viewsOf(page).old
    page.session.selectView('new')
    await page.settle(STACK)
    expect(viewsOf(page).old).toBe(asked)
    page.navigation.back()
    await page.settle(STACK)
    expect([viewsOf(page).old, viewsOf(page).new]).toEqual([asked, null])
    expect(count(page, OLD_VIEW)).toBe(1)
  })

  it('ends with the sides: another row, old head, commit or pull request stops it, and Back does not ask again', async () => {
    const world: World = { ...STACK, snapshot: snapshot([H3, H1, H2]), ranges: { ...STACK.ranges, [`${TIP}...${H3}`]: found(B1) } }
    const leaves = [
      (page: Rig) => page.session.selectRow(1),
      (page: Rig) => page.session.selectOld(H3),
      (page: Rig) => page.session.selectCommit(0),
      (page: Rig) => void page.session.openPullRequest(OTHER_PR),
    ]
    for (const [index, leave] of leaves.entries()) {
      for (const answered of [false, true]) {
        const page = rig(PAIR)
        await page.settle(world)
        page.session.loadView('new')
        await page.flush()
        const running = page.open('compare').find((made) => made.what === NEW_VIEW)!
        if (answered) await page.settle(world)
        leave(page)
        await page.settle(world)
        expect(running.signal?.aborted, `leave ${index}`).toBe(!answered)
        expect(page.navigation.back(), `leave ${index}`).toBe(true)
        await page.settle(world)
        expect(viewsOf(page).new, `leave ${index}, answered ${answered}`).toBeNull()
        expect(count(page, NEW_VIEW), `leave ${index}, answered ${answered}`).toBe(1)
      }
    }
  })
})

describe('rows asked for in full', () => {
  const ROWS: World = { ...STACK, rows: [identicalRow('a.txt')] }
  const fullOf = (page: Rig, view: ViewName = 'interdiff') => pairOf(page.session.getView()).views[view]?.full
  const reads = (page: Rig) => page.calls.filter((made) => made.name === 'full')

  it('reads the row once, with its comparison\'s input, writes no URL, and does nothing for a comparison not ready, a row it lacks or a view not drawn', async () => {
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
    expect(reads(page).map((made) => made.what)).toEqual([`${WHOLE} a.txt`])
    expect(reads(page)[0].input).toMatchObject({ old: own.input!.old, new: own.input!.new, limits: own.input!.limits })
    expect(fullOf(page)).toEqual({ 'a.txt': { state: 'ready', row: identicalRow('a.txt') } })
    expect(page.navigation.writes).toEqual([])
  })

  it('goes ahead of the commit checks once one of those running ends', async () => {
    const world: World = { ...rewritten(MAX_EXTRA_REQUESTS + 2), rows: [identicalRow('a.txt')] }
    const page = rig(link({ commit: H2, base: H1 }))
    const own = await upToComparison(page, world, [B1, H1, B2, H2].join(','))
    answer(own, world)
    for (let step = 0; step < 10 && page.open('compare').length < MAX_EXTRA_REQUESTS; step++) {
      await page.flush()
      for (const made of page.open().filter((open) => open.name !== 'compare')) answer(made, world)
    }
    expect(page.open('compare')).toHaveLength(MAX_EXTRA_REQUESTS)
    page.session.loadRowInFull('interdiff', 'a.txt')
    await page.flush()
    expect(reads(page)).toEqual([])
    const started = page.calls.length
    answer(page.open('compare')[0], world)
    await page.flush()
    expect(page.calls.slice(started).map((made) => made.name)).toEqual(['full'])
  })

  it('"load anyway" compares again: the row read before is not shown, and is read again under the new comparison once that has ended', async () => {
    const page = rig(PAIR)
    await page.settle(ROWS)
    page.session.loadRowInFull('interdiff', 'a.txt')
    await page.flush()
    const first = reads(page)[0]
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

  it('a failed row is failed on its own and Retry reads it again; another pair forgets it, and Back does not ask again', async () => {
    const page = rig(PAIR)
    await page.settle(ROWS)
    page.session.loadRowInFull('interdiff', 'a.txt')
    await page.flush()
    reads(page)[0].reject(gitHubError({ kind: 'network' }))
    await page.settle(ROWS)
    expect(fullOf(page)).toEqual({ 'a.txt': { state: 'failed', failure: { kind: 'network' }, retryAt: null } })
    expect(pairOf(page.session.getView()).result.state).toBe('ready')
    page.session.retry()
    await page.settle(ROWS)
    expect(fullOf(page)?.['a.txt']?.state).toBe('ready')

    page.session.selectOld('none')
    await page.settle(ROWS)
    page.navigation.back()
    await page.settle(ROWS)
    expect([fullOf(page), reads(page).length]).toEqual([{}, 2])
  })
})

/// Two versions of `count` commits each, every one rewritten.
function rewritten(count: number): World {
  return {
    snapshot: snapshot([H1, H2]),
    ranges: { [`${TIP}...${H1}`]: found(B1, count), [`${TIP}...${H2}`]: found(B2, count) },
    commits: { [H1]: commitRow(count, 0x1000, B1, H1), [H2]: commitRow(count, 0x2000, B2, H2) },
  }
}

describe('commit checks', () => {
  const live = (page: Rig, name?: Call['name']) => page.open(name).filter((made) => !made.signal?.aborted)
  /// Answers everything but comparisons until only comparisons are open.
  const upToComparisons = async (page: Rig, world: World) => {
    for (let step = 0; step < 30; step++) {
      await page.flush()
      const others = page.open().filter((made) => made.name !== 'compare')
      if (others.length === 0) return
      for (const made of others) answer(made, world)
    }
    throw new Error('requests kept coming')
  }

  it('start only once the page\'s own comparison has ended, and say what each line gives', async () => {
    const page = rig(PAIR)
    await upToComparisons(page, STACK)
    expect(page.open().map((made) => made.what)).toEqual([WHOLE])
    expect(page.calls.filter((made) => made.name === 'version').map((made) => made.what).sort()).toEqual([`${TIP}...${H1}`, `${TIP}...${H2}`])
    expect(checksOf(page.session.getView()).map((check) => check.state)).toEqual(['loading', 'none', 'loading', 'none'])

    answer(page.open('compare')[0], STACK)
    await page.settle(STACK)
    expect(compared(page)).toEqual([WHOLE, FIRST, LAST])
    const summary = comparison({ b1: B1, h1: O1, b2: B2, h2: N1 }, []).summary
    expect(checksOf(page.session.getView())).toEqual([
      { state: 'ready', summary },
      { state: 'none' },
      { state: 'ready', summary },
      { state: 'none' },
    ])
    expect(shownFour(page.session.getView())).toBe(WHOLE)
  })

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

  it('a failed check is failed on its line, fails nothing else, and Retry checks it again', async () => {
    const page = rig(PAIR)
    await upToComparisons(page, STACK)
    answer(page.open('compare')[0], STACK)
    await upToComparisons(page, STACK)
    page.open('compare').find((made) => made.what === FIRST)!.reject(gitHubError({ kind: 'network' }))
    await page.settle(STACK)
    const whole = pairOf(page.session.getView()).result
    expect(whole.state).toBe('ready')
    expect(checksOf(page.session.getView()).map((check) => check.state)).toEqual(['failed', 'none', 'ready', 'none'])
    expect(checksOf(page.session.getView())[0]).toEqual({ state: 'failed', failure: { kind: 'network' } })
    expect(page.open()).toEqual([])

    page.session.retry()
    await page.settle(STACK)
    expect(checksOf(page.session.getView()).map((check) => check.state)).toEqual(['ready', 'none', 'ready', 'none'])
    expect(pairOf(page.session.getView()).result).toBe(whole)
    expect(compared(page)).toEqual([WHOLE, FIRST, LAST, FIRST])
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

  it('leaving the pair stops its checks, and what they answer later is not shown', async () => {
    for (const leave of [(page: Rig) => page.session.selectOld('none'), (page: Rig) => void page.session.openPullRequest('github.com/example/repo/pull/8')]) {
      const page = rig(PAIR)
      await upToComparisons(page, STACK)
      answer(page.open('compare')[0], STACK)
      await upToComparisons(page, STACK)
      const checks = page.open('compare')
      expect(checks.map((made) => made.what)).toEqual([FIRST, LAST])

      leave(page)
      await page.flush()
      expect(checks.map((made) => made.signal?.aborted)).toEqual([true, true])
      const before = page.session.getView()
      for (const made of checks) made.resolve({ kind: 'compared', comparison: comparison({ b1: B1, h1: O1, b2: B2, h2: N1 }, []) })
      await page.flush()
      expect(page.session.getView()).toBe(before)
    }
  })

  it('a focus on a line being checked takes over its comparison: not aborted, not started again, and no other check is', async () => {
    const page = rig(PAIR)
    await upToComparisons(page, STACK)
    answer(page.open('compare')[0], STACK)
    await upToComparisons(page, STACK)
    const [first, last] = page.open('compare')
    page.session.selectCommit(0)
    await page.flush()
    expect([first.signal?.aborted, last.signal?.aborted]).toEqual([false, false])
    expect(pairOf(page.session.getView()).result).toMatchObject({ state: 'loading' })
    first.observer?.walked?.(5)
    expect(pairOf(page.session.getView()).result).toMatchObject({ state: 'loading', listings: 5 })
    await page.settle(STACK)
    expect(shownFour(page.session.getView())).toBe(FIRST)
    expect(compared(page)).toEqual([WHOLE, FIRST, LAST])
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
    () => page.session.selectRow(Math.floor(pick() * 4)),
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
    for (let seed = 1; seed <= 300; seed++) {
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
