import { describe, expect, it } from 'vitest'
import type { Need } from './needs.ts'
import { MAX_UNASKED_CHECKS, extraNeeds, createResolver, needs, slotId } from './needs.ts'
import type { Slot, State } from './state.ts'
import {
  cachedRead,
  comparisonDone,
  comparisonFailed,
  comparisonPlanned,
  comparisonRow,
  comparisonWalked,
  dropped,
  failed,
  fullRowKey,
  fullRowSettled,
  initialState,
  pullSettled,
  rangeKey,
  rangeSettled,
  started,
  versionSettled,
  withChecksAsked,
  withExempt,
  withRecent,
  withUrl,
  withRowAsked,
  withViewAsked,
} from './state.ts'
import type { World } from './test-support.ts'
import {
  REPO,
  answer,
  commit,
  commitRow,
  comparison,
  drive,
  fakeCore,
  fakeHistory,
  found,
  identicalRow,
  oid,
  planned,
  range,
  rebased,
  sha,
  snapshot,
} from './test-support.ts'
import type { CommitCheck, ComparisonView, FocusView, PullView, UrlState, View, ViewName } from './types.ts'
import { parseLocation } from './url.ts'
import { createDeriveView } from './view.ts'

const deps = { core: fakeCore, history: fakeHistory }
const PULL = 'https://github.com/example/repo/pull/7'
const KEY = 'example/repo#7'
const TOKEN = 'secret-token-value'
const url = (query = ''): UrlState => parseLocation(`?pull=${PULL}${query}`, fakeCore.commitSha)
const fresh = (state: UrlState = url(), token: string | null = TOKEN) => initialState(state, token, [])

const [T, T2, B1, B2, H1, H2, H3] = ['0', '9', '1', '2', 'a', 'b', 'c'].map(sha)

const ONE_TIP: World = {
  snapshot: snapshot([H1, H2]),
  ranges: { [range(T, H1)]: found(B1), [range(T, H2)]: found(B2) },
  rows: [identicalRow('a.txt')],
}

const TWO_TIPS: World = {
  snapshot: snapshot([H1, H2], { earlierTargets: [{ name: 'old-target', tip: T2, leftAt: 1500 }] }),
  ranges: {
    [range(T, H1)]: found(B1, 5),
    [range(T2, H1)]: found(B2, 2),
    [range(T, H2)]: found(B2, 1),
    [range(T2, H2)]: found(B1, 7),
  },
}

type Pull = Extract<PullView, { kind: 'pull' }>
type Named = Extract<ComparisonView, { kind: 'named' }>

function pullOf(view: View): Pull {
  if (view.pull.kind !== 'pull') throw new Error(`the view shows no pull request: ${view.pull.kind}`)
  return view.pull
}

function namedOf(view: View): Named {
  const { comparison } = pullOf(view)
  if (comparison?.kind !== 'named') throw new Error(`the view names no pair: ${comparison?.kind}`)
  return comparison
}

/// The state just before the first request of `kind`, and the request.
function upTo(start: State, world: World, kind: Need['kind'], nth = 1): { state: State; need: Need } {
  let need: Need | null = null
  let seen = 0
  const { state } = drive(start, world, deps, (_, next) => {
    if (next.kind !== kind || ++seen < nth) return
    need = next
    return 'stop'
  })
  if (!need) throw new Error(`no ${kind} request was made`)
  return { state, need }
}

const settled = (start: State, world: World) => drive(start, world, deps).state
const slotOf = (kind: Slot['kind'], key: string): Slot => ({ kind, key })

describe('the start page and a bad address', () => {
  const view = createDeriveView(deps)

  it('shows the start page for no pull, whatever was loaded before (Back to a URL without pull)', () => {
    const loaded = settled(fresh(), ONE_TIP)
    const start = withUrl(loaded, parseLocation('', fakeCore.commitSha))
    expect(view(start)).toEqual({ hasToken: true, recent: [], pull: { kind: 'none' } })
    expect(view(withUrl(loaded, parseLocation(`?commit=${H2}&base=${H1}`, fakeCore.commitSha))).pull).toEqual({ kind: 'none' })
  })

  it('shows an invalid pull as text and nothing loading', () => {
    const state = fresh(parseLocation('?pull=not-a-pr-url', fakeCore.commitSha))
    expect(view(state).pull).toEqual({ kind: 'invalid', text: 'not-a-pr-url' })
    expect(needs(createResolver(deps)(state))).toEqual([])
  })

  it('asks for a token and is not loading without one', () => {
    const state = fresh(url(), null)
    expect(view(state)).toMatchObject({ hasToken: false, pull: { history: { shown: null, fetch: { state: 'needs-token' } }, comparison: null } })
  })
})

describe('a page load, step by step', () => {
  const view = createDeriveView(deps)

  it('draws nothing of the pair before a snapshot, then each part as its own request answers', () => {
    const fetching = upTo(fresh(), ONE_TIP, 'pull')
    const loading = view(started(fetching.state, fetching.need))
    expect(pullOf(loading)).toEqual({
      kind: 'pull',
      pr: { repo: REPO, number: 7 },
      url: PULL,
      history: { shown: null, fetch: { state: 'loading' } },
      comparison: null,
    })

    const first = upTo(fresh(), ONE_TIP, 'version')
    const resolving = view(first.state)
    expect(pullOf(resolving).history).toMatchObject({ fetch: { state: 'done' }, shown: { from: 'network', snapshot: ONE_TIP.snapshot } })
    expect(pullOf(resolving).history.shown?.rows.map(({ row, ...rest }) => ({ sha: row.sha, ...rest }))).toEqual([
      { sha: H1, enabled: true, isNew: false, isOld: true },
      { sha: H2, enabled: true, isNew: true, isOld: false },
    ])
    expect(namedOf(resolving)).toEqual({
      kind: 'named',
      key: `${H2}:${H1}`,
      sides: expect.any(String),
      selection: { new: { sha: H2, row: 1 }, old: { sha: H1, row: 0 } },
      oldChoices: [{ sha: H1, row: 0 }],
      old: { state: 'resolving' },
      new: { state: 'resolving' },
      focus: null,
      view: { shown: 'interdiff', available: ['interdiff', 'new', 'old'] },
      four: null,
      result: { state: 'pending' },
      views: { interdiff: { four: null, result: { state: 'pending' }, full: {} }, new: null, old: null },
      commits: { state: 'pending' },
    })

    const second = upTo(fresh(), ONE_TIP, 'version', 2)
    expect(namedOf(view(second.state))).toMatchObject({
      old: { state: 'resolving' },
      new: { state: 'based', version: { base: B2, head: H2 }, tip: { sha: T, source: 'pr-base' }, ownCommits: 1, behind: 0 },
      four: null,
      result: { state: 'pending' },
      commits: { state: 'pending' },
    })
    expect(namedOf(view(started(second.state, second.need))).commits).toEqual({ state: 'pending' })

    const comparing = upTo(fresh(), ONE_TIP, 'comparison')
    const four = { b1: B1, h1: H1, b2: B2, h2: H2 }
    expect(namedOf(view(comparing.state))).toMatchObject({
      old: { state: 'based', version: { base: B1, head: H1 } },
      four,
      result: { state: 'pending' },
      commits: { state: 'ready', pairs: [{ kind: 'added', new: commit('b') }, { kind: 'dropped', old: commit('a') }] },
    })

    let state = started(comparing.state, comparing.need)
    expect(namedOf(view(state)).result).toEqual({ state: 'loading', listings: 0, partial: null })
    state = comparisonPlanned(comparisonWalked(state, comparing.need.key, 6), comparing.need.key, [planned('a.txt'), planned('b.txt')])
    state = comparisonRow(state, comparing.need.key, 1, identicalRow('b.txt'))
    expect(namedOf(view(state)).result).toEqual({
      state: 'loading',
      listings: 6,
      partial: { planned: [planned('a.txt'), planned('b.txt')], rows: [null, identicalRow('b.txt')] },
    })

    const done = namedOf(view(settled(fresh(), ONE_TIP)))
    expect(done.result).toMatchObject({ state: 'ready', comparison: { commits: four, summary: { rows: 1, verdict: 'equal' } } })
    expect(done.four).toEqual(four)
  })

  it('shows the cached history at once and says where it is from', () => {
    const reading = started(fresh(), slotOf('cached', KEY))
    const cached = cachedRead(reading, KEY, ONE_TIP.snapshot)
    const fetching = started(cached, slotOf('pull', KEY))
    expect(pullOf(view(fetching)).history).toMatchObject({ fetch: { state: 'loading' }, shown: { from: 'cache' } })
    expect(namedOf(view(fetching)).key).toBe(`${H2}:${H1}`)

    const newer = snapshot([H1, H2, H3])
    const fetched = pullSettled(fetching, KEY, { state: 'ready', value: newer })
    expect(pullOf(view(fetched)).history).toMatchObject({ fetch: { state: 'done' }, shown: { from: 'network', snapshot: newer } })
    expect(namedOf(view(fetched)).key).toBe(`${H3}:${H2}`)

    const again = started(dropped(fetched, slotOf('pull', KEY)), slotOf('pull', KEY))
    expect(pullOf(view(again)).history).toMatchObject({ fetch: { state: 'loading' }, shown: { from: 'cache', snapshot: newer } })
  })
})

