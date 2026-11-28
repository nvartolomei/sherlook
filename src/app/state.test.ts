import { describe, expect, it } from 'vitest'
import type { CompareOutcome } from '../core/types.ts'
import type { Failure } from './types.ts'
import type { Slot, State } from './state.ts'
import {
  MAX_FINISHED_COMPARISONS,
  MAX_RECENT,
  MIN_RETRY_WAIT_MS,
  cachedRead,
  comparisonDone,
  comparisonFailed,
  comparisonKey,
  comparisonPlanned,
  comparisonRow,
  comparisonWalked,
  dropped,
  failed,
  failureOf,
  fullRowKey,
  fullRowSettled,
  initialState,
  pullKey,
  pullSettled,
  rangeKey,
  rangeSettled,
  retried,
  signedOut,
  slotStatus,
  started,
  trimmed,
  versionSettled,
  versionsKey,
  withChecksAsked,
  withExempt,
  withRecent,
  withShown,
  withToken,
  withSidesShown,
  withUrl,
  withRowAsked,
  withViewAsked,
} from './state.ts'
import { PR, REPO, comparison, found, identicalRow, oid, planned, sha, snapshot, versionFound } from './test-support.ts'

const URL = {
  pull: { kind: 'pull', pr: PR },
  commit: { kind: 'default' },
  base: { kind: 'default' },
  only: { kind: 'absent' },
  onlyOld: { kind: 'absent' },
  view: 'interdiff',
} as const
const TOKEN = 'secret-token-value'
const empty = () => initialState(URL, TOKEN, [])

const NETWORK: Failure = { kind: 'network' }
const FOUR = { b1: sha('1'), h1: sha('2'), b2: sha('3'), h2: sha('4') }
const DONE: CompareOutcome = { kind: 'compared', comparison: comparison(FOUR, []) }
const REFUSED: CompareOutcome = {
  kind: 'refused',
  refusal: { kind: 'tree-unknown', at: 'h2', commit: FOUR.h2, dir: '', why: 'failed' },
}

const KINDS = ['cached', 'pull', 'range', 'version', 'comparison', 'full'] as const
const slot = (kind: Slot['kind'], key = 'k'): Slot => ({ kind, key })

/// Every answer a slot can get, with whether it ends the request.
function answers(kind: Slot['kind'], key: string): ((state: State) => State)[] {
  switch (kind) {
    case 'cached':
      return [(s) => cachedRead(s, key, null), (s) => cachedRead(s, key, snapshot([sha('a')]))]
    case 'pull':
      return [
        (s) => pullSettled(s, key, { state: 'ready', value: snapshot([sha('a')]) }),
        (s) => pullSettled(s, key, failed(NETWORK, 0)),
      ]
    case 'range':
      return [
        (s) => rangeSettled(s, key, { state: 'ready', value: found(sha('0')) }),
        (s) => rangeSettled(s, key, { state: 'ready', value: { kind: 'not-found' } }),
        (s) => rangeSettled(s, key, failed(NETWORK, 0)),
      ]
    case 'version':
      return [
        (s) => versionSettled(s, key, { state: 'ready', value: versionFound(sha('0')) }),
        (s) => versionSettled(s, key, failed(NETWORK, 0)),
      ]
    case 'comparison':
      return [
        (s) => comparisonDone(s, key, DONE),
        (s) => comparisonDone(s, key, REFUSED),
        (s) => comparisonFailed(s, key, NETWORK, 0),
      ]
    case 'full':
      return [
        (s) => fullRowSettled(s, key, { state: 'ready', value: identicalRow('a.txt') }),
        (s) => fullRowSettled(s, key, { state: 'ready', value: null }),
        (s) => fullRowSettled(s, key, failed(NETWORK, 0)),
      ]
  }
}

/// A copy to compare a state against after an update was applied to it.
const copy = (state: State) => structuredClone(state)

