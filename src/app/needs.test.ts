import { describe, expect, it } from 'vitest'
import type { ComparisonNeed, Need, PairResolution, Resolution } from './needs.ts'
import {
  EMPTY_META,
  MAX_EXTRA_REQUESTS,
  MAX_PREFETCH_LOOKUPS,
  MAX_UNASKED_CHECKS,
  extraNeeds,
  createResolver,
  due,
  dueExtra,
  needs,
  nextRetry,
  prefetchLookups,
  resolvedUrl,
  slotId,
  stale,
} from './needs.ts'
import type { State } from './state.ts'
import {
  cachedRead,
  comparisonFailed,
  dropped,
  failed,
  fullRowKey,
  initialState,
  rangeKey,
  rangeSettled,
  slotStatus,
  started,
  versionSettled,
  withChecksAsked,
  withUrl,
  withRowAsked,
  withViewAsked,
} from './state.ts'
import type { World } from './test-support.ts'
import { REPO, answer, commit, commitRow, drive, fakeCore, fakeHistory, found, identicalRow, range, rebased, sha, snapshot } from './test-support.ts'
import type { UrlState, ViewName } from './types.ts'
import { formatLocation, parseLocation } from './url.ts'

const deps = { core: fakeCore, history: fakeHistory }
const PULL = 'https://github.com/example/repo/pull/7'
const url = (query = ''): UrlState => parseLocation(`?pull=${PULL}${query}`, fakeCore.commitSha)

const [T, T2, B1, B2, H1, H2, H3] = ['0', '9', '1', '2', 'a', 'b', 'c'].map(sha)

const settle = (start: State, world: World) =>
  drive(start, world, deps, (resolution, need) => {
    if (need.kind === 'comparison') expectEveryCandidateAnswered(resolution)
  })

function expectEveryCandidateAnswered(resolution: Resolution) {
  if (resolution.kind !== 'pull' || resolution.pair?.kind !== 'named') throw new Error('a comparison without a pair')
  for (const head of [resolution.pair.new, resolution.pair.old]) {
    if (head === 'none') continue
    for (const candidate of head.candidates) expect(candidate.entry?.state, candidate.tip.sha).toBe('ready')
  }
}

const kinds = (made: readonly Need[]) => made.map((need) => need.kind)
const fresh = (state: UrlState = url(), token: string | null = 'token') => initialState(state, token, [])
const comparisonOf = (made: readonly Need[]) => made.find((need): need is ComparisonNeed => need.kind === 'comparison')