describe('failures, each in its own place', () => {
  const view = createDeriveView(deps)
  const NETWORK = { kind: 'network' } as const
  const LIMITED = { kind: 'rate-limited', resetAt: 50_000 } as const

  it('a failed fetch leaves the cached history on the page', () => {
    const cached = cachedRead(started(fresh(), slotOf('cached', KEY)), KEY, ONE_TIP.snapshot)
    const failedFetch = pullSettled(started(cached, slotOf('pull', KEY)), KEY, failed(LIMITED, 0))
    expect(pullOf(view(failedFetch)).history).toMatchObject({
      fetch: { state: 'failed', failure: LIMITED, retryAt: 51_000 },
      shown: { from: 'cache', snapshot: ONE_TIP.snapshot },
    })
    const nothing = pullSettled(started(fresh(), slotOf('pull', KEY)), KEY, failed({ kind: 'not-found' }, 0))
    expect(pullOf(view(nothing))).toMatchObject({
      history: { shown: null, fetch: { state: 'failed', failure: { kind: 'not-found' }, retryAt: null } },
      comparison: null,
    })
  })

  it('a failed candidate blocks the comparison and is the version that failed; fails if a base is shown for it', () => {
    const { state, need } = upTo(fresh(), TWO_TIPS, 'range', 4)
    const broken = rangeSettled(started(state, need), need.key, failed(NETWORK, 0))
    expect(namedOf(view(broken))).toMatchObject({
      old: { state: 'failed', failure: NETWORK, retryAt: null },
      new: { state: 'based' },
      four: null,
      result: { state: 'blocked' },
      commits: { state: 'pending' },
    })
  })

  it('a base is not shown while a candidate is unanswered, even if another already gave one ', () => {
    const { state } = upTo(fresh(), TWO_TIPS, 'range', 2)
    expect(namedOf(view(state)).new).toEqual({ state: 'resolving' })
  })

  it('a failed metadata request fails its version and the commit list, with the base known', () => {
    const { state, need } = upTo(fresh(), TWO_TIPS, 'version')
    const asking = started(state, need)
    expect(namedOf(view(asking))).toMatchObject({ new: { state: 'based', version: { base: B2, head: H2 } }, result: { state: 'pending' } })
    const broken = versionSettled(asking, need.key, failed(LIMITED, 0))
    expect(namedOf(view(broken))).toMatchObject({
      new: { state: 'failed', failure: LIMITED, retryAt: 51_000 },
      result: { state: 'blocked' },
      commits: { state: 'failed', failure: LIMITED, retryAt: 51_000 },
    })
  })

  it('the commit list is loading only while a metadata request is in flight with both bases known', () => {
    const { state, need } = upTo(fresh(), TWO_TIPS, 'version', 2)
    expect(namedOf(view(state)).commits).toEqual({ state: 'pending' })
    expect(namedOf(view(started(state, need))).commits).toEqual({ state: 'loading' })
    const first = upTo(fresh(), TWO_TIPS, 'version')
    expect(namedOf(view(started(first.state, first.need))).commits).toEqual({ state: 'pending' })
  })

  it('a failed comparison keeps the rows reported and never reads as finished', () => {
    const { state, need } = upTo(fresh(), ONE_TIP, 'comparison')
    let running = comparisonPlanned(started(state, need), need.key, [planned('a.txt'), planned('b.txt')])
    running = comparisonRow(running, need.key, 0, identicalRow('a.txt'))
    const broken = comparisonFailed(running, need.key, LIMITED, 0)
    expect(namedOf(view(broken)).result).toEqual({
      state: 'failed',
      failure: LIMITED,
      retryAt: 51_000,
      partial: { planned: [planned('a.txt'), planned('b.txt')], rows: [identicalRow('a.txt'), null] },
    })
    expect(namedOf(view(broken))).toMatchObject({ old: { state: 'based' }, new: { state: 'based' }, commits: { state: 'ready' } })
  })

  it('a refusal is a refusal with its reason, not an empty comparison', () => {
    const { state, need } = upTo(fresh(), ONE_TIP, 'comparison')
    const refusal = { kind: 'tree-unknown', at: 'h2', commit: H2, dir: 'src', why: 'failed' } as const
    const refused = comparisonDone(started(state, need), need.key, { kind: 'refused', refusal })
    expect(namedOf(view(refused)).result).toEqual({ state: 'refused', refusal })
  })

  it('a head no tip yields a base for is unavailable, its row disabled, and it stays disabled under another pair', () => {
    const world: World = { snapshot: snapshot([H1, null, H3, H2]), ranges: ONE_TIP.ranges }
    const gone = settled(fresh(url(`&commit=${H2}&base=${H3}`)), world)
    expect(namedOf(view(gone))).toMatchObject({
      old: { state: 'unavailable' },
      new: { state: 'based' },
      four: null,
      result: { state: 'blocked' },
      commits: { state: 'pending' },
    })
    const enabled = (state: State) => pullOf(view(state)).history.shown?.rows.map((row) => row.enabled)
    expect(enabled(gone)).toEqual([true, false, false, true])

    const other = settled(withUrl(gone, url(`&commit=${H2}&base=${H1}`)), world)
    expect(enabled(other)).toEqual([true, false, false, true])
    expect(namedOf(view(other)).oldChoices).toEqual([{ sha: H1, row: 0 }])
    expect(namedOf(view(other)).result.state).toBe('ready')

    const unasked = settled(fresh(url(`&commit=${H2}&base=${H1}`)), world)
    expect(enabled(unasked)).toEqual([true, false, true, true])
  })
})

