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
import type { CommitCheck, ComparisonView, PullView, UrlState, View, ViewName } from './types.ts'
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

  it('the commit list is loading only while a metadata request is in flight with both bases known, and a failed one fails its version and the list', () => {
    const first = upTo(fresh(), TWO_TIPS, 'version')
    const asking = started(first.state, first.need)
    expect(namedOf(view(asking))).toMatchObject({
      new: { state: 'based', version: { base: B2, head: H2 } },
      result: { state: 'pending' },
      commits: { state: 'pending' },
    })
    const broken = versionSettled(asking, first.need.key, failed(LIMITED, 0))
    expect(namedOf(view(broken))).toMatchObject({
      new: { state: 'failed', failure: LIMITED, retryAt: 51_000 },
      result: { state: 'blocked' },
      commits: { state: 'failed', failure: LIMITED, retryAt: 51_000 },
    })

    const second = upTo(fresh(), TWO_TIPS, 'version', 2)
    expect(namedOf(view(second.state)).commits).toEqual({ state: 'pending' })
    expect(namedOf(view(started(second.state, second.need))).commits).toEqual({ state: 'loading' })
  })

  it('a failed comparison keeps the rows reported and never reads as finished', () => {
    const { state, need } = upTo(fresh(), ONE_TIP, 'comparison')
    let running = comparisonPlanned(started(state, need), need.key, [planned('a.txt'), planned('b.txt')])
    running = comparisonRow(running, need.key, 0, identicalRow('a.txt'))
    expect(namedOf(view(comparisonFailed(running, need.key, LIMITED, 0))).result).toEqual({
      state: 'failed',
      failure: LIMITED,
      retryAt: 51_000,
      partial: { planned: [planned('a.txt'), planned('b.txt')], rows: [identicalRow('a.txt'), null] },
    })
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
    expect(pullOf(view(other)).history.shown?.rows.map((row) => row.canBeOld)).toEqual([true, false, false, false])
    expect(namedOf(view(other)).result.state).toBe('ready')

    const unasked = settled(fresh(url(`&commit=${H2}&base=${H1}`)), world)
    expect(enabled(unasked)).toEqual([true, false, true, true])
  })
})