describe('keys', () => {
  it('differ when any input differs; fails if two requests with different inputs share a key', () => {
    const repos = [REPO, { owner: 'example', name: 'repo2' }, { owner: 'example2', name: 'repo' }]
    const shas = ['1', '2', '3'].map(sha)
    const pulls = new Set<string>()
    const ranges = new Set<string>()
    const comparisons = new Set<string>()
    const exempts = [new Set<never>(), new Set([oid('a')]), new Set([oid('b')]), new Set([oid('a'), oid('b')])]
    for (const repo of repos) {
      for (const number of [1, 12, 2]) pulls.add(pullKey({ repo, number }))
      for (const tip of shas) for (const head of shas) ranges.add(rangeKey(repo, tip, head))
      for (const b1 of shas) {
        for (const h1 of shas) {
          for (const b2 of shas) {
            for (const h2 of shas) {
              for (const exempt of exempts) {
                comparisons.add(comparisonKey(repo, { base: b1, head: h1 }, { base: b2, head: h2 }, exempt))
              }
            }
          }
        }
      }
    }
    expect(pulls.size).toBe(9)
    expect(ranges.size).toBe(27)
    expect(comparisons.size).toBe(3 * 81 * 4)
  })

  it('have the documented form and do not depend on the order blobs were exempted in', () => {
    expect(pullKey(PR)).toBe('example/repo#7')
    expect(rangeKey(REPO, sha('1'), sha('2'))).toBe(`example/repo@${sha('1')}...${sha('2')}`)
    const old = { base: FOUR.b1, head: FOUR.h1 }
    const next = { base: FOUR.b2, head: FOUR.h2 }
    expect(comparisonKey(REPO, old, next, new Set())).toBe(`example/repo@${sha('1')},${sha('2')},${sha('3')},${sha('4')}`)
    expect(comparisonKey(REPO, old, next, new Set([oid('b'), oid('a')]))).toBe(
      comparisonKey(REPO, old, next, new Set([oid('a'), oid('b')])),
    )
  })
})

describe('a slot', () => {
  it.each(KINDS)('%s: goes missing, loading, answered; fails if a slot can hold two requests', (kind) => {
    for (const answer of answers(kind, 'k')) {
      const state = empty()
      expect(slotStatus(state, slot(kind)).state).toBe('missing')
      const loading = started(state, slot(kind))
      expect(slotStatus(loading, slot(kind)).state).toBe('loading')
      expect(started(loading, slot(kind))).toBe(loading)
      const answered = answer(loading)
      expect(['settled', 'failed']).toContain(slotStatus(answered, slot(kind)).state)
      expect(started(answered, slot(kind))).toBe(answered)
      for (const other of KINDS) {
        if (other !== kind) expect(slotStatus(answered, slot(other)).state, other).toBe('missing')
      }
      expect(slotStatus(answered, slot(kind, 'other')).state).toBe('missing')
    }
  })

  it.each(KINDS)('%s: an answer without a request in flight changes nothing (a late response)', (kind) => {
    for (const answer of answers(kind, 'k')) {
      const state = empty()
      expect(answer(state)).toBe(state)
      const aborted = dropped(started(state, slot(kind)), slot(kind))
      expect(slotStatus(aborted, slot(kind)).state).toBe('missing')
      expect(answer(aborted)).toBe(aborted)
      const answered = answers(kind, 'k')[0](started(state, slot(kind)))
      expect(answer(answered)).toBe(answered)
    }
  })

  it.each(KINDS)('%s: no update mutates the state it was given', (kind) => {
    let state = empty()
    const steps = [
      (s: State) => started(s, slot(kind)),
      (s: State) => comparisonWalked(s, 'k', 3),
      (s: State) => comparisonPlanned(s, 'k', [planned('a'), planned('b')]),
      (s: State) => comparisonRow(s, 'k', 1, identicalRow('b')),
      ...answers(kind, 'k').slice(0, 1),
      (s: State) => retried(s, [slot(kind)]),
      (s: State) => dropped(s, slot(kind)),
      (s: State) => withExempt(s, [oid('a')]),
      (s: State) => withRecent(s, { url: 'u', title: 't' }),
      (s: State) => withToken(s, 'other'),
      (s: State) => withUrl(s, { ...URL, base: { kind: 'none' } }),
      (s: State) => signedOut(s),
    ]
    for (const step of steps) {
      const before = copy(state)
      const next = step(state)
      expect(state).toEqual(before)
      state = next
    }
  })
})