describe('the pair', () => {
  const view = createDeriveView(deps)

  it('old none: the empty version at the new base, the same four commits the comparison ran on', () => {
    const before = upTo(fresh(url('&base=none')), ONE_TIP, 'version')
    expect(namedOf(view(before.state))).toMatchObject({ key: `${H2}:none`, old: { state: 'empty', at: null }, four: null })
    const done = namedOf(view(settled(fresh(url('&base=none')), ONE_TIP)))
    const four = { b1: B2, h1: B2, b2: B2, h2: H2 }
    expect(done).toMatchObject({
      selection: { new: { sha: H2, row: 1 }, old: 'none' },
      old: { state: 'empty', at: B2 },
      four,
      result: { state: 'ready', comparison: { commits: four } },
      commits: { state: 'ready', pairs: [{ kind: 'added', new: commit('b') }] },
    })
  })

  it('an invalid head names no pair and compares nothing; the history is still drawn', () => {
    const state = settled(fresh(url('&commit=abc1234')), ONE_TIP)
    const pull = pullOf(view(state))
    expect(pull.comparison).toEqual({ kind: 'unnamed', param: 'commit', text: 'abc1234' })
    expect(pull.history.shown?.rows.map((row) => [row.enabled, row.isNew, row.isOld])).toEqual([[true, false, false], [true, false, false]])
    expect(pullOf(view(settled(fresh(url(`&commit=${H2}&base=main`)), ONE_TIP))).comparison).toEqual({ kind: 'unnamed', param: 'base', text: 'main' })
  })

  it('a named SHA outside the push history is shown as named, with no row, and offered as the old head', () => {
    const world: World = { ...ONE_TIP, ranges: { ...ONE_TIP.ranges, [range(T, H3)]: found(B1, 2) } }
    const named = namedOf(view(settled(fresh(url(`&commit=${H2}&base=${H3}`)), world)))
    expect(named).toMatchObject({
      key: `${H2}:${H3}`,
      selection: { new: { sha: H2, row: 1 }, old: { sha: H3, row: null } },
      oldChoices: [{ sha: H1, row: 0 }, { sha: H3, row: null }],
      old: { state: 'based', version: { base: B1, head: H3 }, ownCommits: 2 },
      four: { b1: B1, h1: H3, b2: B2, h2: H2 },
    })
  })

  it('marks every row of a head that occurs twice, and offers each other head once, at its last row', () => {
    const world: World = { snapshot: snapshot([H1, H2, H1, H3, null, H2]), ranges: { ...ONE_TIP.ranges, [range(T, H3)]: found(B1) } }
    const state = settled(fresh(), world)
    expect(namedOf(view(state))).toMatchObject({
      selection: { new: { sha: H2, row: 5 }, old: { sha: H3, row: 3 } },
      oldChoices: [{ sha: H1, row: 2 }, { sha: H3, row: 3 }],
    })
    expect(pullOf(view(state)).history.shown?.rows.map((row) => `${row.isNew ? 'new' : ''}${row.isOld ? 'old' : ''}`)).toEqual([
      '', 'new', '', 'old', '', 'new',
    ])
  })

  it('exempt blobs name another comparison: the result before "load anyway" is not shown after it', () => {
    const before = settled(fresh(), ONE_TIP)
    expect(namedOf(view(before)).result.state).toBe('ready')
    expect(namedOf(view(withExempt(before, [oid('f')]))).result).toEqual({ state: 'pending' })
  })
})

// ---------------------------------------------------------------------------
// One commit compared alone
//
//   B1 - 3 - 6 - a(H1)      old version: 3, 6, a
//   B2 - 4 - 5 - b(H2)      new version: 4 is 3 rebased, 5 is new, b is a rebased
//
// The commit list: 3 with 4, 5 added, a with b, 6 dropped.

const [O1, O2, N1, N2] = ['3', '6', '4', '5'].map(sha)
const STACK: World = {
  snapshot: snapshot([H1, H2]),
  ranges: { [range(T, H1)]: found(B1, 3), [range(T, H2)]: found(B2, 3) },
  rows: [identicalRow('a.txt')],
  commits: {
    [H1]: [commit('3', '1'), commit('6', '3'), commit('a', '6')],
    [H2]: [rebased(commit('3', '1'), '4', '2'), commit('5', '4'), rebased(commit('a', '6'), 'b', '5')],
  },
}
const pairUrl = url(`&commit=${H2}&base=${H1}`)
const focusUrl = (only: string, onlyOld?: string) =>
  url(`&commit=${H2}&base=${H1}&only=${only}${onlyOld === undefined ? '' : `&onlyold=${onlyOld}`}`)

/// The state just before the request for `slot` is made.
function before(start: State, world: World, slot: string): { state: State; need: Need } {
  let need: Need | null = null
  const { state } = drive(start, world, deps, (_, next) => {
    if (slotId(next) !== slot) return
    need = next
    return 'stop'
  })
  if (!need) throw new Error(`${slot} was not requested`)
  return { state, need }
}

// No tip yields a base for one of the heads.
const OLD_GONE: World = { ...STACK, ranges: { [range(T, H2)]: found(B2, 3) } }
const NEW_GONE: World = { ...STACK, ranges: { [range(T, H1)]: found(B1, 3) } }

describe('a focus', () => {
  const view = createDeriveView(deps)
  const LIMITED = { kind: 'rate-limited', resetAt: 50_000 } as const

  it('shows the comparison of the two commits under the header and the commit list of the whole versions', () => {
    const whole = namedOf(view(settled(fresh(pairUrl), STACK)))
    const focused = namedOf(view(settled(fresh(focusUrl(N1, O1)), STACK)))
    const four = { b1: B1, h1: O1, b2: B2, h2: N1 }
    expect(focused.focus).toEqual({ state: 'ready', new: STACK.commits![H2][0], old: STACK.commits![H1][0] })
    expect(focused.four).toEqual(four)
    expect(focused.result).toMatchObject({ state: 'ready', comparison: { commits: four } })
    expect(whole.focus).toBeNull()
    expect(whole.four).toEqual({ b1: B1, h1: H1, b2: B2, h2: H2 })
    for (const part of ['key', 'selection', 'oldChoices', 'old', 'new', 'commits'] as const) {
      expect(focused[part], part).toEqual(whole[part])
    }
  })

  it('without an old commit shows the commit against the empty version at its parent', () => {
    const focused = namedOf(view(settled(fresh(focusUrl(N2)), STACK)))
    const four = { b1: N1, h1: N1, b2: N1, h2: N2 }
    expect(focused).toMatchObject({
      focus: { state: 'ready', new: { sha: N2 }, old: null },
      four,
      result: { state: 'ready', comparison: { commits: four } },
      old: { state: 'based', version: { base: B1, head: H1 } },
    })
  })

  it('is pending with a pending result while the lists load, then while the commits\' own metadata load', () => {
    const lists = before(fresh(focusUrl(N1, O1)), STACK, `version ${rangeKey(REPO, T, H1)}`)
    expect(namedOf(view(lists.state))).toMatchObject({ focus: { state: 'pending' }, four: null, result: { state: 'pending' } })
    expect(namedOf(view(started(lists.state, lists.need)))).toMatchObject({ focus: { state: 'pending' }, result: { state: 'pending' } })

    const metas = before(fresh(focusUrl(N1, O1)), STACK, `version ${rangeKey(REPO, B2, N1)}`)
    const four = { b1: B1, h1: O1, b2: B2, h2: N1 }
    expect(namedOf(view(metas.state))).toMatchObject({ focus: { state: 'ready' }, four, result: { state: 'pending' } })
    expect(namedOf(view(started(metas.state, metas.need)))).toMatchObject({ four, result: { state: 'pending' } })
  })

  it('unusable: says which parameter and why, compares nothing, and still shows the versions and their commits', () => {
    const cases: [UrlState, object][] = [
      [focusUrl('abc', O1), { param: 'only', text: 'abc', why: 'not-a-sha' }],
      [focusUrl(O1), { param: 'only', text: O1, why: 'not-in-version' }],
      [focusUrl(N1, N2), { param: 'onlyold', text: N2, why: 'not-in-version' }],
    ]
    for (const [address, why] of cases) {
      const state = settled(fresh(address), STACK)
      expect(namedOf(view(state))).toMatchObject({
        focus: { state: 'unusable', ...why },
        four: null,
        result: { state: 'blocked' },
        old: { state: 'based' },
        new: { state: 'based' },
        commits: { state: 'ready' },
      })
      expect([...state.comparisons.keys()]).not.toContain(`example/repo@${B1},${H1},${B2},${H2}`)
    }
    const early = before(fresh(focusUrl('abc', O1)), STACK, `version ${rangeKey(REPO, T, H2)}`)
    expect(namedOf(view(early.state))).toMatchObject({ focus: { state: 'unusable', why: 'not-a-sha' }, result: { state: 'blocked' } })
  })

  it('a version that failed or is unavailable blocks the focus that reads it; its own side says why', () => {
    const { state, need } = before(fresh(focusUrl(N1, O1)), STACK, `version ${rangeKey(REPO, T, H1)}`)
    const broken = versionSettled(started(state, need), need.key, failed({ kind: 'network' }, 0))
    expect(namedOf(view(broken))).toMatchObject({ focus: { state: 'pending' }, old: { state: 'failed' }, result: { state: 'blocked' } })
    const gone = settled(fresh(focusUrl(N1, O1)), OLD_GONE)
    expect(namedOf(view(gone))).toMatchObject({ old: { state: 'unavailable' }, result: { state: 'blocked' }, four: null })
    // `only` is a commit of the new version, with or without `onlyold`.
    for (const address of [focusUrl(N2), focusUrl(N1, O1)]) {
      expect(namedOf(view(settled(fresh(address), NEW_GONE)))).toMatchObject({
        new: { state: 'unavailable' },
        focus: { state: 'pending' },
        result: { state: 'blocked' },
        four: null,
      })
    }
  })

  it('a commit compared alone reads nothing of the old version: it is shown whatever became of that version, and never hidden once compared', () => {
    const four = { b1: N1, h1: N1, b2: N1, h2: N2 }
    const shown = { focus: { state: 'ready', old: null }, four, result: { state: 'ready', comparison: { commits: four } } }
    const gone = settled(fresh(focusUrl(N2)), OLD_GONE)
    expect(namedOf(view(gone))).toMatchObject({ old: { state: 'unavailable' }, ...shown })
    expect([...gone.comparisons.keys()]).toEqual([`example/repo@${N1},${N1},${N1},${N2}`])

    const { state, need } = before(fresh(focusUrl(N2)), STACK, `version ${rangeKey(REPO, T, H1)}`)
    const failedOld = versionSettled(started(state, need), need.key, failed({ kind: 'network' }, 0))
    expect(namedOf(view(settled(failedOld, STACK)))).toMatchObject({ old: { state: 'failed' }, ...shown })

    // The old version has stopped and the new one is not known yet: the comparison still comes.
    const early = before(fresh(focusUrl(N2)), OLD_GONE, `version ${rangeKey(REPO, T, H2)}`)
    const asking = started(early.state, early.need)
    const oldNeed = needs(createResolver(deps)(asking)).find((other) => slotId(other) === `version ${rangeKey(REPO, T, H1)}`)!
    const waiting = answer(asking, oldNeed, OLD_GONE)
    expect(namedOf(view(waiting))).toMatchObject({
      old: { state: 'unavailable' },
      new: { state: 'resolving' },
      focus: { state: 'pending' },
      result: { state: 'pending' },
    })
  })

  it('a focused commit whose metadata failed fails the result with that failure, and the versions stay based', () => {
    const { state, need } = before(fresh(focusUrl(N1, O1)), STACK, `version ${rangeKey(REPO, B1, O1)}`)
    const limited = versionSettled(started(state, need), need.key, failed(LIMITED, 0))
    expect(namedOf(view(limited))).toMatchObject({
      old: { state: 'based' },
      new: { state: 'based' },
      result: { state: 'failed', failure: LIMITED, retryAt: 51_000, partial: null },
    })
    const gone = versionSettled(started(state, need), need.key, { state: 'ready', value: { kind: 'not-found' } })
    expect(namedOf(view(gone)).result).toMatchObject({ state: 'failed', failure: { kind: 'not-found' } })
  })

  it('select one comparison, then another, then answer the first: the view is the same object as before the answer', () => {
    const alone = `example/repo@${N1},${N1},${N1},${N2}`
    const cases: [UrlState, string, UrlState[]][] = [
      [focusUrl(N2), `version ${rangeKey(REPO, N1, N2)}`, [focusUrl(N1, O1), focusUrl(H2, H1), pairUrl]],
      [focusUrl(N2), `comparison ${alone}`, [focusUrl(N1, O1), focusUrl(H2, H1), pairUrl]],
      [pairUrl, `comparison example/repo@${B1},${H1},${B2},${H2}`, [focusUrl(N1, O1), focusUrl(N2), focusUrl('abc')]],
    ]
    for (const [first, slot, places] of cases) {
      for (const there of places) {
        for (const abort of [true, false]) {
          const derive = createDeriveView(deps)
          const { state, need } = before(fresh(first), STACK, slot)
          const running = started(state, need)
          derive(running)
          const moved = settled(withUrl(abort ? dropped(running, need) : running, there), STACK)
          const shown = derive(moved)
          expect(derive(answer(moved, need, STACK)), `${slot}, aborted: ${abort}`).toBe(shown)
        }
      }
    }
  })
})