describe('the pair', () => {
  const view = createDeriveView(deps)

  it('an invalid head names no pair and compares nothing; the history is still drawn', () => {
    const state = settled(fresh(url('&commit=abc1234')), ONE_TIP)
    const pull = pullOf(view(state))
    expect(pull.comparison).toEqual({ kind: 'unnamed', param: 'commit', text: 'abc1234' })
    expect(pull.history.shown?.rows.map((row) => [row.enabled, row.isNew, row.isOld, row.canBeOld])).toEqual([[true, false, false, false], [true, false, false, false]])
    expect(pullOf(view(settled(fresh(url(`&commit=${H2}&base=main`)), ONE_TIP))).comparison).toEqual({ kind: 'unnamed', param: 'base', text: 'main' })
  })

  it('marks every row of a head that occurs twice, and offers every enabled row of another head as old', () => {
    const world: World = { snapshot: snapshot([H1, H2, H1, H3, null, H2]), ranges: { ...ONE_TIP.ranges, [range(T, H3)]: found(B1) } }
    const state = settled(fresh(), world)
    expect(namedOf(view(state)).selection).toEqual({ new: { sha: H2, row: 5 }, old: { sha: H3, row: 3 } })
    const rows = pullOf(view(state)).history.shown?.rows ?? []
    expect(rows.map((row) => `${row.isNew ? 'new' : ''}${row.isOld ? 'old' : ''}${row.canBeOld ? '+' : ''}`)).toEqual([
      '+', 'new', '+', 'old+', '', 'new',
    ])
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
})

describe('a view', () => {
  const view = createDeriveView(deps)
  const PAIR = `&commit=${H2}&base=${H1}`
  const BOTH = `${PAIR}&only=${N1}&onlyold=${O1}`
  const fourOf = ([b1, h1, b2, h2]: readonly string[]) => ({ b1, h1, b2, h2 })

  it('is blocked by a version that stopped only when it reads that side, and its focus waits only for the commits it reads; fails if one side keeps the other off the page', () => {
    const [newCommit, oldCommit] = [STACK.commits![H2][0], STACK.commits![H1][0]]
    const [READY, BLOCKED, PENDING] = [{ state: 'ready' }, { state: 'blocked' }, { state: 'pending' }]
    const [GONE, FAILED] = [{ state: 'unavailable' }, { state: 'failed' }]
    const ALL = { available: ['interdiff', 'new', 'old'] }
    const ALONE = `${PAIR}&only=${N2}`
    const at = (world: World, query: string) => settled(fresh(url(query)), world)
    // The old version's metadata fails, then every other request answers.
    const oldFailed = (query: string) => {
      const { state, need } = before(fresh(url(query)), STACK, `version ${rangeKey(REPO, T, H1)}`)
      return settled(versionSettled(started(state, need), need.key, failed({ kind: 'network' }, 0)), STACK)
    }
    // The old version has stopped and the new one is not known yet.
    const early = before(fresh(url(ALONE)), OLD_GONE, `version ${rangeKey(REPO, T, H2)}`)
    const asking = started(early.state, early.need)
    const oldNeed = needs(createResolver(deps)(asking)).find((other) => slotId(other) === `version ${rangeKey(REPO, T, H1)}`)!
    const aloneGone = at(OLD_GONE, ALONE)

    const cases: [string, State, object][] = [
      ['old gone', at(OLD_GONE, PAIR), { old: GONE, result: BLOCKED }],
      ['old gone, new', at(OLD_GONE, `${PAIR}&view=new`), { old: GONE, result: READY }],
      ['old gone, old', at(OLD_GONE, `${PAIR}&view=old`), { old: GONE, result: BLOCKED }],
      ['new gone, new', at(NEW_GONE, `${PAIR}&view=new`), { new: GONE, result: BLOCKED }],
      ['new gone, old', at(NEW_GONE, `${PAIR}&view=old`), { new: GONE, result: READY }],
      ['focus, old gone', at(OLD_GONE, BOTH), { old: GONE, focus: PENDING, result: BLOCKED, view: ALL }],
      ['focus, old gone, new', at(OLD_GONE, `${BOTH}&view=new`), { old: GONE, focus: { ...READY, new: newCommit, old: null }, result: READY, view: ALL }],
      ['focus, old gone, old', at(OLD_GONE, `${BOTH}&view=old`), { old: GONE, focus: PENDING, result: BLOCKED, view: ALL }],
      ['focus, new gone', at(NEW_GONE, BOTH), { new: GONE, focus: PENDING, result: BLOCKED }],
      ['focus, new gone, old', at(NEW_GONE, `${BOTH}&view=old`), { new: GONE, focus: { ...READY, new: null, old: oldCommit }, result: READY, view: ALL }],
      ['focus, new', at(STACK, `${BOTH}&view=new`), { focus: { ...READY, new: newCommit, old: oldCommit }, result: READY, view: ALL }],
      ['focus, old failed', oldFailed(BOTH), { old: FAILED, focus: PENDING, result: BLOCKED }],
      ['dropped, new gone', at(NEW_GONE, `${PAIR}&onlyold=${O2}`), { new: GONE, result: READY }],
      ['dropped, old gone', at(OLD_GONE, `${PAIR}&onlyold=${O2}`), { old: GONE, result: BLOCKED }],
      ['added, new gone', at(NEW_GONE, ALONE), { new: GONE, focus: PENDING, result: BLOCKED }],
      ['added, old gone', aloneGone, { old: GONE, focus: { ...READY, old: null }, result: READY }],
      ['added, old failed', oldFailed(ALONE), { old: FAILED, focus: { ...READY, old: null }, result: READY }],
      ['added, old gone, new unknown', answer(asking, oldNeed, OLD_GONE), { old: GONE, new: { state: 'resolving' }, focus: PENDING, result: PENDING }],
    ]
    for (const [label, state, expected] of cases) {
      const named = namedOf(view(state))
      expect(named, label).toMatchObject(expected)
      expect(named.four === null, label).toBe(named.result.state !== 'ready')
      if (named.result.state === 'ready') expect(named.result.comparison.commits, label).toEqual(named.four)
    }
    // Compared alone, the added commit is the only comparison: nothing of the old version is asked.
    expect([...aloneGone.comparisons.keys()]).toEqual([`example/repo@${N1},${N1},${N1},${N2}`])
    expect(namedOf(view(aloneGone)).four).toEqual(fourOf([N1, N1, N1, N2]))
  })

  it('changes the files and nothing else: the versions, the focus, the commit list and its checks are the same objects under every view', () => {
    for (const query of [PAIR, BOTH]) {
      const urls = ['', '&view=new', '&view=old'].map((switched) => url(query + switched))
      const state = urls.reduce((known, address) => settled(withUrl(known, address), STACK), fresh(urls[0]))
      const [interdiff, ...others] = urls.map((address) => namedOf(view(withUrl(state, address))))
      for (const other of others) {
        expect(other.result.state).toBe('ready')
        expect(other.four).not.toEqual(interdiff.four)
        for (const part of ['key', 'selection', 'old', 'new', 'focus', 'commits'] as const) {
          expect(other[part], part).toBe(interdiff[part])
        }
        expect(other.view.available, 'available').toEqual(interdiff.view.available)
      }
    }
  })
})

describe('views asked for by a file of the list', () => {
  const view = createDeriveView(deps)
  const PAIR = `&commit=${H2}&base=${H1}`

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
  const askRow = (state: State, name: ViewName, key: string) => withRowAsked(state, namedOf(view(state)).sides, name, key)
  const fullOf = (state: State, name: ViewName) => namedOf(view(state)).views[name]?.full
  const LOADING = { state: 'loading' }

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
  const NONE = { state: 'none' }
  const LOADING = { state: 'loading' }
  const summaryOf = (four: readonly [string, string, string, string]) => {
    const [b1, h1, b2, h2] = four.map((digit) => sha(digit))
    return comparison({ b1, h1, b2, h2 }, STACK.rows!).summary
  }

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
})

describe('a late response', () => {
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
  it('gives the same view for the same state and for a change the page does not show, and the same parts when another part changes', () => {
    const view = createDeriveView(deps)
    const done = settled(fresh(), ONE_TIP)
    const drawn = view(done)
    expect(view(withUrl(done, url(`&commit=${H2}&base=${H1}`)))).toBe(drawn)
    const elsewhere = rangeSettled(started(done, slotOf('range', rangeKey(REPO, T, H3))), rangeKey(REPO, T, H3), { state: 'ready', value: found(B1) })
    expect(view(elsewhere).pull).toBe(drawn.pull)

    const { state, need } = upTo(fresh(), ONE_TIP, 'comparison')
    const running = comparisonPlanned(started(state, need), need.key, [planned('a.txt'), planned('b.txt')])
    const planning = view(running)
    expect(view(running)).toBe(planning)

    const listed = view(withRecent(running, { url: PULL, title: 'A pull request' }))
    expect(listed).not.toBe(planning)
    expect(listed.pull).toBe(planning.pull)

    const after = view(comparisonRow(running, need.key, 0, identicalRow('a.txt')))
    expect(after).not.toBe(planning)
    expect(pullOf(after).history).toBe(pullOf(planning).history)
    for (const part of ['selection', 'old', 'new', 'four', 'commits'] as const) {
      expect(namedOf(after)[part], part).toBe(namedOf(planning)[part])
    }
    expect(namedOf(after).result).not.toBe(namedOf(planning).result)

    // The checks stay while only the result changes, and change when a check ends.
    const check = before(fresh(pairUrl), STACK, `comparison example/repo@${B1},${O1},${B2},${N1}`)
    const checking = started(check.state, check.need)
    const shown = namedOf(view(checking))
    const walked = namedOf(view(comparisonWalked(checking, check.need.key, 3)))
    expect(walked.commits).toBe(shown.commits)
    const ended = namedOf(view(answer(checking, check.need, STACK)))
    expect(ended.commits).not.toBe(shown.commits)
    expect(ended.result).toBe(shown.result)
    expect(ended.commits.state === 'ready' && shown.commits.state === 'ready' && ended.commits.pairs).toBe(
      shown.commits.state === 'ready' && shown.commits.pairs,
    )
  })
})