describe('a pull request entry', () => {
  const key = pullKey(PR)
  const first = snapshot([sha('a')])
  const second = snapshot([sha('a'), sha('b')])
  const fetched = (state: State, value = first) =>
    pullSettled(started(state, slot('pull', key)), key, { state: 'ready', value })

  it('keeps the fetched snapshot as the cached one while it is fetched again, and after that fetch fails', () => {
    const again = started(dropped(fetched(empty()), slot('pull', key)), slot('pull', key))
    expect(again.pulls.get(key)).toEqual({ cached: first, fetch: { state: 'loading' } })
    const failedAgain = pullSettled(again, key, failed(NETWORK, 0))
    expect(failedAgain.pulls.get(key)?.cached).toBe(first)
    const third = pullSettled(started(dropped(failedAgain, slot('pull', key)), slot('pull', key)), key, {
      state: 'ready',
      value: second,
    })
    expect(third.pulls.get(key)).toEqual({ cached: first, fetch: { state: 'ready', value: second } })
  })

  it('reads the cache once; fails if a cache answer replaces a snapshot fetched since', () => {
    const reading = started(empty(), slot('cached', key))
    const refetching = dropped(fetched(reading), slot('pull', key))
    expect(refetching.pulls.get(key)?.cached).toBe(first)
    expect(cachedRead(refetching, key, second)).toBe(refetching)
    expect(slotStatus(refetching, slot('cached', key)).state).toBe('settled')

    const miss = cachedRead(reading, key, null)
    expect(slotStatus(miss, slot('cached', key)).state).toBe('settled')
    expect(dropped(miss, slot('cached', key))).toBe(miss)
    expect(dropped(miss, slot('pull', key))).toBe(miss)
  })

  it('leaves no entry behind when its only request is dropped', () => {
    expect(dropped(started(empty(), slot('pull', key)), slot('pull', key)).pulls.size).toBe(0)
    expect(dropped(started(empty(), slot('cached', key)), slot('cached', key)).pulls.size).toBe(0)
  })
})