describe('a view', () => {
  const view = createDeriveView(deps)
  const PAIR = `&commit=${H2}&base=${H1}`
  const BOTH = `${PAIR}&only=${N1}&onlyold=${O1}`
  const fourOf = ([b1, h1, b2, h2]: readonly string[]) => ({ b1, h1, b2, h2 })

  it('shows the four commits its comparison ran on; under old, b2 and h2 are commits of the old side', () => {
    const cases: [string, string, readonly string[]][] = [
      [PAIR, 'interdiff', [B1, H1, B2, H2]],
      [`${PAIR}&view=new`, 'new', [B2, B2, B2, H2]],
      [`${PAIR}&view=old`, 'old', [B1, B1, B1, H1]],
      [BOTH, 'interdiff', [B1, O1, B2, N1]],
      [`${BOTH}&view=new`, 'new', [B2, B2, B2, N1]],
      [`${BOTH}&view=old`, 'old', [B1, B1, B1, O1]],
      // The only view there is, whatever the URL asks for.
      [`&commit=${H2}&base=none&view=old`, 'new', [B2, B2, B2, H2]],
      [`${PAIR}&only=${N2}&view=old`, 'new', [N1, N1, N1, N2]],
      [`${PAIR}&onlyold=${O2}`, 'old', [O1, O1, O1, O2]],
    ]
    for (const [query, shown, commits] of cases) {
      const named = namedOf(view(settled(fresh(url(query)), STACK)))
      expect(named.view.shown, query).toBe(shown)
      expect(named.four, query).toEqual(fourOf(commits))
      expect(named.result, query).toMatchObject({ state: 'ready', comparison: { commits: fourOf(commits) } })
    }
  })

  it('a commit only the old version has is a focus without a new commit', () => {
    const named = namedOf(view(settled(fresh(url(`${PAIR}&onlyold=${O2}`)), STACK)))
    expect(named.focus).toEqual({ state: 'ready', new: null, old: STACK.commits![H1][1] })
    expect(named.view).toEqual({ shown: 'old', available: ['old'] })
  })

  it('is blocked by a version that stopped only when it reads that side; fails if one side keeps the other off the page', () => {
    const ready = { state: 'ready' }
    const blocked = { state: 'blocked' }
    const cases: [World, string, object][] = [
      [OLD_GONE, PAIR, blocked],
      [OLD_GONE, `${PAIR}&view=new`, ready],
      [OLD_GONE, `${PAIR}&view=old`, blocked],
      [NEW_GONE, `${PAIR}&view=new`, blocked],
      [NEW_GONE, `${PAIR}&view=old`, ready],
      [OLD_GONE, BOTH, blocked],
      [OLD_GONE, `${BOTH}&view=new`, ready],
      [OLD_GONE, `${BOTH}&view=old`, blocked],
      [NEW_GONE, `${BOTH}&view=old`, ready],
      [NEW_GONE, `${PAIR}&onlyold=${O2}`, ready],
      [OLD_GONE, `${PAIR}&onlyold=${O2}`, blocked],
    ]
    for (const [world, query, result] of cases) {
      const named = namedOf(view(settled(fresh(url(query)), world)))
      expect(named.result, query).toMatchObject(result)
      expect(named.four === null, query).toBe(result === blocked)
      expect(world === OLD_GONE ? named.old : named.new, query).toEqual({ state: 'unavailable' })
    }
  })

  it('a focus waits for the commits its view reads and for no other: it is ready without the commit of a side that never lists; fails if a diff is drawn under a focus still pending', () => {
    const [newCommit, oldCommit] = [STACK.commits![H2][0], STACK.commits![H1][0]]
    const cases: [World, string, FocusView][] = [
      [OLD_GONE, `${BOTH}&view=new`, { state: 'ready', new: newCommit, old: null }],
      [NEW_GONE, `${BOTH}&view=old`, { state: 'ready', new: null, old: oldCommit }],
      [OLD_GONE, BOTH, { state: 'pending' }],
      [OLD_GONE, `${BOTH}&view=old`, { state: 'pending' }],
      [STACK, `${BOTH}&view=new`, { state: 'ready', new: newCommit, old: oldCommit }],
    ]
    for (const [world, query, focus] of cases) {
      const named = namedOf(view(settled(fresh(url(query)), world)))
      expect(named.focus, query).toEqual(focus)
      expect(named.result.state, query).toBe(focus.state === 'ready' ? 'ready' : 'blocked')
      expect(named.view.available, query).toEqual(['interdiff', 'new', 'old'])
    }
  })

  it('does not wait for the side it does not read: the new view is compared while the old head has no base yet', () => {
    const { state, need } = before(fresh(url(`${PAIR}&view=new`)), STACK, `version ${rangeKey(REPO, T, H1)}`)
    const four = fourOf([B2, B2, B2, H2])
    expect(namedOf(view(state))).toMatchObject({ old: { state: 'resolving' }, four, result: { state: 'pending' } })
    const comparing = settled(started(state, need), STACK)
    expect(namedOf(view(comparing))).toMatchObject({ old: { state: 'resolving' }, four, result: { state: 'ready' } })
    expect(namedOf(view(comparing)).commits).toEqual({ state: 'pending' })
  })

  it('changes the files and nothing else: the versions, the focus, the commit list and its checks are the same objects under every view', () => {
    for (const query of [PAIR, BOTH]) {
      const urls = ['', '&view=new', '&view=old'].map((switched) => url(query + switched))
      const state = urls.reduce((known, address) => settled(withUrl(known, address), STACK), fresh(urls[0]))
      const [interdiff, ...others] = urls.map((address) => namedOf(view(withUrl(state, address))))
      for (const other of others) {
        expect(other.result.state).toBe('ready')
        expect(other.four).not.toEqual(interdiff.four)
        for (const part of ['key', 'selection', 'oldChoices', 'old', 'new', 'focus', 'commits'] as const) {
          expect(other[part], part).toBe(interdiff[part])
        }
        expect(other.view.available, 'available').toEqual(interdiff.view.available)
      }
    }
  })
})