const ONE_TIP: World = {
  snapshot: snapshot([H1, H2]),
  ranges: { [range(T, H1)]: found(B1), [range(T, H2)]: found(B2) },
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

describe('needs', () => {

  it('names no comparison while one candidate of either head is unanswered, loading or failed', () => {
    const resolve = createResolver(deps)
    let state = settle(fresh(), TWO_TIPS).state
    const key = rangeKey(REPO, T, H1)
    expect(kinds(needs(resolve(state)))).toContain('comparison')
    for (const unsettle of [
      (s: State) => dropped(s, { kind: 'range', key }),
      (s: State) => started(dropped(s, { kind: 'range', key }), { kind: 'range', key }),
      (s: State) => rangeSettled(started(dropped(s, { kind: 'range', key }), { kind: 'range', key }), key, failed({ kind: 'network' }, 0)),
    ]) {
      const unsettled = unsettle(state)
      expect(kinds(needs(resolve(unsettled)))).not.toContain('comparison')
      expect(kinds(needs(resolve(unsettled))).filter((kind) => kind === 'version')).toHaveLength(1)
    }
    state = withUrl(state, url(`&commit=${H2}&base=${H1}`))
    expect(kinds(needs(resolve(state)))).toContain('comparison')
  })
})

describe('needs, by the shape of the pair', () => {

  it('a base that is a candidate tip: asking for its metadata does not unsettle the base (no request loop)', () => {
    const world: World = { ...TWO_TIPS, ranges: { ...TWO_TIPS.ranges, [range(T, H2)]: found(T, 1) } }
    const resolve = createResolver(deps)
    const { state, made } = settle(fresh(url(`&commit=${H2}&base=none`)), world)
    expect(made.slice(2).map(slotId)).toEqual([
      `range ${rangeKey(REPO, T, H2)}`,
      `range ${rangeKey(REPO, T2, H2)}`,
      `version ${rangeKey(REPO, T, H2)}`,
      `comparison example/repo@${T},${T},${T},${H2}`,
    ])
    const key = rangeKey(REPO, T, H2)
    const asking = started(dropped(state, { kind: 'version', key }), { kind: 'version', key })
    const resolution = resolve(asking)
    expect(resolution).toMatchObject({ pair: { new: { choice: { kind: 'based' }, meta: { state: 'loading' } } } })
    expect(stale(asking, needs(resolution))).toEqual([])
  })

  it('a head whose base is itself needs no metadata request (an old link whose base is the target tip)', () => {
    const world: World = { ...TWO_TIPS, ranges: { ...TWO_TIPS.ranges, [range(T, T)]: found(T, 0), [range(T2, T)]: found(B1, 3) } }
    const { made } = settle(fresh(url(`&commit=${H2}&base=${T}`)), world)
    expect(made.slice(2).map(slotId)).toEqual([
      `range ${rangeKey(REPO, T, H2)}`,
      `range ${rangeKey(REPO, T2, H2)}`,
      `version ${rangeKey(REPO, B2, H2)}`,
      `range ${rangeKey(REPO, T, T)}`,
      `range ${rangeKey(REPO, T2, T)}`,
      `comparison example/repo@${T},${T},${B2},${H2}`,
    ])
  })

  it('one head named twice is asked once, and listed once: the session starts every need it is given', () => {
    const { state, made } = settle(fresh(url(`&commit=${H2}&base=${H2}`)), ONE_TIP)
    expect(made.slice(2).map(slotId)).toEqual([
      `version ${rangeKey(REPO, T, H2)}`,
      `comparison example/repo@${B2},${H2},${B2},${H2}`,
    ])
    const listed = needs(createResolver(deps)(state)).map(slotId)
    expect(listed).toEqual([...new Set(listed)])
  })

  it('an invalid head asks for the pull request and nothing else', () => {
    for (const query of ['&commit=abc1234', `&commit=${H2}&base=main`, '&commit=x&base=y']) {
      const { made, state } = settle(fresh(url(query)), ONE_TIP)
      expect(kinds(made), query).toEqual(['cached', 'pull'])
      expect(resolvedUrl(createResolver(deps)(state)), query).toBeNull()
    }
  })

  it('without a token the fetch is not needed, and a cached snapshot is still resolved', () => {
    const resolve = createResolver(deps)
    let state = fresh(url(), null)
    expect(kinds(needs(resolve(state)))).toEqual(['cached'])
    state = cachedRead(started(state, needs(resolve(state))[0]), 'example/repo#7', ONE_TIP.snapshot)
    expect(needs(resolve(state)).map(slotId)).toEqual([
      'cached example/repo#7',
      `version ${rangeKey(REPO, T, H2)}`,
      `version ${rangeKey(REPO, T, H1)}`,
    ])
    expect(resolvedUrl(resolve(state))).toBeNull()
  })
})

describe('reconcile helpers', () => {
  const resolve = createResolver(deps)
  const pairA = url(`&commit=${H2}&base=${H1}`)
  const pairB = url(`&commit=${H1}&base=none`)

  it('nextRetry looks only at the needs given; fails if a failure of another pair sets the timer', () => {
    const { state } = settle(fresh(pairA), ONE_TIP)
    const need = comparisonOf(needs(resolve(state)))!
    const limited = comparisonFailed(started(dropped(state, need), need), need.key, { kind: 'rate-limited', resetAt: 40_000 }, 0)
    const elsewhere = withUrl(limited, pairB)
    expect(nextRetry(elsewhere, needs(resolve(elsewhere)), 0)).toBeNull()
  })

  it('stale: exactly the requests in flight that the URL stopped needing; shared ones keep running', () => {
    const before = settle(fresh(pairA), ONE_TIP).state
    const all = needs(resolve(before))
    let running = before
    for (const need of all) {
      if (need.kind === 'pull' || need.kind === 'version') running = started(dropped(running, need), need)
    }
    expect(stale(running, needs(resolve(running)))).toEqual([])
    const comparing = started(dropped(before, comparisonOf(all)!), comparisonOf(all)!)
    expect(stale(comparing, needs(resolve(comparing)))).toEqual([])
    expect(stale(withUrl(comparing, pairB), needs(resolve(withUrl(comparing, pairB)))).map(slotId)).toEqual([
      slotId(comparisonOf(all)!),
    ])

    const moved = withUrl(running, pairB)
    expect(stale(moved, needs(resolve(moved))).map(slotId)).toEqual([`version ${rangeKey(REPO, T, H2)}`])

    const away = withUrl(running, parseLocation('', fakeCore.commitSha))
    expect(stale(away, needs(resolve(away))).map(slotId).sort()).toEqual(
      ['pull example/repo#7', `version ${rangeKey(REPO, T, H1)}`, `version ${rangeKey(REPO, T, H2)}`].sort(),
    )
    let cleaned = away
    for (const slot of stale(away, [])) cleaned = dropped(cleaned, slot)
    expect(stale(cleaned, [])).toEqual([])
    for (const need of all) expect(slotStatus(cleaned, need).state, slotId(need)).not.toBe('loading')
  })

  it('resolvedUrl names the default pair once fetched, and naming it changes nothing', () => {
    const cachedOnly = cachedRead(started(fresh(), { kind: 'cached', key: 'example/repo#7' }), 'example/repo#7', ONE_TIP.snapshot)
    expect(resolvedUrl(resolve(cachedOnly))).toBeNull()

    for (const query of ['', `&commit=${H1}`, '&base=none', `&commit=${H3.toUpperCase()}`, `&base=${H2}`]) {
      const { state } = settle(fresh(url(query)), ONE_TIP)
      const before = resolve(state)
      const written = resolvedUrl(before)!
      expect(formatLocation(written)).toMatch(/^\?pull=https:\/\/github\.com\/example\/repo\/pull\/7&commit=[0-9a-f]{40}&base=([0-9a-f]{40}|none)$/)
      const after = resolve(withUrl(state, written))
      expect(after).toEqual(before)
      expect(resolvedUrl(after)).toEqual(written)
    }
    expect(formatLocation(resolvedUrl(resolve(settle(fresh(), ONE_TIP).state))!)).toBe(`?pull=${PULL}&commit=${H2}&base=${H1}`)
    const single: World = { snapshot: snapshot([H1]), ranges: { [range(T, H1)]: found(B1) } }
    expect(formatLocation(resolvedUrl(resolve(settle(fresh(), single).state))!)).toBe(`?pull=${PULL}&commit=${H1}&base=none`)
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
  commits: {
    [H1]: [commit('3', '1'), commit('6', '3'), commit('a', '6')],
    [H2]: [rebased(commit('3', '1'), '4', '2'), commit('5', '4'), rebased(commit('a', '6'), 'b', '5')],
  },
}
const WHOLE = `comparison example/repo@${B1},${H1},${B2},${H2}`
const focusUrl = (only: string, onlyOld?: string) =>
  url(`&commit=${H2}&base=${H1}&only=${only}${onlyOld === undefined ? '' : `&onlyold=${onlyOld}`}`)

function namedPair(state: State): Extract<PairResolution, { kind: 'named' }> {
  const resolution = createResolver(deps)(state)
  if (resolution.kind !== 'pull' || resolution.pair?.kind !== 'named') throw new Error('the URL names no pair')
  return resolution.pair
}

const ownNeeds = (state: State) => needs(createResolver(deps)(state)).map(slotId)

describe('a focus', () => {
  it('compares the two commits as versions, each on its first parent, and not the whole versions', () => {
    const { state } = settle(fresh(focusUrl(N1, O1)), STACK)
    expect(ownNeeds(state)).toEqual([
      'cached example/repo#7',
      'pull example/repo#7',
      `version ${rangeKey(REPO, T, H2)}`,
      `version ${rangeKey(REPO, T, H1)}`,
      `version ${rangeKey(REPO, B2, N1)}`,
      `version ${rangeKey(REPO, B1, O1)}`,
      `comparison example/repo@${B1},${O1},${B2},${N1}`,
    ])
    const pair = namedPair(state)
    expect(pair.focus).toEqual({ state: 'ready', new: STACK.commits![H2][0], old: STACK.commits![H1][0] })
    expect(pair.compared?.need).toMatchObject({ old: { base: B1, head: O1 }, new: { base: B2, head: N1 }, paths: ['3.txt', '4.txt'] })
    expect(pair.whole).toMatchObject({ old: { version: { base: B1, head: H1 } }, new: { version: { base: B2, head: H2 } }, entry: undefined })
    expect([...state.comparisons.keys()].map((key) => `comparison ${key}`)).not.toContain(WHOLE)
  })

  it('takes any commit of each version, paired or not; fails if a focus is tied to the lines of the list', () => {
    const { state } = settle(fresh(focusUrl(H2, O2)), STACK)
    expect(ownNeeds(state).at(-1)).toBe(`comparison example/repo@${O1},${O2},${N2},${H2}`)
  })

  it('is unusable, and asks for nothing more, when a parameter names no commit to compare; never a guess', () => {
    const rooted: World = { ...STACK, commits: { ...STACK.commits, [H2]: [commit('4'), ...STACK.commits![H2].slice(1)] } }
    const cases: [UrlState, World, object][] = [
      [focusUrl('abc1234', O1), STACK, { param: 'only', text: 'abc1234', why: 'not-a-sha' }],
      [focusUrl(N1, 'main'), STACK, { param: 'onlyold', text: 'main', why: 'not-a-sha' }],
      [focusUrl(O1, O1), STACK, { param: 'only', text: O1, why: 'not-in-version' }],
      [focusUrl(N1, N1), STACK, { param: 'onlyold', text: N1, why: 'not-in-version' }],
      [focusUrl(N1, B1), STACK, { param: 'onlyold', text: B1, why: 'not-in-version' }],
      [focusUrl(N1), rooted, { param: 'only', text: N1, why: 'no-parent' }],
      [url(`&commit=${H2}&base=none&only=${N1}&onlyold=${O1}`), STACK, { param: 'onlyold', text: O1, why: 'not-in-version' }],
    ]
    for (const [address, world, why] of cases) {
      const { state } = settle(fresh(address), world)
      const pair = namedPair(state)
      expect(pair.focus, formatLocation(address)).toEqual({ state: 'unusable', ...why })
      expect(pair.compared, formatLocation(address)).toBeNull()
      expect(ownNeeds(state).filter((id) => id.startsWith('comparison')), formatLocation(address)).toEqual([])
    }
  })

  it('a commit that is its whole version is that version: no request of its own, and the whole comparison', () => {
    const single: World = { ...ONE_TIP, commits: { [H1]: [commit('a', '1')], [H2]: [rebased(commit('a', '1'), 'b', '2')] } }
    const whole = settle(fresh(url(`&commit=${H2}&base=${H1}`)), single)
    const focused = settle(fresh(focusUrl(H2, H1)), single)
    expect(focused.made.map(slotId)).toEqual(whole.made.map(slotId))
    expect(extraNeeds(createResolver(deps)(whole.state))).toEqual([])
    expect(namedPair(focused.state).compared?.need?.key).toBe(namedPair(whole.state).compared?.need?.key)
  })

  it('reads only the keys the URL names: results of another pair, pull request or focus change nothing, those of the whole versions only `whole`', () => {
    const resolve = createResolver(deps)
    const pairUrl = url(`&commit=${H2}&base=${H1}`)
    const pair = settle(fresh(pairUrl), TWO_TIPS).state
    const resolved = resolve(pair)
    const elsewhere = settle(withUrl(pair, url(`&commit=${H3}&base=${T}`)), {
      ...TWO_TIPS,
      ranges: { ...TWO_TIPS.ranges, [range(T, H3)]: found(B1), [range(T2, H3)]: found(H1, 9), [range(T, T)]: found(T, 0) },
    }).state
    const other = parseLocation('?pull=https://github.com/example/other/pull/7', fakeCore.commitSha)
    const both = settle(withUrl(elsewhere, other), ONE_TIP).state
    expect(both.comparisons.size).toBeGreaterThan(1)
    expect(resolve(withUrl(both, pairUrl))).toEqual(resolved)

    const a = settle(fresh(focusUrl(N1, O1)), STACK).state
    const before = resolve(a)
    let state = a
    for (const elsewhere of [focusUrl(H2, H1), focusUrl(N2), focusUrl(H2, O1), url(`&commit=${H1}&base=none&only=${O2}`)]) {
      state = settle(withUrl(state, elsewhere), { ...STACK, rows: [] }).state
    }
    expect(state.comparisons.size).toBeGreaterThan(3)
    expect(resolve(withUrl(state, focusUrl(N1, O1)))).toEqual(before)

    const whole = settle(withUrl(state, url(`&commit=${H2}&base=${H1}`)), { ...STACK, rows: [] }).state
    const after = namedPair(withUrl(whole, focusUrl(N1, O1)))
    expect(after.whole?.entry?.state).toBe('done')
    expect({ ...after, whole: null }).toEqual({ ...namedPair(a), whole: null })
    expect(ownNeeds(withUrl(whole, focusUrl(N1, O1)))).toEqual(ownNeeds(a))
  })
})

const pairQuery = `&commit=${H2}&base=${H1}`
const comparedOf = (state: State) => {
  const need = namedPair(state).compared?.need
  return need ? [need.old.base, need.old.head, need.new.base, need.new.head] : null
}

describe('a view', () => {
  it('is the same comparison of another two versions: the two sides, or one side and the empty version at its base', () => {
    const cases: [string, readonly string[]][] = [
      ['', [B1, H1, B2, H2]],
      ['&view=new', [B2, B2, B2, H2]],
      ['&view=old', [B1, B1, B1, H1]],
      [`&only=${N1}&onlyold=${O1}`, [B1, O1, B2, N1]],
      [`&only=${N1}&onlyold=${O1}&view=new`, [B2, B2, B2, N1]],
      [`&only=${N1}&onlyold=${O1}&view=old`, [B1, B1, B1, O1]],
    ]
    for (const [query, four] of cases) {
      const { state } = settle(fresh(url(pairQuery + query)), STACK)
      expect(comparedOf(state), query).toEqual(four)
      expect(ownNeeds(state).at(-1), query).toBe(`comparison example/repo@${four.join(',')}`)
      expect(namedPair(state).compared?.entry?.state, query).toBe('done')
    }
  })

  it('names one comparison for one pair of versions, however the URL comes to it: base=none and `only` alone are the new view', () => {
    const same: [string, string][] = [
      [`&commit=${H2}&base=none`, `${pairQuery}&view=new`],
      [`${pairQuery}&only=${N1}`, `${pairQuery}&only=${N1}&onlyold=${O1}&view=new`],
      [`${pairQuery}&onlyold=${O1}`, `${pairQuery}&only=${N1}&onlyold=${O1}&view=old`],
    ]
    for (const [alone, viewed] of same) {
      const { state } = settle(fresh(url(alone)), STACK)
      const entry = namedPair(state).compared?.entry
      expect(entry?.state, alone).toBe('done')
      const other = settle(withUrl(state, url(viewed)), STACK)
      expect(namedPair(other.state).compared?.entry, viewed).toBe(entry)
      expect(other.made.map(slotId), viewed).not.toContain(slotId(namedPair(other.state).compared!.need!))
    }
  })

  it('keeps the view of the whole versions as `whole` under a focus: what "all commits" returns to', () => {
    const wholeOf = (query: string) => {
      const need = namedPair(settle(fresh(url(pairQuery + query)), STACK).state).whole?.need
      return need && [need.old.base, need.old.head, need.new.base, need.new.head]
    }
    expect(wholeOf(`&only=${N1}&onlyold=${O1}`)).toEqual([B1, H1, B2, H2])
    expect(wholeOf(`&only=${N1}&onlyold=${O1}&view=new`)).toEqual([B2, B2, B2, H2])
    expect(wholeOf(`&only=${N1}&onlyold=${O1}&view=old`)).toEqual([B1, B1, B1, H1])
    // The focus shows the only view it has; the whole versions have the URL's.
    expect(wholeOf(`&onlyold=${O2}`)).toEqual([B1, H1, B2, H2])
    expect(wholeOf(`&only=${N2}&view=old`)).toEqual([B1, B1, B1, H1])
  })
})

// mulberry32
function seeded(seed: number) {
  let a = seed
  const next = () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  return { int, pick: <T>(items: readonly T[]): T => items[int(items.length)] }
}

/// Two versions of `count` commits each, every one rewritten.
function rewritten(count: number): World {
  return {
    snapshot: snapshot([H1, H2]),
    ranges: { [range(T, H1)]: found(B1, count), [range(T, H2)]: found(B2, count) },
    commits: { [H1]: commitRow(count, 0x1000, B1, H1), [H2]: commitRow(count, 0x2000, B2, H2) },
  }
}

describe('commit checks', () => {
  const resolve = createResolver(deps)
  const pairUrl = url(`&commit=${H2}&base=${H1}`)
  const loading = (state: State, all: readonly Need[]) => all.filter((need) => slotStatus(state, need).state === 'loading')

  it('has nothing to check for one SHA on both sides and for a commit without a parent', () => {
    const kept = [commit('3', '1'), commit('a', '3')]
    const same: World = {
      snapshot: snapshot([H1, H2]),
      ranges: { [range(T, H1)]: found(B1, 2), [range(T, H2)]: found(B1, 2) },
      commits: { [H1]: kept, [H2]: [kept[0], { ...rebased(kept[1], 'b', '3'), parents: [] }] },
    }
    const { state } = settle(fresh(pairUrl), same)
    expect(namedPair(state).lines).toMatchObject({ pairs: [{ kind: 'paired' }, { kind: 'paired' }], checks: [null, null] })
    expect(extraNeeds(resolve(state))).toEqual([])
  })

  it(`checks a list of up to ${MAX_UNASKED_CHECKS} lines unasked, and a longer one only once it is asked for`, () => {
    const short = drive(fresh(pairUrl), rewritten(MAX_UNASKED_CHECKS), deps, (_, need) => (slotId(need) === WHOLE ? 'stop' : undefined)).state
    expect(namedPair(short).lines).toMatchObject({ asked: true })
    expect(extraNeeds(resolve(short))).toHaveLength(2 * MAX_UNASKED_CHECKS)

    const long = settle(fresh(pairUrl), rewritten(MAX_UNASKED_CHECKS + 1)).state
    const { lines } = namedPair(long)
    expect(lines).toMatchObject({ asked: false, key: `example/repo@${B1},${H1},${B2},${H2}` })
    expect(lines!.checks.filter((check) => check !== null)).toHaveLength(MAX_UNASKED_CHECKS + 1)
    expect(extraNeeds(resolve(long))).toEqual([])
    expect(extraNeeds(resolve(withChecksAsked(long, 'example/repo@another,pair')))).toEqual([])
    const asked = withChecksAsked(long, lines!.key)
    expect(extraNeeds(resolve(asked))).toHaveLength(2 * (MAX_UNASKED_CHECKS + 1))
    expect(namedPair(settle(asked, rewritten(MAX_UNASKED_CHECKS + 1)).state).lines!.checks.map((check) => check?.entry?.state)).toEqual(
      Array.from({ length: MAX_UNASKED_CHECKS + 1 }, () => 'done'),
    )
  })

  it(`starts no check while a request of the page's own is open, keeps ${MAX_EXTRA_REQUESTS} at most in flight, requests none twice and finishes all`, () => {
    for (let seed = 1; seed <= 20; seed++) {
      const random = seeded(seed)
      const count = 2 + random.int(12)
      const world = rewritten(count)
      const focusAt = random.int(60)
      const starts = new Map<string, number>()
      let state = fresh(pairUrl)
      for (let step = 0; ; step++) {
        if (step > 2000) throw new Error('the checks did not come to rest')
        if (step === focusAt) {
          const line = random.pick(world.commits![H2])
          state = withUrl(state, focusUrl(line.sha))
          expect(stale(state, [...needs(resolve(state)), ...extraNeeds(resolve(state))]), `seed ${seed}`).toEqual([])
        }
        const [own, checks] = [needs(resolve(state)), extraNeeds(resolve(state))]
        for (const need of due(state, own, 0)) state = started(state, need)
        const ownOpen = loading(state, own).length > 0
        const dueNow = dueExtra(state, own, checks, 0)
        if (ownOpen) expect(dueNow, `seed ${seed} step ${step}`).toEqual([])
        for (const need of dueNow) {
          state = started(state, need)
          starts.set(slotId(need), (starts.get(slotId(need)) ?? 0) + 1)
        }
        expect(loading(state, checks).length, `seed ${seed} step ${step}`).toBeLessThanOrEqual(MAX_EXTRA_REQUESTS)
        const open = loading(state, [...own, ...checks])
        if (open.length === 0) break
        state = answer(state, random.pick(open), world)
      }
      expect([...starts.values()].every((times) => times === 1), `seed ${seed}`).toBe(true)
      const { lines } = namedPair(state)
      expect(lines!.checks.map((check) => check?.entry?.state), `seed ${seed}`).toEqual(Array.from({ length: count }, () => 'done'))
    }
  })

  it('a check whose retry time has come waits for the page\'s own request and sets no timer: one in the past would fire without end', () => {
    const { state } = settle(fresh(pairUrl), STACK)
    const [own, checks] = [needs(resolve(state)), extraNeeds(resolve(state))]
    const check = comparisonOf(checks)!
    const limited = comparisonFailed(started(dropped(state, check), check), check.key, { kind: 'rate-limited', resetAt: 40_000 }, 0)
    expect(dueExtra(limited, own, checks, 40_999)).toEqual([])
    expect(nextRetry(limited, [...own, ...checks], 40_999)).toBe(41_000)
    expect(dueExtra(limited, own, checks, 41_000)).toEqual([check])

    const page = comparisonOf(own)!
    const busy = started(dropped(limited, page), page)
    expect(dueExtra(busy, own, checks, 41_000)).toEqual([])
    expect(nextRetry(busy, [...own, ...checks], 41_000)).toBeNull()
  })

  it('starts no check while any request waits for a rate limit to end, and those due once it has: GitHub would refuse each one', () => {
    const { state } = settle(fresh(pairUrl), STACK)
    const [own, checks] = [needs(resolve(state)), extraNeeds(resolve(state))]
    const [first, second] = checks.filter((need) => need.kind === 'comparison')
    const limit = { kind: 'rate-limited', resetAt: 40_000 } as const
    const unasked = dropped(state, second)
    expect(dueExtra(unasked, own, checks, 0)).toEqual([second])

    const byCheck = comparisonFailed(started(dropped(unasked, first), first), first.key, limit, 0)
    expect(dueExtra(byCheck, own, checks, 40_999)).toEqual([])
    expect(dueExtra(byCheck, own, checks, 41_000)).toEqual([first, second])

    const page = comparisonOf(own)!
    const byPage = comparisonFailed(started(dropped(unasked, page), page), page.key, limit, 0)
    expect(dueExtra(byPage, own, checks, 40_999)).toEqual([])
    expect(nextRetry(byPage, [...own, ...checks], 40_999)).toBe(41_000)
  })

  it('a check whose metadata failed stays listed, so a retry reaches it, and blocks no other line', () => {
    const before = drive(fresh(pairUrl), STACK, deps, (_, need) => (need.kind === 'version' && need.tip === B2 ? 'stop' : undefined)).state
    const [first] = extraNeeds(resolve(before))
    const broken = versionSettled(started(before, first), first.key, failed({ kind: 'network' }, 0))
    const { state } = settle(broken, STACK)
    expect(namedPair(state).lines!.checks.map((check) => check?.entry?.state ?? null)).toEqual([null, null, 'done', null])
    expect(extraNeeds(resolve(state)).map(slotId)).toContain(slotId(first))
    expect(slotStatus(state, first).state).toBe('failed')
  })
})

describe('views asked for by a file of the list', () => {
  const resolve = createResolver(deps)
  const ask = (state: State, ...views: ViewName[]) =>
    views.reduce((next, view) => withViewAsked(next, namedPair(next).sides, view), state)

  it('never wants a view that is not available, nor the one shown', () => {
    const none = settle(fresh(url(`&commit=${H2}&base=none`)), STACK).state
    const asked = ask(none, 'interdiff', 'old', 'new')
    expect(namedPair(asked).wanted).toEqual([])
    expect(extraNeeds(resolve(asked))).toEqual(extraNeeds(resolve(none)))
  })

  it('under a focus, the interdiff asked for is the line\'s check: one key, nothing requested again; the old view lists its own commit first', () => {
    const focus = url(`${pairQuery}&only=${N1}&onlyold=${O1}&view=new`)
    const ofOld = `version ${rangeKey(REPO, B1, O1)}`
    const { state } = settle(fresh(focus), STACK)
    expect(ownNeeds(state)).not.toContain(ofOld)
    const interdiff = ask(state, 'interdiff')
    expect(namedPair(interdiff).wanted[0].compared?.need?.key).toBe(namedPair(interdiff).lines?.checks[0]?.need?.key)
    expect(namedPair(interdiff).wanted[0].compared?.entry?.state).toBe('done')
    expect(settle(interdiff, STACK).made).toEqual([])

    // The interdiff, wanted under every view, is the line's check.
    const check = namedPair(interdiff).lines?.checks[0]?.need?.key
    const old = ask(state, 'old')
    expect(extraNeeds(resolve(old)).filter((need) => need.key !== check).map(slotId).slice(0, 2)).toEqual([ofOld, `comparison example/repo@${B1},${B1},${B1},${O1}`])
    expect(ownNeeds(old)).not.toContain(ofOld)
  })
})

describe('rows asked for in full', () => {
  const resolve = createResolver(deps)
  const ROWS: World = { ...STACK, rows: [identicalRow('a.txt')] }
  const WHOLE = `example/repo@${B1},${H1},${B2},${H2}`
  const askRow = (state: State, view: ViewName, key: string) => withRowAsked(state, namedPair(state).sides, view, key)
  const fullOf = (all: readonly Need[]) => all.flatMap((need) => (need.kind === 'full' ? [need.key] : []))

  it('requests a row once its comparison has it, with that comparison\'s request, ahead of the views and the checks; never a row the comparison lacks', () => {
    const early = drive(fresh(url(pairQuery)), ROWS, deps, (_, need) => (need.kind === 'comparison' ? 'stop' : undefined)).state
    const asked = askRow(askRow(early, 'interdiff', 'a.txt'), 'interdiff', 'gone.txt')
    expect(fullOf(extraNeeds(resolve(asked)))).toEqual([])

    const done = drive(asked, ROWS, deps, (_, need) => (need.kind === 'comparison' && need.key !== WHOLE ? 'stop' : undefined)).state
    const extra = extraNeeds(resolve(withViewAsked(done, namedPair(done).sides, 'new')))
    expect(extra[0]).toEqual({ kind: 'full', key: fullRowKey(WHOLE, 'a.txt'), comparison: namedPair(done).compared?.need, row: 'a.txt' })
    expect(fullOf(extra)).toEqual([fullRowKey(WHOLE, 'a.txt')])
    expect(extra.slice(1).map(slotId)).toEqual(expect.arrayContaining([`comparison example/repo@${B2},${B2},${B2},${H2}`]))
  })
})

describe('prefetchLookups', () => {
  const need = (paths: readonly string[], four = [B1, H1, B2, H2]): ComparisonNeed => ({
    kind: 'comparison',
    key: 'k',
    repo: REPO,
    old: { base: four[0], head: four[1] },
    new: { base: four[2], head: four[3] },
    renames: { old: EMPTY_META.renames, new: EMPTY_META.renames },
    exempt: new Set(),
    paths,
  })

  it(`lists the root and every directory above a path, at each distinct commit, shallow first; nothing above ${MAX_PREFETCH_LOOKUPS} lookups`, () => {
    const lookups = prefetchLookups(need(['a/b/c.txt', 'top.txt', 'a/d/e.txt', 'a/b/f.txt'], [B2, B2, B2, H2]))!
    expect(lookups.map(({ commit, dir }) => `${commit[0]}:${dir}`)).toEqual([
      '2:', 'b:', '2:a', 'b:a', '2:a/b', 'b:a/b', '2:a/d', 'b:a/d',
    ])
    expect(lookups.every((lookup) => !('oid' in lookup))).toBe(true)
    expect(prefetchLookups(need([]))!.map(({ dir }) => dir)).toEqual(['', '', '', ''])

    // The root and one directory per path, at four commits.
    const paths = Array.from({ length: MAX_PREFETCH_LOOKUPS / 4 }, (_, i) => `dir${i}/f.txt`)
    expect(prefetchLookups(need(paths.slice(0, -1)))).toHaveLength(MAX_PREFETCH_LOOKUPS)
    expect(prefetchLookups(need(paths))).toBeUndefined()
  })
})