describe('a comparison entry', () => {
  const running = () => started(empty(), slot('comparison'))
  const entry = (state: State) => state.comparisons.get('k')

  it('collects what the observer reports, row by row', () => {
    let state = comparisonWalked(running(), 'k', 4)
    expect(entry(state)).toEqual({ state: 'loading', listings: 4, partial: null })
    expect(comparisonRow(state, 'k', 0, identicalRow('a'))).toBe(state)
    state = comparisonPlanned(state, 'k', [planned('a'), planned('b')])
    expect(entry(state)).toMatchObject({ listings: 4, partial: { rows: [null, null] } })
    state = comparisonRow(state, 'k', 1, identicalRow('b'))
    expect(entry(state)).toMatchObject({ partial: { planned: [planned('a'), planned('b')], rows: [null, identicalRow('b')] } })
    for (const index of [-1, 2, 0.5, Number.NaN]) expect(comparisonRow(state, 'k', index, identicalRow('a'))).toBe(state)
  })

  it('keeps the reported rows when it fails, with the retry time of a rate limit', () => {
    let state = comparisonPlanned(running(), 'k', [planned('a'), planned('b')])
    state = comparisonRow(state, 'k', 0, identicalRow('a'))
    const limited = comparisonFailed(state, 'k', { kind: 'rate-limited', resetAt: 50_000 }, 0)
    expect(entry(limited)).toEqual({
      state: 'failed',
      failure: { kind: 'rate-limited', resetAt: 50_000 },
      retryAt: 51_000,
      partial: { planned: [planned('a'), planned('b')], rows: [identicalRow('a'), null] },
    })
    expect(comparisonRow(limited, 'k', 1, identicalRow('b'))).toBe(limited)
    expect(comparisonWalked(limited, 'k', 9)).toBe(limited)
  })

  const finished = (count: number) => {
    let state = comparisonFailed(started(empty(), slot('comparison', 'failed')), 'failed', NETWORK, 0)
    state = started(state, slot('comparison', 'running'))
    for (let i = 0; i < count; i++) {
      state = comparisonDone(started(state, slot('comparison', `done${i}`)), `done${i}`, DONE)
    }
    return state
  }

  it(`withShown lists the ${MAX_FINISHED_COMPARISONS} comparisons the page named last, each once, the latest last`, () => {
    let state = empty()
    for (let i = 0; i < MAX_FINISHED_COMPARISONS + 3; i++) state = withShown(state, `done${i}`)
    expect(state.shown).toEqual(Array.from({ length: MAX_FINISHED_COMPARISONS }, (_, i) => `done${i + 3}`))
    expect(withShown(state, state.shown.at(-1)!)).toBe(state)
    const again = withShown(state, 'done5')
    expect(again.shown).toHaveLength(MAX_FINISHED_COMPARISONS)
    expect(again.shown.at(-1)).toBe('done5')
    expect(again.shown.filter((key) => key === 'done5')).toHaveLength(1)
  })

  it('trimmed keeps what the page showed last, what the URL needs and every unfinished comparison; fails if another finished one stays', () => {
    const count = 3 * MAX_FINISHED_COMPARISONS
    let state = finished(count)
    for (let i = 0; i < count; i += 3) state = withShown(state, `done${i}`)
    const needed = [slot('comparison', 'done1'), slot('comparison', 'done4'), slot('version', 'done2'), slot('comparison', 'absent')]
    const after = trimmed(state, needed)
    const kept = new Set(['failed', 'running', 'done1', 'done4', ...state.shown])
    expect(state.shown).toHaveLength(MAX_FINISHED_COMPARISONS)
    expect(new Set(after.comparisons.keys())).toEqual(kept)
    expect(trimmed(after, needed)).toBe(after)
    expect(new Set(trimmed(after, []).comparisons.keys())).toEqual(new Set(['failed', 'running', ...state.shown]))
  })

  it('trimmed forgets no comparison the URL needs, however many; fails if a needed one would be requested again', () => {
    const count = 5 * MAX_FINISHED_COMPARISONS
    const state = finished(count)
    const needed = Array.from({ length: count }, (_, i) => slot('comparison', `done${i}`))
    expect(trimmed(state, needed)).toBe(state)
  })

  it('trimmed forgets a finished row in full with its comparison, and no other; one in flight is aborted, not trimmed', () => {
    let state = withShown(finished(2), 'done0')
    const rows = { kept: fullRowKey('done0', 'a'), gone: fullRowKey('done1', 'a'), running: fullRowKey('done1', 'b') }
    for (const key of [rows.kept, rows.gone]) state = fullRowSettled(started(state, slot('full', key)), key, { state: 'ready', value: null })
    state = started(state, slot('full', rows.running))
    const after = trimmed(state, [])
    expect([...after.comparisons.keys()]).not.toContain('done1')
    expect(new Set(after.fullRows.keys())).toEqual(new Set([rows.kept, rows.running]))
    expect(trimmed(after, [])).toBe(after)
  })
})

describe('retry', () => {
  it('drops failed slots and refusals among the slots named, and nothing else', () => {
    let state = empty()
    const fail: Record<Slot['kind'], (s: State, key: string) => State> = {
      cached: (s) => s,
      pull: (s, key) => pullSettled(s, key, failed(NETWORK, 0)),
      range: (s, key) => rangeSettled(s, key, failed(NETWORK, 0)),
      version: (s, key) => versionSettled(s, key, failed(NETWORK, 0)),
      comparison: (s, key) => comparisonFailed(s, key, NETWORK, 0),
      full: (s, key) => fullRowSettled(s, key, failed(NETWORK, 0)),
    }
    for (const kind of KINDS) {
      for (const key of ['named', 'unnamed']) state = fail[kind](started(state, slot(kind, key)), key)
      state = started(state, slot(kind, 'loading'))
      if (kind !== 'cached') state = answers(kind, 'ok')[0](started(state, slot(kind, 'ok')))
    }
    state = comparisonDone(started(state, slot('comparison', 'refused')), 'refused', REFUSED)

    const named = KINDS.flatMap((kind) => ['named', 'loading', 'ok', 'refused'].map((key) => slot(kind, key)))
    const after = retried(state, named)
    for (const kind of KINDS) {
      if (kind !== 'cached') {
        expect(slotStatus(after, slot(kind, 'named')).state, kind).toBe('missing')
        expect(slotStatus(after, slot(kind, 'unnamed')).state, kind).toBe('failed')
        expect(slotStatus(after, slot(kind, 'ok')).state, kind).toBe('settled')
      }
      expect(slotStatus(after, slot(kind, 'loading')).state, kind).toBe('loading')
    }
    expect(slotStatus(after, slot('comparison', 'refused')).state).toBe('missing')
    expect(retried(after, named)).toBe(after)
  })
})