describe('views asked for by a file of the list', () => {
  const view = createDeriveView(deps)
  const resolve = createResolver(deps)
  const PAIR = `&commit=${H2}&base=${H1}`
  const fourOf = ([b1, h1, b2, h2]: readonly string[]) => ({ b1, h1, b2, h2 })
  const ask = (state: State, ...views: ViewName[]) =>
    views.reduce((next, name) => {
      const resolution = resolve(next)
      if (resolution.kind !== 'pull' || resolution.pair?.kind !== 'named') throw new Error('the URL names no pair')
      return withViewAsked(next, resolution.pair.sides, name)
    }, state)
  // The state once the pair is named, before its first request for a version, with `views` asked for.
  const asking = (query: string, world: World, ...views: ViewName[]) => ask(upTo(fresh(url(query)), world, 'version').state, ...views)

  it('gives the view shown as `four` and `result` themselves, one asked for as its own comparison, and null for any other', () => {
    const shown = settled(fresh(url(PAIR)), STACK)
    const plain = namedOf(view(shown))
    expect(plain.views.interdiff?.four).toBe(plain.four)
    expect(plain.views.interdiff?.result).toBe(plain.result)
    expect([plain.views.new, plain.views.old]).toEqual([null, null])

    const asked = namedOf(view(settled(ask(shown, 'new'), STACK)))
    expect(asked.views.new).toMatchObject({
      four: fourOf([B2, B2, B2, H2]),
      result: { state: 'ready', comparison: { commits: fourOf([B2, B2, B2, H2]) } },
    })
    expect(asked.views.old).toBeNull()
    expect(asked.result).toBe(plain.result)

    // base=none has only the new view: asking for the others gives nothing.
    const none = namedOf(view(settled(asking(`&commit=${H2}&base=none`, STACK, 'interdiff', 'old'), STACK)))
    expect([none.views.interdiff, none.views.old]).toEqual([null, null])
  })

  it('a view asked for and the same view chosen on the title line later are the same objects', () => {
    const state = settled(asking(PAIR, STACK, 'new'), STACK)
    const asked = namedOf(view(state)).views.new
    const chosen = namedOf(view(withUrl(state, url(`${PAIR}&view=new`))))
    expect(chosen.views.new).toBe(asked)
    expect(chosen.result).toBe(asked?.result)
    expect(chosen.four).toBe(asked?.four)
  })

  it('says how far a view asked for has got, on its own, and leaves the view shown as it is', () => {
    const wanted = `comparison example/repo@${B1},${B1},${B1},${H1}`
    const { state, need } = before(asking(`${PAIR}&view=new`, STACK, 'old'), STACK, wanted)
    const shown = namedOf(view(state)).result
    expect(shown.state).toBe('ready')
    expect(namedOf(view(state)).views.old).toEqual({ four: fourOf([B1, B1, B1, H1]), result: { state: 'pending' }, full: {} })
    const running = started(state, need)
    expect(namedOf(view(running)).views.old?.result).toEqual({ state: 'loading', listings: 0, partial: null })
    const broken = comparisonFailed(running, need.key, { kind: 'network' }, 0)
    expect(namedOf(view(broken)).views.old?.result).toMatchObject({ state: 'failed', failure: { kind: 'network' } })
    const refusal = { kind: 'tree-unknown', at: 'b1', commit: B1, dir: '', why: 'missing' } as const
    const refused = comparisonDone(running, need.key, { kind: 'refused', refusal })
    expect(namedOf(view(refused)).views.old?.result.state).toBe('refused')
    for (const other of [running, broken, refused]) expect(namedOf(view(other)).result, 'shown').toBe(shown)
  })

  it('is blocked when it reads a side that stopped, and pending until the sides it reads are known', () => {
    const gone = namedOf(view(settled(asking(`${PAIR}&view=new`, OLD_GONE, 'old', 'interdiff'), OLD_GONE)))
    expect(gone.result.state).toBe('ready')
    expect(gone.views.old).toEqual({ four: null, result: { state: 'blocked' }, full: {} })
    expect(gone.views.interdiff).toEqual({ four: null, result: { state: 'blocked' }, full: {} })

    const early = before(asking(PAIR, STACK, 'old'), STACK, `version ${rangeKey(REPO, T, H1)}`).state
    expect(namedOf(view(early)).views.old).toEqual({ four: null, result: { state: 'pending' }, full: {} })
  })

  it('names the sides by one string whatever the view and however far they loaded, and by another for another pair or focus', () => {
    const N4 = sha('4')
    const O3 = sha('3')
    const sidesAt = (query: string) => {
      const early = namedOf(view(upTo(fresh(url(query)), STACK, 'version').state)).sides
      const done = namedOf(view(settled(fresh(url(query)), STACK))).sides
      expect(done, query).toBe(early)
      return done
    }
    const distinct = [PAIR, `&commit=${H2}&base=none`, `${PAIR}&only=${N4}`, `${PAIR}&onlyold=${O3}`, `${PAIR}&only=${N4}&onlyold=${O3}`]
    for (const query of distinct) {
      for (const shown of ['new', 'old']) expect(sidesAt(`${query}&view=${shown}`), `${query} ${shown}`).toBe(sidesAt(query))
    }
    expect(new Set(distinct.map(sidesAt)).size).toBe(distinct.length)
  })
})