describe('failures', () => {
  it('reads a GitHubError by its name and calls anything else internal', () => {
    const error = Object.assign(new Error('x'), { name: 'GitHubError', failure: { kind: 'sso' } })
    expect(failureOf(error)).toEqual({ kind: 'sso' })
    expect(failureOf(new TypeError('boom'))).toEqual({ kind: 'internal', message: 'boom' })
    expect(failureOf('text')).toEqual({ kind: 'internal', message: 'text' })
    expect(failureOf(Object.assign(new Error('no failure'), { name: 'GitHubError' }))).toEqual({
      kind: 'internal',
      message: 'no failure',
    })
  })

  it(`retries by itself only a rate limit that has a reset time: one second after it, and no sooner than ${MIN_RETRY_WAIT_MS} ms after the failure`, () => {
    const now = 1_000_000
    const retryAt = (resetAt: number) => failed({ kind: 'rate-limited', resetAt }, now).retryAt
    expect(retryAt(now + 60_000)).toBe(now + 61_000)
    // A clock ahead of GitHub's reads the reset time as past. A retry due
    // at once would be refused with the same time, and due at once again.
    for (const resetAt of [now - 60_000, now - 1000, now, now + MIN_RETRY_WAIT_MS - 1001]) {
      expect(retryAt(resetAt), `reset at ${resetAt - now}`).toBe(now + MIN_RETRY_WAIT_MS)
    }
    const others: Failure[] = [
      { kind: 'rate-limited', resetAt: null }, { kind: 'network' }, { kind: 'unauthorized' }, { kind: 'sso' },
      { kind: 'forbidden' }, { kind: 'not-found' }, { kind: 'http', status: 502 }, { kind: 'malformed' },
      { kind: 'graphql', messages: ['m'] }, { kind: 'internal', message: 'm' },
    ]
    for (const failure of others) expect(failed(failure, 0), failure.kind).toEqual({ state: 'failed', failure, retryAt: null })
  })
})