describe('rows asked for in full', () => {
  const view = createDeriveView(deps)
  const WHOLE = `example/repo@${B1},${H1},${B2},${H2}`
  const NEW_VIEW = `example/repo@${B2},${B2},${B2},${H2}`
  const askRow = (state: State, name: ViewName, key: string) => withRowAsked(state, namedOf(view(state)).sides, name, key)
  const fullOf = (state: State, name: ViewName) => namedOf(view(state)).views[name]?.full
  const LOADING = { state: 'loading' }

  it('says what the request under its own comparison and row says, under its own view, and nothing of a row nobody asked for', () => {
    let state = settled(withUrl(settled(fresh(pairUrl), STACK), url(`&commit=${H2}&base=${H1}&view=new`)), STACK)
    state = askRow(askRow(withUrl(state, pairUrl), 'interdiff', 'a.txt'), 'new', 'a.txt')
    state = withViewAsked(state, namedOf(view(state)).sides, 'new')
    expect(fullOf(state, 'interdiff')).toEqual({ 'a.txt': LOADING })
    expect(fullOf(state, 'new')).toEqual({ 'a.txt': LOADING })
    expect(fullOf(state, 'old')).toBeUndefined()

    const [mine, theirs] = [{ ...identicalRow('a.txt'), by: 'merge' } as const, identicalRow('a.txt')]
    const own = fullRowKey(WHOLE, 'a.txt')
    const other = fullRowKey(NEW_VIEW, 'a.txt')
    const running = started(started(state, slotOf('full', own)), slotOf('full', other))
    expect(fullOf(running, 'interdiff')).toEqual({ 'a.txt': LOADING })
    const late = fullRowSettled(running, other, { state: 'ready', value: theirs })
    expect(fullOf(late, 'interdiff')).toBe(fullOf(running, 'interdiff'))
    const done = fullRowSettled(late, own, { state: 'ready', value: mine })
    expect(fullOf(done, 'interdiff')?.['a.txt']).toEqual({ state: 'ready', row: mine })
    expect(fullOf(done, 'new')?.['a.txt']).toEqual({ state: 'ready', row: theirs })
    const broken = fullRowSettled(running, own, failed({ kind: 'network' }, 0))
    expect(fullOf(broken, 'interdiff')).toEqual({ 'a.txt': { state: 'failed', failure: { kind: 'network' }, retryAt: null } })
  })

  it('follows its comparison until that has the row: loading while it runs, its failure, and no row once it ended without one', () => {
    const shown = settled(fresh(pairUrl), STACK)
    const asked = askRow(askRow(shown, 'interdiff', 'a.txt'), 'interdiff', 'gone.txt')
    expect(fullOf(asked, 'interdiff')?.['gone.txt']).toEqual({ state: 'ready', row: null })

    // "Load anyway" names another comparison: the row read in full under the first is not shown.
    const read = settled(asked, STACK)
    expect(fullOf(read, 'interdiff')?.['a.txt']).toMatchObject({ state: 'ready', row: { key: 'a.txt' } })
    const { state, need } = before(withExempt(read, [oid('e')]), STACK, `comparison ${WHOLE}+${oid('e')}`)
    expect(fullOf(state, 'interdiff')).toEqual({ 'a.txt': LOADING, 'gone.txt': LOADING })
    const broken = comparisonFailed(started(state, need), need.key, { kind: 'network' }, 0)
    expect(fullOf(broken, 'interdiff')?.['a.txt']).toEqual({ state: 'failed', failure: { kind: 'network' }, retryAt: null })
    const refusal = { kind: 'tree-unknown', at: 'h2', commit: H2, dir: '', why: 'failed' } as const
    const refused = comparisonDone(started(state, need), need.key, { kind: 'refused', refusal })
    expect(fullOf(refused, 'interdiff')?.['a.txt']).toEqual({ state: 'ready', row: null })
  })
})

function checksOf(view: View): readonly CommitCheck[] {
  const { commits } = namedOf(view)
  if (commits.state !== 'ready') throw new Error(`the commit list is ${commits.state}`)
  expect(commits.checks).toHaveLength(commits.pairs.length)
  return commits.checks
}

describe('commit checks', () => {
  const view = createDeriveView(deps)
  const first = `example/repo@${B1},${O1},${B2},${N1}`
  const last = `example/repo@${O2},${H1},${N2},${H2}`
  const NONE = { state: 'none' }
  const LOADING = { state: 'loading' }
  const summaryOf = (four: readonly [string, string, string, string]) => {
    const [b1, h1, b2, h2] = four.map((digit) => sha(digit))
    return comparison({ b1, h1, b2, h2 }, STACK.rows!).summary
  }

  it('says of each line what its two commits compared alone give; none where there is nothing to compare', () => {
    const waiting = before(fresh(pairUrl), STACK, `version ${rangeKey(REPO, B2, N1)}`)
    expect(checksOf(view(waiting.state))).toEqual([LOADING, NONE, LOADING, NONE])

    const done = checksOf(view(settled(fresh(pairUrl), STACK)))
    expect(done).toEqual([
      { state: 'ready', summary: summaryOf(['1', '3', '2', '4']) },
      NONE,
      { state: 'ready', summary: summaryOf(['6', 'a', '5', 'b']) },
      NONE,
    ])
  })

  it('a check that failed or was refused says so on its own line and leaves the result and the other lines alone', () => {
    const { state, need } = before(fresh(pairUrl), STACK, `comparison ${first}`)
    const running = started(state, need)
    const whole = namedOf(view(running)).result
    expect(whole.state).toBe('ready')
    expect(checksOf(view(running))).toEqual([LOADING, NONE, LOADING, NONE])

    const broken = settled(comparisonFailed(running, need.key, { kind: 'network' }, 0), STACK)
    expect(checksOf(view(broken))).toEqual([{ state: 'failed', failure: { kind: 'network' } }, NONE, { state: 'ready', summary: summaryOf(['6', 'a', '5', 'b']) }, NONE])
    expect(namedOf(view(broken)).result).toBe(whole)

    const refusal = { kind: 'tree-unknown', at: 'h2', commit: N1, dir: '', why: 'failed' } as const
    const refused = comparisonDone(running, need.key, { kind: 'refused', refusal })
    expect(checksOf(view(refused))[0]).toEqual({ state: 'refused' })

    const meta = before(fresh(pairUrl), STACK, `version ${rangeKey(REPO, B1, O1)}`)
    const unread = versionSettled(started(meta.state, meta.need), meta.need.key, failed({ kind: 'http', status: 502 }, 0))
    expect(checksOf(view(settled(unread, STACK)))[0]).toEqual({ state: 'failed', failure: { kind: 'http', status: 502 } })
  })

  it('counts the older commits each version does not list, from its metadata', () => {
    const state = settled(fresh(pairUrl), STACK)
    const listed = namedOf(view(state)).commits
    expect(listed).toMatchObject({ state: 'ready', unlisted: { old: 0, new: 0 } })
    const key = rangeKey(REPO, T, H2)
    const whole = state.versions.get(key)
    if (whole?.state !== 'ready' || whole.value.kind !== 'found') throw new Error('the new version has no metadata')
    const cut = { ...whole.value, meta: { ...whole.value.meta, olderCommits: 300 } }
    const slot = slotOf('version', key)
    const after = versionSettled(started(dropped(state, slot), slot), key, { state: 'ready', value: cut })
    expect(namedOf(view(after)).commits).toMatchObject({ state: 'ready', unlisted: { old: 0, new: 300 } })
  })

  it('a focus and its line show one result: a checked line is ready when focused, and a focus fills its line', () => {
    const checked = settled(fresh(pairUrl), STACK)
    const focused = withUrl(checked, focusUrl(N1, O1))
    const result = namedOf(view(focused)).result
    if (result.state !== 'ready') throw new Error(`the result is ${result.state}`)
    expect(result.comparison.summary).toEqual(summaryOf(['1', '3', '2', '4']))
    expect(checksOf(view(focused))[0]).toEqual({ state: 'ready', summary: result.comparison.summary })
    expect(drive(focused, STACK, deps).made).toEqual([])

    const { state, need } = before(fresh(focusUrl(H2, H1)), STACK, `comparison ${last}`)
    expect(checksOf(view(state))[2]).toEqual(LOADING)
    expect(checksOf(view(answer(state, need, STACK)))[2]).toEqual({ state: 'ready', summary: summaryOf(['6', 'a', '5', 'b']) })
  })

  it(`a list of more than ${MAX_UNASKED_CHECKS} lines is not asked until the reviewer asks; a line that was focused shows what it found`, () => {
    const count = MAX_UNASKED_CHECKS + 1
    const long: World = {
      snapshot: snapshot([H1, H2]),
      ranges: { [range(T, H1)]: found(B1, count), [range(T, H2)]: found(B2, count) },
      commits: { [H1]: commitRow(count, 0x1000, B1, H1), [H2]: commitRow(count, 0x2000, B2, H2) },
    }
    const state = settled(fresh(pairUrl), long)
    expect(checksOf(view(state))).toEqual(Array.from({ length: count }, () => ({ state: 'not-asked' })))
    expect(extraNeeds(createResolver(deps)(state))).toEqual([])

    const [oldCommit, newCommit] = [long.commits![H1][4], long.commits![H2][4]]
    const focused = settled(withUrl(state, focusUrl(newCommit.sha, oldCommit.sha)), long)
    const shown = checksOf(view(focused))
    expect(shown[4].state).toBe('ready')
    expect(shown.filter((check) => check.state === 'not-asked')).toHaveLength(count - 1)

    const key = `example/repo@${B1},${H1},${B2},${H2}`
    const asked = withChecksAsked(withUrl(focused, pairUrl), key)
    expect(checksOf(view(asked)).map((check) => check.state)).toEqual(Array.from({ length: count }, (_, i) => (i === 4 ? 'ready' : 'loading')))
    expect(checksOf(view(settled(asked, long))).every((check) => check.state === 'ready')).toBe(true)
  })

  it('keeps the checks the same object while only the result changes, and changes them when a check ends', () => {
    const derive = createDeriveView(deps)
    const { state, need } = before(fresh(pairUrl), STACK, `comparison ${first}`)
    const running = started(state, need)
    const shown = namedOf(derive(running))
    const walked = namedOf(derive(comparisonWalked(running, need.key, 3)))
    expect(walked.commits).toBe(shown.commits)
    const ended = namedOf(derive(answer(running, need, STACK)))
    expect(ended.commits).not.toBe(shown.commits)
    expect(ended.result).toBe(shown.result)
    expect(ended.commits.state === 'ready' && shown.commits.state === 'ready' && ended.commits.pairs).toBe(
      shown.commits.state === 'ready' && shown.commits.pairs,
    )
  })
})