describe('local data', () => {
  it(`lists a fetched pull request first and once, ${MAX_RECENT} at most`, () => {
    let state = empty()
    for (let i = 0; i < MAX_RECENT + 2; i++) state = withRecent(state, { url: `u${i}`, title: `t${i}` })
    expect(state.recent).toHaveLength(MAX_RECENT)
    expect(state.recent[0]).toEqual({ url: `u${MAX_RECENT + 1}`, title: `t${MAX_RECENT + 1}` })
    expect(withRecent(state, state.recent[0])).toBe(state)
    const moved = withRecent(state, { url: 'u5', title: 'renamed' })
    expect(moved.recent).toHaveLength(MAX_RECENT)
    expect(moved.recent[0]).toEqual({ url: 'u5', title: 'renamed' })
    expect(moved.recent.filter((entry) => entry.url === 'u5')).toHaveLength(1)
  })

  it('signs out to a state with the URL and nothing else; fails if the token or a result survives', () => {
    let state = withChecksAsked(withExempt(withRecent(empty(), { url: 'u', title: 't' }), [oid('a')]), 'asked')
    state = withViewAsked(withShown(state, 'shown'), 'sides', 'new')
    for (const kind of KINDS) state = answers(kind, 'k')[0](started(state, slot(kind)))
    const out = signedOut(state)
    expect(out).toEqual(initialState(URL, null, []))
    expect(JSON.stringify([out, [...out.pulls], [...out.ranges], [...out.versions], [...out.comparisons]])).not.toContain(TOKEN)
  })

  it('a new token keeps no answer of a request, whatever it was; a fetched snapshot stays as the cached one, and the reviewer\'s choices stay', () => {
    let state = withChecksAsked(withExempt(withRecent(empty(), { url: 'u', title: 't' }), [oid('a')]), 'asked')
    state = withViewAsked(withShown(state, 'shown'), 'sides', 'new')
    for (const kind of KINDS) {
      answers(kind, '').forEach((_, i) => {
        state = answers(kind, `k${i}`)[i](started(state, slot(kind, `k${i}`)))
      })
      state = started(state, slot(kind, 'loading'))
    }
    const after = withToken(state, 'other')
    expect(after.token).toBe('other')
    for (const kind of KINDS) {
      if (kind === 'cached') continue
      for (const key of ['k0', 'k1', 'k2', 'loading']) expect(slotStatus(after, slot(kind, key)).state, `${kind} ${key}`).toBe('missing')
    }
    // k0: a cache miss, then fetched. k1: cached, then a failed fetch.
    expect([...after.pulls]).toEqual([
      ['k0', { cached: snapshot([sha('a')]) }],
      ['k1', { cached: snapshot([sha('a')]) }],
      ['loading', { cached: 'reading' }],
    ])
    expect(after.shown).toEqual([])
    expect([after.url, after.recent, after.exempt, after.checksAsked, after.asked]).toEqual([
      state.url,
      state.recent,
      state.exempt,
      state.checksAsked,
      state.asked,
    ])
  })

  it('remembers which commit lists were asked to be checked, by their versions', () => {
    const [old, next] = [{ base: FOUR.b1, head: FOUR.h1 }, { base: FOUR.b2, head: FOUR.h2 }]
    const key = versionsKey(REPO, old, next)
    expect(key).toBe(`example/repo@${FOUR.b1},${FOUR.h1},${FOUR.b2},${FOUR.h2}`)
    expect(comparisonKey(REPO, old, next, new Set())).toBe(key)
    const asked = withChecksAsked(empty(), key)
    expect([...asked.checksAsked]).toEqual([key])
    expect(withChecksAsked(asked, key)).toBe(asked)
    expect(empty().checksAsked.size).toBe(0)
  })

  it('remembers the views and rows asked for of one set of sides: asking for other sides, or showing them, forgets the first', () => {
    const views = withViewAsked(withViewAsked(empty(), 'A', 'new'), 'A', 'old')
    const asked = withRowAsked(withRowAsked(withRowAsked(views, 'A', 'new', 'x'), 'A', 'new', 'y'), 'A', 'old', 'x')
    const rows = new Map([['new', new Set(['x', 'y'])], ['old', new Set(['x'])]])
    expect(asked.asked).toEqual({ sides: 'A', views: new Set(['new', 'old']), rows })
    expect(withViewAsked(asked, 'A', 'new')).toBe(asked)
    expect(withRowAsked(asked, 'A', 'new', 'y')).toBe(asked)
    expect(withViewAsked(asked, 'B', 'interdiff').asked).toEqual({ sides: 'B', views: new Set(['interdiff']), rows: new Map() })
    expect(withRowAsked(asked, 'B', 'new', 'x').asked).toEqual({ sides: 'B', views: new Set(), rows: new Map([['new', new Set(['x'])]]) })
    expect(withSidesShown(asked, 'A')).toBe(asked)
    expect(withSidesShown(asked, 'B').asked).toBeNull()
    expect(withSidesShown(asked, null).asked).toBeNull()
    const none = empty()
    expect(withSidesShown(none, 'A')).toBe(none)
  })

  it('adds exempt blobs as a set', () => {
    const state = withExempt(empty(), [oid('a'), oid('b')])
    expect([...state.exempt]).toEqual([oid('a'), oid('b')])
    expect(withExempt(state, [oid('b')])).toBe(state)
    expect(withExempt(state, [])).toBe(state)
  })
})