describe('a late response', () => {
  const pairA = url(`&commit=${H2}&base=${H1}`)
  const pairB = url(`&commit=${H1}&base=none`)

  it('select A, then B, then answer A: the view is the same object as before the answer', () => {
    for (const kind of ['version', 'comparison'] as const) {
      for (const abort of [true, false]) {
        const view = createDeriveView(deps)
        const { state, need } = upTo(fresh(pairA), ONE_TIP, kind)
        const running = started(state, need)
        view(running)
        const atB = settled(withUrl(abort ? dropped(running, need) : running, pairB), ONE_TIP)
        const before = view(atB)
        const late = answer(atB, need, ONE_TIP)
        expect(view(late), `${kind}, aborted: ${abort}`).toBe(before)
        expect(namedOf(view(late)).key).toBe(`${H1}:none`)
      }
    }
  })

  it('a pull request fetched late for another URL is not drawn under this one', () => {
    const view = createDeriveView(deps)
    const other = parseLocation('?pull=https://github.com/example/other/pull/9', fakeCore.commitSha)
    const atOther = started(fresh(other), slotOf('pull', 'example/other#9'))
    const atA = settled(withUrl(atOther, pairA), ONE_TIP)
    const before = view(atA)
    const late = pullSettled(atA, 'example/other#9', { state: 'ready', value: snapshot([H3]) })
    expect(view(late)).toBe(before)
    expect(pullOf(view(withUrl(late, other))).history.shown?.snapshot.headRefOid).toBe(H3)
  })

  it('any walk of selections, answers, failures and aborts: what is shown belongs to the URL, and loading is a request in flight', () => {
    const world: World = {
      snapshot: snapshot([H1, H3, H2], { earlierTargets: [{ name: 'old-target', tip: T2, leftAt: 1500 }] }),
      ranges: {
        ...TWO_TIPS.ranges,
        [range(T, H3)]: found(B1, 3),
        [range(T2, H3)]: found(T2, 3),
        [range(T, T)]: found(T, 0),
        [range(T2, T)]: found(B1, 4),
      },
      rows: [identicalRow('a.txt')],
      // 3 and a on one side, their rebased twins 4 and b on the other; H3 is a root commit.
      commits: {
        [H1]: [commit('3', '2'), commit('a', '3')],
        [H2]: [rebased(commit('3', '2'), '4', '2'), rebased(commit('a', '3'), 'b', '4')],
      },
    }
    const urls = [
      url(), url(`&commit=${H2}&base=${H1}`), url(`&commit=${H1}&base=none`), url(`&commit=${H3}&base=${H2}`),
      url(`&commit=${H2}&base=${T}`), url(`&commit=${sha('d')}`), url('&commit=zzz'),
      parseLocation('', fakeCore.commitSha), parseLocation('?pull=nonsense', fakeCore.commitSha),
      focusUrl(N1, O1), focusUrl(H2), focusUrl(H2, H1), focusUrl(O1), focusUrl(N1, N1), focusUrl('zzz', O1),
      url(`&commit=${H2}&base=none&only=${N1}`), url(`&commit=${H3}&base=${H2}&only=${H3}`), url(`&only=${H2}`),
      url(`&commit=${sha('d')}&only=${N1}`),
      url(`&commit=${H2}&base=${H1}&view=new`), url(`&commit=${H2}&base=${H1}&view=old`), url(`&commit=${H1}&base=none&view=old`),
      url(`&commit=${H3}&base=${H2}&view=old`), url(`&commit=${H2}&base=${sha('d')}&view=new`), url(`&commit=${sha('d')}&view=old`),
      url(`&commit=${H2}&base=${H1}&only=${N1}&onlyold=${O1}&view=new`), url(`&commit=${H2}&base=${H1}&only=${N1}&onlyold=${O1}&view=old`),
      url(`&commit=${H2}&base=${H1}&onlyold=${O1}`), url(`&commit=${H2}&base=${H1}&onlyold=${H1}&view=new`), url(`&commit=${H2}&base=${H1}&onlyold=${N1}`),
      url(`&commit=${H2}&base=${sha('d')}&only=${N1}&onlyold=${O1}&view=new`), url(`&commit=${H2}&base=none&onlyold=${O1}&view=old`),
    ]
    let seed = 7
    const random = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
      return (seed >>> 8) % n
    }
    const resolve = createResolver(deps)
    const view = createDeriveView(deps, resolve)
    const inFlight: Need[] = []
    const reached = new Set<string>()
    let state = fresh()
    const focuses = new Set<string>()
    // The sides whose commit the URL names and a ready result was shown without: the view does not read them.
    const awaited = new Set<string>()
    const views = new Set<string>()
    const checks = new Set<string>()
    for (let step = 0; step < 12000; step++) {
      const all = [...needs(resolve(state)), ...extraNeeds(resolve(state))]
      const missing = all.filter((need) => !inFlight.includes(need) && started(state, need) !== state)
      const action = random(10)
      if (action === 0) state = withUrl(state, urls[random(urls.length)])
      else if (action <= 4 && missing.length > 0) {
        const need = missing[random(missing.length)]
        inFlight.push(need)
        state = started(state, need)
      } else if (action <= 7 && inFlight.length > 0) {
        const [need] = inFlight.splice(random(inFlight.length), 1)
        state = answer(state, need, world)
      } else if (action === 8 && inFlight.length > 0) {
        const [need] = inFlight.splice(random(inFlight.length), 1)
        state = need.kind === 'comparison' ? comparisonFailed(state, need.key, { kind: 'network' }, 0) : dropped(state, need)
      } else if (action === 9) {
        for (const need of all) if (!inFlight.some((other) => other.kind === need.kind && other.key === need.key)) state = dropped(state, need)
      }
      expectViewOfUrl(view(state), state)
      const shown = view(state).pull
      if (shown.kind !== 'pull' || shown.comparison?.kind !== 'named') continue
      const { result, focus, commits } = shown.comparison
      reached.add(result.state)
      if (focus) focuses.add(`${focus.state} ${result.state}`)
      if (focus?.state === 'ready' && result.state === 'ready') {
        if (focus.new === null && state.url.only.kind === 'sha') awaited.add('new')
        if (focus.old === null && state.url.onlyOld.kind === 'sha') awaited.add('old')
      }
      views.add(`${shown.comparison.view.shown} ${result.state}`)
      if (commits.state === 'ready') for (const check of commits.checks) checks.add(check.state)
    }
    expect([...reached].sort()).toEqual(['blocked', 'failed', 'loading', 'pending', 'ready'])
    // A ready focus is never blocked: the versions its commits were found in are known.
    // A pending one shows no result: nothing is compared until the commits the view reads are found.
    expect([...focuses].sort()).toEqual([
      'pending blocked', 'pending pending',
      'ready failed', 'ready loading', 'ready pending', 'ready ready', 'unusable blocked',
    ])
    expect(awaited).toEqual(new Set(['new', 'old']))
    const states = ['blocked', 'failed', 'loading', 'pending', 'ready']
    expect([...views].sort()).toEqual(['interdiff', 'new', 'old'].flatMap((name) => states.map((result) => `${name} ${result}`)))
    expect([...checks].sort()).toEqual(['failed', 'loading', 'none', 'ready'])
  })
})

/// What a correct view never shows: a head, a base, a focus, a view or a
/// result that the URL does not name; four commits that are not the shown
/// view's pair of the URL's sides; "ready" without a finished comparison
/// of exactly the four commits shown; "loading" without an entry in
/// flight; a check that is not the stored comparison of its line.
function expectViewOfUrl(view: View, state: State) {
  const { pull, commit, base, only, onlyOld, view: urlView } = state.url
  expect(view.pull.kind).toBe(pull.kind === 'absent' ? 'none' : pull.kind)
  expect(JSON.stringify(view)).not.toContain(TOKEN)
  if (view.pull.kind !== 'pull' || pull.kind !== 'pull') return
  expect(view.pull.pr).toEqual(pull.pr)
  const entry = state.pulls.get('example/repo#7')
  if (view.pull.history.fetch.state === 'loading') expect([undefined, 'loading']).toContain(entry?.fetch?.state)
  if (view.pull.history.shown) expect([entry?.cached, entry?.fetch?.state === 'ready' && entry.fetch.value]).toContain(view.pull.history.shown.snapshot)

  const { comparison } = view.pull
  if (!comparison) return
  expect(comparison.kind === 'unnamed').toBe(commit.kind === 'invalid' || base.kind === 'invalid')
  if (comparison.kind !== 'named') return
  const { selection, four, result, focus, commits } = comparison
  expect(focus === null).toBe(only.kind === 'absent' && onlyOld.kind === 'absent')
  if (commit.kind === 'sha') expect(selection.new.sha).toBe(commit.sha)
  if (base.kind === 'sha') expect(selection.old).toMatchObject({ sha: base.sha })
  if (base.kind === 'none') expect(selection.old).toBe('none')
  for (const [version, head] of [[comparison.new, selection.new], [comparison.old, selection.old]] as const) {
    if (version.state === 'based') expect(head).toMatchObject({ sha: version.version.head })
  }
  // The sides the URL names: the whole versions, or the commits of its focus.
  const names =
    focus === null
      ? { old: selection.old !== 'none', new: true }
      : { old: focus.state !== 'unusable' && onlyOld.kind !== 'absent', new: focus.state !== 'unusable' && only.kind !== 'absent' }
  const available = [names.old && names.new ? 'interdiff' : [], names.new ? 'new' : [], names.old ? 'old' : []].flat()
  const { shown } = comparison.view
  expect(comparison.view).toEqual({ shown: available.includes(urlView) ? urlView : (available[0] ?? urlView), available })

  // A ready focus has the URL's commits, each one the view reads and none the URL does not name.
  if (focus?.state === 'ready') {
    for (const [one, param, read] of [[focus.new, only, shown !== 'old'], [focus.old, onlyOld, shown !== 'new']] as const) {
      if (one) expect(param).toEqual({ kind: 'sha', sha: one.sha })
      else expect(param.kind === 'absent' || !read).toBe(true)
    }
  }
  if (focus?.state === 'unusable') expect([four, result.state]).toEqual([null, 'blocked'])
  // Four commits are shown only of sides that are known, and are the view's pair of them.
  if (four) {
    const side = (which: 'old' | 'new') => {
      if (focus === null) {
        const version = comparison[which]
        return version.state === 'based' ? version.version : null
      }
      const one = focus.state === 'ready' ? focus[which] : null
      return one && { base: one.parents[0], head: one.sha }
    }
    const [against, own] = [side(shown === 'interdiff' ? 'old' : shown), side(shown === 'old' ? 'old' : 'new')]
    const before = shown === 'interdiff' ? against : own && { base: own.base, head: own.base }
    expect(four).toEqual({ b1: before?.base, h1: before?.head, b2: own?.base, h2: own?.head })
  }
  const stored = four && state.comparisons.get(`example/repo@${four.b1},${four.h1},${four.b2},${four.h2}`)
  if (result.state === 'ready') {
    expect(result.comparison.commits).toEqual(four)
    expect(stored).toMatchObject({ state: 'done', outcome: { comparison: result.comparison } })
  }
  if (result.state === 'loading') expect(stored?.state).toBe('loading')
  // Under a focus the result also fails with the metadata of a focused commit.
  if (result.state === 'failed' && focus === null) expect(stored?.state).toBe('failed')

  if (commits.state !== 'ready') return
  expect(commits.checks).toHaveLength(commits.pairs.length)
  for (const [index, line] of commits.pairs.entries()) {
    const check = commits.checks[index]
    const differ = line.kind === 'paired' && line.old.sha !== line.new.sha
    if (!differ || line.old.parents.length === 0 || line.new.parents.length === 0) {
      expect(check).toEqual({ state: 'none' })
      continue
    }
    const key = `example/repo@${line.old.parents[0]},${line.old.sha},${line.new.parents[0]},${line.new.sha}`
    const entry = state.comparisons.get(key)
    if (check.state === 'ready') {
      expect(entry?.state === 'done' && entry.outcome.kind === 'compared' && entry.outcome.comparison.summary).toBe(check.summary)
    }
    expect(['loading', 'failed', 'ready']).toContain(check.state)
  }
}

describe('objects that did not change', () => {
  it('gives the same view for the same state, and the same parts when another part changes', () => {
    const view = createDeriveView(deps)
    const { state, need } = upTo(fresh(), ONE_TIP, 'comparison')
    const running = comparisonPlanned(started(state, need), need.key, [planned('a.txt'), planned('b.txt')])
    const before = view(running)
    expect(view(running)).toBe(before)

    const listed = view(withRecent(running, { url: PULL, title: 'A pull request' }))
    expect(listed).not.toBe(before)
    expect(listed.pull).toBe(before.pull)

    const after = view(comparisonRow(running, need.key, 0, identicalRow('a.txt')))
    expect(after).not.toBe(before)
    expect(pullOf(after).history).toBe(pullOf(before).history)
    for (const part of ['selection', 'oldChoices', 'old', 'new', 'four', 'commits'] as const) {
      expect(namedOf(after)[part], part).toBe(namedOf(before)[part])
    }
    expect(namedOf(after).result).not.toBe(namedOf(before).result)
  })

  it('gives the same view when a state change changes nothing on the page', () => {
    const view = createDeriveView(deps)
    const state = settled(fresh(), ONE_TIP)
    const before = view(state)
    expect(view(withUrl(state, url(`&commit=${H2}&base=${H1}`)))).toBe(before)
    const elsewhere = rangeSettled(started(state, slotOf('range', rangeKey(REPO, T, H3))), rangeKey(REPO, T, H3), { state: 'ready', value: found(B1) })
    expect(view(elsewhere).pull).toBe(before.pull)
  })

  it('pairs the commits once per pair of lists', () => {
    let calls = 0
    const counting = { ...deps, core: { ...fakeCore, pairCommits: (...lists: Parameters<typeof fakeCore.pairCommits>) => (calls++, fakeCore.pairCommits(...lists)) } }
    const view = createDeriveView(counting)
    const { state, need } = upTo(fresh(), ONE_TIP, 'comparison')
    let running = comparisonPlanned(started(state, need), need.key, [planned('a.txt'), planned('b.txt')])
    view(running)
    for (const index of [0, 1]) {
      running = comparisonRow(running, need.key, index, identicalRow('a.txt'))
      view(running)
    }
    expect(calls).toBe(1)
  })
})
