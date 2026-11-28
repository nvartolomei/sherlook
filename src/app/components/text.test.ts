import { describe, expect, it } from 'vitest'
import type {
  CommitInfo,
  CommitPairing,
  CommitRole,
  CommitSha,
  ConflictItem,
  Delta,
  Fallback,
  FileKind,
  NotComparedReason,
  ObjectId,
  Refusal,
  Region,
  RowLabel,
  RowStatus,
  SideAction,
  Summary,
  UnknownWhy,
} from '../../core/types.ts'
import type { CandidateTip, HeadRow, HistoryNote, Separator } from '../../history/types.ts'
import type {
  CommitCheck,
  CommitsView,
  Failure,
  FetchState,
  FocusView,
  PartialRows,
  ResultView,
  VersionView,
  ViewName,
} from '../types.ts'
import type { LineEnding } from './format.ts'
import type { CheckFound, ConflictPart, FailureRemedy, SideName, Words } from './text.ts'
import * as text from './text.ts'

const sha = (digit: string): CommitSha => digit.repeat(40) as CommitSha
const oid = (digit: string): ObjectId => digit.repeat(40) as ObjectId
const HOSTILE = '<img src=x onerror=alert(1)>'
const { WHOLE, FOCUSED } = text
const PURE_REBASE = 'Pure rebase: no differences'
const SAME_BASE = 'No differences: both versions have the same content'
const SAME_PARENT = 'No differences: both commits make the same change'
const ONE_SIDE = 'The new version changes nothing against its base'

/// The four commits of two versions on different bases, of two on one
/// base, and of a new version compared with no old one.
const REBASED = { b1: sha('1'), h1: sha('2'), b2: sha('3'), h2: sha('4') }
const ONE_BASE = { ...REBASED, b2: REBASED.b1 }
const NO_OLD = { ...REBASED, b1: REBASED.b2, h1: REBASED.b2 }

const VIEW_NAMES: readonly ViewName[] = ['interdiff', 'new', 'old']

/// A sentence about whole versions with the nouns of a focus in their place.
function focused(sentence: string): string {
  return sentence
    .replace(/by the target branch/g, 'between the two parents')
    .replace(/target branch/g, 'new parent')
    .replace(/\bversion/g, 'commit')
    .replace(/\bbase\b/g, 'parent')
}

/// A small seeded generator (mulberry32), so a failure can be replayed.
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/// What every sentence must be: text, with no value that failed to print.
function expectSentence(sentence: string | null): asserts sentence is string {
  expect(typeof sentence).toBe('string')
  expect((sentence as string).trim()).not.toBe('')
  expect(sentence).not.toMatch(/undefined|\bnull\b|NaN|\[object/)
  expect(sentence).not.toMatch(/no changes/i)
}

function expectDistinct(sentences: readonly string[]): void {
  expect(new Set(sentences).size).toBe(sentences.length)
}

// The tables below are typed `Record<member, ...>`: a union member without
// an entry is a type error, so each test covers its whole union.

const FAILURES: Record<Failure['kind'], Failure> = {
  unauthorized: { kind: 'unauthorized' },
  sso: { kind: 'sso' },
  'rate-limited': { kind: 'rate-limited', resetAt: Date.UTC(2026, 2, 9, 14, 5, 9) },
  forbidden: { kind: 'forbidden' },
  'not-found': { kind: 'not-found' },
  network: { kind: 'network' },
  http: { kind: 'http', status: 502 },
  graphql: { kind: 'graphql', messages: ['first message', 'second message'] },
  malformed: { kind: 'malformed' },
  aborted: { kind: 'aborted' },
  internal: { kind: 'internal', message: 'x is not a function' },
}

describe('failures', () => {
  it('has a different sentence for every failure, with or without a token', () => {
    for (const hasToken of [true, false]) {
      const sentences = Object.values(FAILURES).map((failure) => text.failureText(failure, hasToken, 'UTC'))
      sentences.forEach(expectSentence)
      expectDistinct(sentences)
    }
  })

  it('says of each failure what happened, line by line', () => {
    const say = (failure: Failure): string => text.failureText(failure, true, 'UTC')
    expect(say(FAILURES.unauthorized)).toBe('Token invalid or expired')
    expect(say(FAILURES.sso)).toBe('Authorize this token for the organization')
    expect(say(FAILURES['not-found'])).toContain('Not found, or the token has no access')
    expect(say(FAILURES['rate-limited'])).toBe('GitHub rate limit reached; it resets at 14:05:09')
    expect(say({ kind: 'rate-limited', resetAt: null })).toBe('GitHub rate limit reached')
    expect(say(FAILURES.network)).toContain('Network error')
    expect(say(FAILURES.forbidden)).toMatch(/forbidden.*403/i)
    expect(say(FAILURES.http)).toContain('502')
    expect(say(FAILURES.graphql)).toContain('first message; second message')
    expect(say({ kind: 'graphql', messages: [] })).toBe('GitHub GraphQL error')
    expect(say(FAILURES.malformed)).toMatch(/malformed/i)
    expect(say(FAILURES.internal)).toContain('x is not a function')
  })

  it('asks for a token, and does not call a missing one invalid, when none is stored', () => {
    expect(text.failureText(FAILURES.unauthorized, false)).toBe(text.NEEDS_TOKEN)
    for (const failure of Object.values(FAILURES)) {
      if (failure.kind !== 'unauthorized') expect(text.failureText(failure, false, 'UTC')).toBe(text.failureText(failure, true, 'UTC'))
    }
  })

  it('passes messages from outside through unchanged, as text for a text node', () => {
    expect(text.failureText({ kind: 'graphql', messages: [HOSTILE] }, true)).toBe(`GitHub GraphQL error: ${HOSTILE}`)
    expect(text.failureText({ kind: 'internal', message: HOSTILE }, true)).toBe(`Internal error: ${HOSTILE}`)
  })

  it('names a remedy for every failure: a token, an authorization, a wait, a retry, or nothing to press', () => {
    const remedies: Record<Failure['kind'], FailureRemedy> = {
      unauthorized: 'token',
      sso: 'authorize',
      'rate-limited': 'wait',
      forbidden: 'retry',
      'not-found': 'none',
      network: 'retry',
      http: 'retry',
      graphql: 'retry',
      malformed: 'retry',
      aborted: 'none',
      internal: 'retry',
    }
    for (const failure of Object.values(FAILURES)) expect(text.failureRemedy(failure)).toBe(remedies[failure.kind])
  })

  it('announces a retry only when the session will make one', () => {
    expect(text.retryText(null)).toBeNull()
    expect(text.retryText(Date.UTC(2026, 2, 9, 14, 5, 9), 'UTC')).toBe('Retrying by itself at 14:05:09')
  })

  it('gives a notice one time of day: a rate limit that will be retried names the retry and not the reset as well', () => {
    const retryAt = Date.UTC(2026, 2, 9, 14, 5, 11)
    expect(text.failureNotice(FAILURES['rate-limited'], retryAt, true, 'UTC')).toEqual({
      sentence: 'GitHub rate limit reached',
      retry: 'Retrying by itself at 14:05:11',
    })
    expect(text.failureNotice(FAILURES['rate-limited'], null, true, 'UTC')).toEqual({
      sentence: 'GitHub rate limit reached; it resets at 14:05:09',
      retry: null,
    })
    for (const failure of Object.values(FAILURES)) {
      for (const at of [null, retryAt]) {
        const { sentence, retry } = text.failureNotice(failure, at, true, 'UTC')
        expect(`${sentence} ${retry ?? ''}`.match(/\d\d:\d\d:\d\d/g) ?? [], failure.kind).toHaveLength(failure.kind === 'rate-limited' ? 1 : at === null ? 0 : 1)
        if (failure.kind !== 'rate-limited') expect(sentence).toBe(text.failureText(failure, true, 'UTC'))
      }
    }
  })

  it('prints a failure that several parts share once, at the first part that has it; a sentence at two parts falsifies this', () => {
    const next = random(12)
    const pool: (text.FailedPart | null)[] = [
      null,
      { failure: FAILURES.network, retryAt: null },
      { failure: FAILURES['rate-limited'], retryAt: 5 },
      { failure: FAILURES['rate-limited'], retryAt: null },
      { failure: FAILURES.http, retryAt: null },
      { failure: { kind: 'http', status: 500 }, retryAt: null },
    ]
    for (let i = 0; i < 300; i++) {
      const parts = Array.from({ length: Math.floor(next() * 6) }, () => pool[Math.floor(next() * pool.length)])
      const printed = text.printedOnce(parts, true)
      expect(printed).toHaveLength(parts.length)
      const notice = (part: text.FailedPart): string => JSON.stringify(text.failureNotice(part.failure, part.retryAt, true, 'UTC'))
      const seen = new Set<string>()
      parts.forEach((part, index) => {
        if (part === null) return expect(printed[index]).toBe(false)
        expect(printed[index], `part ${index}`).toBe(!seen.has(notice(part)))
        seen.add(notice(part))
      })
    }
    const network = { failure: FAILURES.network, retryAt: null }
    expect(text.printedOnce([network, network, null, network], true)).toEqual([true, false, false, false])
  })

  it('answers a kind the types did not foresee with words, not an exception', () => {
    const odd = { kind: 'from-a-newer-version' } as unknown as Failure
    expectSentence(text.failureText(odd, true))
    expect(text.failureRemedy(odd)).toBe('retry')
  })
})

const FETCHES: Record<FetchState['state'], FetchState> = {
  'needs-token': { state: 'needs-token' },
  loading: { state: 'loading' },
  failed: { state: 'failed', failure: FAILURES.network, retryAt: null },
  done: { state: 'done' },
}

describe('the fetch of the pull request', () => {
  it('has a sentence for every state but done; a fetch that failed or waits for a token says only that it is not loaded, and leaves why to the notice that has it', () => {
    expectSentence(text.fetchText(FETCHES.loading))
    expect(text.fetchText(FETCHES['needs-token'])).toBe('Pull request not loaded')
    expect(text.fetchText(FETCHES.failed)).toBe('Pull request not loaded')
    expect(text.fetchText(FETCHES.failed)).not.toBe(text.fetchText(FETCHES.loading))
    expect(text.fetchText(FETCHES.done)).toBeNull()
    for (const failure of Object.values(FAILURES)) {
      const sentence = text.fetchText({ state: 'failed', failure, retryAt: null })
      expect(sentence).not.toContain(text.failureText(failure, true, 'UTC'))
      expect(sentence).not.toContain(text.NEEDS_TOKEN)
    }
  })

  it('says a cached history is cached in every state where the fetch has not answered, and nothing once it is from the network', () => {
    for (const fetch of Object.values(FETCHES)) {
      expect(text.historySourceText('network', fetch)).toBeNull()
      const cached = text.historySourceText('cache', fetch)
      if (fetch.state === 'done') expect(cached).toBeNull()
      else expect(cached).toContain('from the cache')
    }
    expect(text.historySourceText('cache', FETCHES.loading)).not.toBe(text.historySourceText('cache', FETCHES.failed))
  })
})

const WHYS: Record<UnknownWhy, true> = { missing: true, mismatch: true, failed: true }
const ROLES: Record<CommitRole, string> = { b1: 'the old base', h1: 'the old version', b2: 'the new base', h2: 'the new version' }

describe('refusals', () => {
  it('names the directory or the root, the role and the commit, for every role and reason; never files added or removed', () => {
    const sentences: string[] = []
    for (const at of Object.keys(ROLES) as CommitRole[]) {
      for (const why of Object.keys(WHYS) as UnknownWhy[]) {
        for (const dir of ['', 'src/app']) {
          const refusal: Refusal = { kind: 'tree-unknown', at, commit: sha('c'), dir, why }
          const sentence = text.refusalText(refusal, WHOLE)
          expectSentence(sentence)
          expect(sentence.startsWith('Comparison refused: the listing of ')).toBe(true)
          expect(sentence).toContain(dir === '' ? 'the root' : 'src/app')
          expect(sentence).toContain(`in ${ROLES[at]} (ccccccc) could not be read`)
          expect(sentence).toContain(text.unknownWhyText(why))
          expect(sentence).not.toMatch(/added|removed|identical|unchanged|equals|no differences|nothing differs/i)
          sentences.push(sentence)
        }
      }
    }
    expectDistinct(sentences)
  })

  it('prints a directory name as it is', () => {
    expect(text.refusalText({ kind: 'tree-unknown', at: 'h2', commit: sha('c'), dir: HOSTILE, why: 'failed' }, WHOLE)).toContain(HOSTILE)
  })

  it('names the four roles differently, in sentences and over columns', () => {
    const roles = Object.keys(ROLES) as CommitRole[]
    expect(roles.map((role) => text.sideName(role, WHOLE))).toEqual(roles.map((role) => ROLES[role]))
    expectDistinct(roles.map((role) => text.sideName(role, WHOLE)))
    const heads = roles.map((role) => text.commitText(role, sha('a'), WHOLE))
    expect(heads).toEqual(['old base aaaaaaa', 'old aaaaaaa', 'new base aaaaaaa', 'new aaaaaaa'])
  })

  it('names the four roles of a focus as commits and their parents', () => {
    const roles = Object.keys(ROLES) as CommitRole[]
    expect(roles.map((role) => text.sideName(role, FOCUSED))).toEqual(['the old parent', 'the old commit', 'the new parent', 'the new commit'])
    expect(roles.map((role) => text.commitText(role, sha('a'), FOCUSED))).toEqual([
      'old parent aaaaaaa',
      'old aaaaaaa',
      'new parent aaaaaaa',
      'new aaaaaaa',
    ])
  })
})

const TIPS: Record<CandidateTip['source'], CandidateTip> = {
  'pr-base': { sha: sha('d'), source: 'pr-base' },
  'base-push': { sha: sha('d'), source: 'base-push' },
  'earlier-target': { sha: sha('d'), source: 'earlier-target' },
}

const VERSIONS: Record<VersionView['state'], VersionView> = {
  empty: { state: 'empty', at: sha('b') },
  resolving: { state: 'resolving' },
  failed: { state: 'failed', failure: FAILURES.network, retryAt: null },
  unavailable: { state: 'unavailable' },
  based: { state: 'based', version: { base: sha('b'), head: sha('a') }, tip: TIPS['base-push'], ownCommits: 3, behind: 12 },
}

describe('versions', () => {
  it('has a different sentence for every state of a version', () => {
    const sentences = Object.values(VERSIONS).map((view) => text.versionText(view, sha('a')))
    sentences.forEach(expectSentence)
    expectDistinct(sentences)
    expectSentence(text.versionText({ state: 'empty', at: null }, null))
  })

  it('says why a head has no base in the reader\'s words, naming the head; the history row disabled for it gives the same two reasons', () => {
    expect(text.versionText(VERSIONS.unavailable, sha('a'))).toBe(
      'No base found for aaaaaaa: the commit is no longer on GitHub, or shares no history with the target branch',
    )
    expectSentence(text.unavailableText(null))
    const reasons = text.unavailableText(sha('a')).split(': ')[1]
    expect(text.disabledRowText(true)).toBe(`no base found: ${reasons}`)
    expect(text.disabledRowText(false)).toBe(text.DISABLED_ROW)
    expect(text.unavailableText(sha('a'))).not.toMatch(/recorded|tip|yields/)
  })

  it('says of a version that failed only that it is not loaded: the failure is printed once, by a notice', () => {
    for (const failure of Object.values(FAILURES)) {
      expect(text.versionText({ state: 'failed', failure, retryAt: null }, sha('a'))).toBe(text.NOT_LOADED)
    }
  })

  it('prints a based version\'s commits, base, commits behind and tip, with the tip\'s source', () => {
    expect(text.versionText(VERSIONS.based, sha('a'))).toBe(
      '3 commits on base bbbbbbb; 12 behind target (target tip ddddddd: a force push of the target branch)',
    )
    const one: VersionView = { state: 'based', version: { base: sha('b'), head: sha('a') }, tip: TIPS['pr-base'], ownCommits: 1, behind: 0 }
    expect(text.versionText(one, sha('a'))).toContain('1 commit on base bbbbbbb; at the target tip (target tip ddddddd: ')
    expectDistinct(Object.values(TIPS).map((tip) => text.tipSourceText(tip.source)))
  })

  it('gives the page the same words in parts, so the base can be a link', () => {
    const based = VERSIONS.based as Extract<VersionView, { state: 'based' }>
    expect(text.ownCommitsText(based)).toBe('3 commits on base')
    expect(text.behindText(based)).toBe('12 behind target')
    expect(text.behindText({ ...based, behind: 0 })).toBe('at the target tip')
    expect(text.tipText(based.tip)).toBe('target tip ddddddd: a force push of the target branch')
  })

})

function summary(identical: number, changed: number, conflict: number, notCompared: number, verdict: Summary['verdict']): Summary {
  return {
    rows: identical + changed + conflict + notCompared,
    counts: { identical, changed, conflict, 'not-compared': notCompared },
    added: 5,
    addedFromUpstream: 2,
    removed: 3,
    verdict,
  }
}

function partial(done: number, total: number): PartialRows {
  const planned = Array.from({ length: total }, (_, i) => ({ key: `k${i}`, path: `f${i}.txt`, paths: { base: `f${i}.txt`, upstream: `f${i}.txt`, old: `f${i}.txt`, new: `f${i}.txt` } }))
  const slots = { o: null, a: null, u: null, n: null }
  const rows = planned.map((row, i) => (i < done ? { ...row, slots, labels: [], status: 'identical' as const, by: 'entry' as const } : null))
  return { planned, rows }
}

const four = { b1: sha('1'), h1: sha('2'), b2: sha('3'), h2: sha('4') }
const refusal: Refusal = { kind: 'tree-unknown', at: 'h1', commit: sha('2'), dir: '', why: 'missing' }

const RESULTS: Record<ResultView['state'], ResultView> = {
  pending: { state: 'pending' },
  blocked: { state: 'blocked' },
  loading: { state: 'loading', listings: 4, partial: null },
  failed: { state: 'failed', failure: FAILURES['rate-limited'], retryAt: null, partial: partial(2, 5) },
  refused: { state: 'refused', refusal },
  ready: { state: 'ready', comparison: { commits: four, renamesFollowed: true, upstreamRenamesFollowed: true, rows: [], summary: summary(0, 0, 0, 0, 'equal') } },
}

describe('the state of the comparison', () => {
  it('has a different sentence for every state', () => {
    const sentences = Object.values(RESULTS).map((result) => text.resultText(result, WHOLE))
    sentences.forEach(expectSentence)
    expectDistinct(sentences)
  })

  it('never says the versions are equal, or that nothing differs, for a result that is not ready', () => {
    const unfinished: ResultView[] = [
      RESULTS.pending,
      RESULTS.blocked,
      RESULTS.loading,
      { state: 'loading', listings: 9, partial: partial(0, 3) },
      { state: 'loading', listings: 9, partial: partial(3, 3) },
      RESULTS.failed,
      { state: 'failed', failure: FAILURES.network, retryAt: null, partial: null },
      { state: 'failed', failure: FAILURES.network, retryAt: null, partial: partial(4, 4) },
      RESULTS.refused,
    ]
    for (const result of unfinished) {
      for (const words of [WHOLE, FOCUSED]) {
        expect(text.resultText(result, words)).not.toMatch(
          /equal|pure rebase|no differences|no changes|identical|unchanged|same (content|change)|nothing (changed|differs)/i,
        )
      }
    }
  })

  it('says of a result that waits only what is true of every wait: it names no version or commit as loading, since a focus waits under two loaded versions', () => {
    expect(text.resultText(RESULTS.pending, WHOLE)).toBe('Not compared yet')
    expect(text.resultText(RESULTS.pending, FOCUSED)).toBe(text.resultText(RESULTS.pending, WHOLE))
    expect(text.resultText(RESULTS.pending, WHOLE)).not.toMatch(/version|commit|loading/i)
  })

  it('names the side a refusal is at in the words of the comparison', () => {
    expect(text.resultText(RESULTS.refused, FOCUSED)).toContain('in the old commit (2222222) could not be read')
    expect(text.resultText(RESULTS.refused, FOCUSED)).toBe(focused(text.resultText(RESULTS.refused, WHOLE)))
  })

  it('reports progress from the directories read, then from the files compared', () => {
    expect(text.resultText(RESULTS.loading, WHOLE)).toBe('Listing files: 4 directories read')
    expect(text.resultText({ state: 'loading', listings: 1, partial: null }, WHOLE)).toBe('Listing files: 1 directory read')
    expect(text.resultText({ state: 'loading', listings: 9, partial: partial(2, 5) }, WHOLE)).toBe('Comparing files: 2 of 5 files')
    expect(text.resultText({ state: 'loading', listings: 9, partial: partial(0, 1) }, WHOLE)).toBe('Comparing files: 0 of 1 file')
    expect(text.progressOf(partial(2, 5))).toEqual({ done: 2, total: 5 })
    expect(text.progressOf(partial(0, 0))).toEqual({ done: 0, total: 0 })
    expect(text.resultText(RESULTS.failed, WHOLE)).toContain('2 of 5 files loaded')
    expect(text.resultText(RESULTS.failed, WHOLE)).toContain('not loaded')
    expect(text.resultText(RESULTS.refused, WHOLE)).toBe(text.refusalText(refusal, WHOLE))
  })

  it('reads "loading" for a row without a result while the comparison runs and "not loaded" once it failed', () => {
    expect(text.unloadedRowText('loading')).toBe('loading')
    expect(text.unloadedRowText('failed')).toBe('not loaded')
  })
})

describe('counts and verdict', () => {
  const VERDICTS: Record<Summary['verdict'], true> = { equal: true, 'equal-where-compared': true, differs: true }
  const verdicts = Object.keys(VERDICTS) as Summary['verdict'][]

  const WORDS: Record<RowStatus, string> = {
    changed: 'changed',
    conflict: 'with conflicts',
    'not-compared': 'not compared',
    identical: 'unchanged',
  }

  it('prints each status that has files once, with the summary\'s own number, after the total they add up to; reading the sentence back gives the summary', () => {
    const next = random(3)
    for (let i = 0; i < 300; i++) {
      const pick = (): number => (next() < 0.3 ? 0 : Math.floor(next() * 40))
      const s = summary(pick(), pick(), pick(), pick(), 'differs')
      const sentence = text.countsText(s)
      const read: Record<RowStatus, number> = { identical: 0, changed: 0, conflict: 0, 'not-compared': 0 }
      const statuses = text.statusCounts(s)
      const lead = /^(\d+) files: (.*)$/.exec(sentence)
      expect(lead !== null, sentence).toBe(statuses.length > 1)
      if (lead !== null) expect(Number(lead[1]), sentence).toBe(s.rows)
      const parts = s.rows === 0 ? [] : (lead === null ? sentence : lead[2]).split(' · ')
      for (const part of parts) {
        const match = /^(\d+)( files?)? (changed|with conflicts|not compared|unchanged)$/.exec(part)
        expect(match, sentence).not.toBeNull()
        const [, count, files, words] = match as RegExpExecArray
        const status = (Object.keys(WORDS) as RowStatus[]).find((candidate) => WORDS[candidate] === words) as RowStatus
        expect(read[status], sentence).toBe(0)
        expect(Number(count), sentence).toBeGreaterThan(0)
        expect(files !== undefined, sentence).toBe(lead === null)
        if (files !== undefined) expect(files).toBe(count === '1' ? ' file' : ' files')
        read[status] = Number(count)
      }
      expect(read, sentence).toEqual(s.counts)
      expect(statuses.map((part) => part.status)).toEqual(text.STATUS_ORDER.filter((status) => s.counts[status] > 0))
      expect(statuses.reduce((sum, part) => sum + part.count, 0)).toBe(s.rows)
      expect(text.filesTotalText(s)).toBe(lead === null ? null : `${s.rows} files:`)
    }
    expect(text.countsText(summary(1, 0, 0, 0, 'equal'))).toBe('1 file unchanged')
    expect(text.countsText(summary(0, 7, 0, 0, 'differs'))).toBe('7 files changed')
    expect(text.countsText(summary(16, 0, 3, 0, 'differs'))).toBe('19 files: 3 with conflicts · 16 unchanged')
    expect(text.countsText(summary(24, 1, 0, 0, 'differs'))).toBe('25 files: 1 changed · 24 unchanged')
    expect(text.countsText(summary(0, 0, 0, 0, 'equal'))).toBe(text.NO_FILES)
    expect(text.resultText(RESULTS.ready, WHOLE)).toBe(text.NO_FILES)
  })

  it('never puts a count of files with conflicts after the count of changed ones, where it would read as part of it: the statuses are disjoint', () => {
    expect(text.countsText(summary(2, 7, 4, 4, 'differs'))).toBe('17 files: 4 with conflicts · 7 changed · 4 not compared · 2 unchanged')
    expect(text.countsText(summary(0, 1, 3, 0, 'differs'))).toBe('4 files: 3 with conflicts · 1 changed')
    expect(text.STATUS_ORDER.indexOf('conflict')).toBeLessThan(text.STATUS_ORDER.indexOf('changed'))
    expect([...text.STATUS_ORDER].sort()).toEqual(['changed', 'conflict', 'identical', 'not-compared'])
  })

  it('says that nothing differs only for the verdict equal with every file unchanged; any summary with a file not compared, changed or in conflict that gets such a sentence falsifies this', () => {
    const next = random(4)
    const fours = [REBASED, ONE_BASE, NO_OLD]
    for (let i = 0; i < 2000; i++) {
      const pick = (): number => (next() < 0.5 ? 0 : Math.floor(next() * 4))
      const s = summary(pick(), pick(), pick(), pick(), verdicts[Math.floor(next() * verdicts.length)])
      const four = fours[Math.floor(next() * fours.length)]
      const words = next() < 0.5 ? WHOLE : FOCUSED
      const sentence = text.verdictText(s, four, words)
      const allIdentical = s.counts.changed + s.counts.conflict + s.counts['not-compared'] === 0
      const whole = four === NO_OLD ? ONE_SIDE : four === REBASED ? PURE_REBASE : SAME_BASE
      const equal = words === WHOLE || four === REBASED ? whole : four === NO_OLD ? focused(ONE_SIDE) : SAME_PARENT
      if (sentence !== null && /pure rebase|no differences|changes nothing/i.test(sentence)) {
        expect(sentence).toBe(equal)
        expect(s.verdict).toBe('equal')
        expect(allIdentical).toBe(true)
      } else if (sentence !== null) {
        expect(s.verdict).toBe('equal-where-compared')
        expect(s.counts['not-compared']).toBeGreaterThan(0)
        expect(s.counts.changed + s.counts.conflict).toBe(0)
        expect(sentence).toBe('Nothing differs in the files that were compared')
      }
      if (s.verdict === 'equal' && allIdentical) expect(sentence).toBe(equal)
      if (s.verdict === 'differs') expect(sentence).toBeNull()
      if (sentence !== null) expect(sentence).not.toMatch(/no changes/i)
    }
  })

  it('calls equal sides a pure rebase exactly when their bases differ; on one base it says what they share', () => {
    const equal = summary(3, 0, 0, 0, 'equal')
    expect(text.verdictText(equal, REBASED, WHOLE)).toBe('Pure rebase: no differences')
    expect(text.verdictText(equal, REBASED, FOCUSED)).toBe('Pure rebase: no differences')
    expect(text.verdictText(equal, ONE_BASE, WHOLE)).toBe('No differences: both versions have the same content')
    expect(text.verdictText(equal, ONE_BASE, FOCUSED)).toBe('No differences: both commits make the same change')
  })

  it('speaks of one side when the old side has no change of its own: with no old version, or a commit compared with none, nothing is equal to anything', () => {
    for (const s of [summary(0, 0, 0, 0, 'equal'), summary(3, 0, 0, 0, 'equal')]) {
      expect(text.verdictText(s, NO_OLD, WHOLE)).toBe('The new version changes nothing against its base')
      expect(text.verdictText(s, NO_OLD, FOCUSED)).toBe('The new commit changes nothing against its parent')
      expect(text.verdictText(s, { ...REBASED, h1: REBASED.b1 }, WHOLE)).toBe('The new version changes nothing against its base')
      for (const words of [WHOLE, FOCUSED]) expect(text.verdictText(s, NO_OLD, words)).not.toMatch(/both|same|rebase/i)
    }
  })

  it('does not repeat the count of files not compared in the sentence under it', () => {
    expect(text.verdictText(summary(1, 0, 0, 2, 'equal-where-compared'), REBASED, WHOLE)).not.toMatch(/\d/)
  })

  it('does not say equal for a summary whose counts do not add up to its rows', () => {
    for (const four of [REBASED, ONE_BASE, NO_OLD]) expect(text.verdictText({ ...summary(2, 0, 0, 0, 'equal'), rows: 3 }, four, WHOLE)).toBeNull()
  })

  it('counts lines, and the target branch\'s share only when there is one', () => {
    expect(text.linesText({ added: 5, addedFromUpstream: 2, removed: 3 }, WHOLE)).toBe('+5 -3 (2 added lines from the target branch)')
    expect(text.linesText({ added: 1, addedFromUpstream: 1, removed: 0 }, WHOLE)).toBe('+1 -0 (1 added line from the target branch)')
    expect(text.linesText({ added: 0, addedFromUpstream: 0, removed: 7 }, WHOLE)).toBe('+0 -7')
    expect(text.upstreamShareText({ added: 5, addedFromUpstream: 2, removed: 3 }, WHOLE)).toBe('2 added lines from the target branch')
    expect(text.upstreamShareText({ added: 1, addedFromUpstream: 1, removed: 0 }, FOCUSED)).toBe('1 added line from the new parent')
    expect(text.upstreamShareText({ added: 5, addedFromUpstream: 0, removed: 3 }, WHOLE)).toBeNull()
  })

  it('says whose renames were not followed, for each side whose file list is incomplete, and nothing when all were', () => {
    const say = (renamesFollowed: boolean, upstreamRenamesFollowed: boolean, words = WHOLE) =>
      text.renamesNotFollowedText({ renamesFollowed, upstreamRenamesFollowed }, words)
    const why = "GitHub's list of changed files is incomplete, so a renamed file is compared as two files"
    expect(say(true, true)).toBeNull()
    expect(say(true, false)).toBe(`Renames made by the target branch not followed: ${why}`)
    expect(say(false, true)).toBe(`Renames made by the versions not followed: ${why}`)
    expect(say(false, false)).toBe(`Renames not followed: ${why}`)
    expect(say(true, false, FOCUSED)).toBe(`Renames made between the two parents not followed: ${why}`)
    expect(say(false, true, FOCUSED)).toBe(`Renames made by the commits not followed: ${why}`)
    expect(say(true, true, FOCUSED)).toBeNull()
  })

  it('counts the older commits the list leaves out, by version, and says nothing of a version listed whole', () => {
    expect(text.unlistedCommitsText({ old: 0, new: 0 })).toBeNull()
    expect(text.unlistedCommitsText({ old: 0, new: 13281 })).toBe('Older commits not listed: 13281 of the new version')
    expect(text.unlistedCommitsText({ old: 300, new: 0 })).toBe('Older commits not listed: 300 of the old version')
    expect(text.unlistedCommitsText({ old: 300, new: 1 })).toBe('Older commits not listed: 300 of the old version, 1 of the new version')
  })
})

describe('rows', () => {
  it('has a different tag for every status', () => {
    const STATUSES: Record<RowStatus, string> = {
      identical: 'unchanged',
      changed: 'changed',
      conflict: 'conflict',
      'not-compared': 'not compared',
    }
    for (const status of Object.keys(STATUSES) as RowStatus[]) expect(text.statusText(status)).toBe(STATUSES[status])
  })

  it('has a different sentence for every label', () => {
    const LABELS: Record<RowLabel['kind'], readonly [RowLabel, string]> = {
      added: [{ kind: 'added' }, 'created in the new version'],
      removed: [{ kind: 'removed' }, 'deleted in the new version'],
      mode: [{ kind: 'mode', from: 0o100644, to: 0o100755 }, 'mode 100644 -> 100755'],
      'file-kind': [{ kind: 'file-kind', from: 'file', to: 'symlink' }, 'file -> symlink'],
      renamed: [{ kind: 'renamed', from: 'old/name.txt' }, 'renamed from old/name.txt'],
      moved: [{ kind: 'moved', base: 'a.txt', old: 'a.txt', new: 'b.txt' }, 'moved: the old version has it at a.txt, the new at b.txt'],
      coarse: [{ kind: 'coarse' }, 'large change: shown as one replaced block'],
    }
    for (const [label, expected] of Object.values(LABELS)) expect(text.labelText(label, WHOLE)).toBe(expected)
    expect(text.labelText({ kind: 'moved', base: 'z.txt', old: 'a.txt', new: 'b.txt' }, WHOLE)).toBe(
      'moved: the old version has it at a.txt, the new at b.txt, the base at z.txt',
    )
    expect(text.labelText({ kind: 'renamed', from: HOSTILE }, WHOLE)).toBe(`renamed from ${HOSTILE}`)
  })

  it('names a file kind once when one side is absent or both are the same, and as a change otherwise, for every pair of kinds', () => {
    const KINDS: Record<FileKind, true> = { file: true, symlink: true, submodule: true }
    const kinds: (FileKind | null)[] = [null, ...(Object.keys(KINDS) as FileKind[])]
    for (const from of kinds) {
      for (const to of kinds) {
        const sentence = text.labelText({ kind: 'file-kind', from, to }, WHOLE)
        expectSentence(sentence)
        if (from !== null && to !== null && from !== to) expect(sentence).toBe(`${from} -> ${to}`)
        else if (from !== null || to !== null) expect(sentence).toBe(to ?? from)
      }
    }
  })

  it('has a different sentence for every kind of delta', () => {
    const DELTAS: Record<Delta['kind'], readonly [Delta, string]> = {
      none: [{ kind: 'none' }, 'same content'],
      lines: [{ kind: 'lines', hunks: [], added: 4, addedFromUpstream: 0, removed: 1, rightEnd: 4 }, '+4 -1'],
      binary: [{ kind: 'binary' }, 'binary file differs'],
      submodule: [{ kind: 'submodule', from: null, to: oid('e') }, `submodule commit none -> ${oid('e')}`],
    }
    for (const [delta, expected] of Object.values(DELTAS)) expect(text.deltaText(delta, WHOLE)).toBe(expected)
  })

  it('gives every not-compared reason its sentence: sizes with the limit, verified against fetched, binary', () => {
    const REASONS: Record<NotComparedReason['kind'], readonly [NotComparedReason, string]> = {
      'too-large': [
        { kind: 'too-large', blobs: [{ at: 'h1', oid: oid('a'), size: 1200000 }, { at: 'h2', oid: oid('b'), size: 1000001 }], limit: 1000000 },
        'too large: 1,200,000 bytes in the old version, 1,000,001 bytes in the new version; the limit is 1,000,000 bytes',
      ],
      'content-unknown': [
        { kind: 'content-unknown', blobs: [{ at: 'b2', oid: oid('a'), why: 'failed' }] },
        'content could not be fetched: the new base (the lookup failed)',
      ],
      'binary-both-changed': [{ kind: 'binary-both-changed' }, 'binary file changed by the old version and by the target branch'],
    }
    for (const [reason, expected] of Object.values(REASONS)) expect(text.notComparedText(reason, WHOLE)).toBe(expected)
  })

  it('says "verified" exactly when some blob is a mismatch, for every mix of reasons', () => {
    const whys = Object.keys(WHYS) as UnknownWhy[]
    for (const first of whys) {
      for (const second of whys) {
        const sentence = text.notComparedText(
          { kind: 'content-unknown', blobs: [{ at: 'h1', oid: oid('a'), why: first }, { at: 'h2', oid: oid('b'), why: second }] },
          WHOLE,
        )
        const mismatch = first === 'mismatch' || second === 'mismatch'
        expect(sentence.startsWith('content could not be verified')).toBe(mismatch)
        expect(sentence.startsWith('content could not be fetched')).toBe(!mismatch)
      }
    }
    expect(text.notComparedText({ kind: 'content-unknown', blobs: [] }, WHOLE)).toBe('content could not be fetched')
  })

  it('heads each fallback by what it is; the one from the new base says the row is not compared with the old version', () => {
    const FALLBACKS: Record<Fallback['from'], true> = { b2: true, h1: true }
    const titles = (Object.keys(FALLBACKS) as Fallback['from'][]).map((from) => text.fallbackTitle(from, WHOLE))
    titles.forEach(expectSentence)
    expectDistinct(titles)
    expect(text.fallbackTitle('b2', WHOLE)).toBe("not compared with the old version; shown in its place: the new version's own diff of the file")
    expect(text.fallbackTitle('h1', WHOLE)).toBe("the old version's file against the new version's; changes made by the target branch are mixed in")
  })
})

function linesConflict(base: Region, resolution: ConflictItem['resolution'] = 'other'): ConflictItem {
  const none: Delta = { kind: 'none' }
  return {
    scope: 'lines',
    v1: { kind: 'lines', start: 1, lines: ['a\n'] },
    base,
    upstream: { kind: 'lines', start: 1, lines: ['u\n'] },
    v2: { kind: 'lines', start: 1, lines: ['n\n'] },
    upstreamChange: none,
    v1Change: none,
    v2Change: none,
    resolution,
  }
}

describe('conflicts', () => {
  const ACTIONS: Record<SideAction, string> = {
    added: 'added',
    deleted: 'deleted',
    modified: 'modified',
    'type-changed': 'type changed',
  }
  const actions = Object.keys(ACTIONS) as SideAction[]

  it('titles a file conflict from what each side did, for every pair of actions', () => {
    const titles: string[] = []
    for (const v1 of actions) {
      for (const upstream of actions) {
        const item: ConflictItem = { ...linesConflict({ kind: 'absent' }), scope: 'file', sides: { v1, upstream } }
        const title = text.conflictTitle(item, WHOLE)
        expect(title).toBe(`${ACTIONS[v1]} by the old version, ${ACTIONS[upstream]} by the target branch`)
        titles.push(title)
      }
    }
    expectDistinct(titles)
    const example: ConflictItem = { ...linesConflict({ kind: 'absent' }), scope: 'file', sides: { v1: 'deleted', upstream: 'modified' } }
    expect(text.conflictTitle(example, WHOLE)).toBe('deleted by the old version, modified by the target branch')
    expect(text.conflictTitle(example, FOCUSED)).toBe('deleted by the old commit, modified between the two parents')
  })

  it('titles a line conflict with the base lines both sides changed', () => {
    const at = (start: number, count: number): string =>
      text.conflictTitle(linesConflict({ kind: 'lines', start, lines: Array.from({ length: count }, () => 'x\n') }), WHOLE)
    expect(at(10, 5)).toBe('lines 10-14 of the old base changed by the old version and by the target branch')
    expect(at(10, 1)).toBe('line 10 of the old base changed by the old version and by the target branch')
    expect(at(10, 0)).toBe('lines added before line 10 of the old base by the old version and by the target branch')
    expect(text.conflictTitle(linesConflict({ kind: 'binary' }), WHOLE)).toBe('the same lines changed by the old version and by the target branch')
  })

  it('never makes a parent the one who changed lines: under a focus the change is the one between the two parents', () => {
    const lines: Region = { kind: 'lines', start: 99, lines: ['x\n', 'y\n'] }
    expect(text.conflictTitle(linesConflict(lines), FOCUSED)).toBe('lines 99-100 of the old parent changed by the old commit and between the two parents')
    expect(text.conflictPartTitle('upstream', FOCUSED)).toBe('the change made between the two parents')
    for (const sentence of sideSentences(FOCUSED)) {
      expect(sentence).not.toMatch(/new parent('s)? (both )?(changed|modified|deleted|added)|by the new parent|new parent's changes?\b/)
    }
  })

  /// A line conflict whose new side is `v2`, resolved as `resolution`.
  const resolved = (resolution: ConflictItem['resolution'], v2?: Region): ConflictItem => ({
    ...linesConflict({ kind: 'lines', start: 1, lines: ['o\n'] }, resolution),
    ...(v2 === undefined ? {} : { v2 }),
  })
  /// A file conflict in which each side is the given region.
  const fileItem = (resolution: ConflictItem['resolution'], v1: Region, upstream: Region, v2: Region): ConflictItem => ({
    ...linesConflict({ kind: 'absent' }, resolution),
    scope: 'file',
    sides: { v1: 'modified', upstream: 'modified' },
    v1,
    upstream,
    v2,
  })
  const ABSENT: Region = { kind: 'absent' }
  const A: Region = { kind: 'lines', start: 1, lines: ['a\n'] }
  const U: Region = { kind: 'lines', start: 1, lines: ['u\n'] }
  const N: Region = { kind: 'lines', start: 1, lines: ['n\n'] }

  it('says what the new version did with the lines of a conflict, naming it, differently for each resolution', () => {
    const RESOLUTIONS: Record<ConflictItem['resolution'], string> = {
      'kept-v1': "Resolved by keeping the old version's lines: the change made by the target branch is not applied",
      'took-upstream': "Resolved by taking the target branch's lines: the old version's change is not applied",
      'upstream-then-v1': "Resolved by keeping both: the target branch's lines, then the old version's",
      'v1-then-upstream': "Resolved by keeping both: the old version's lines, then the target branch's",
      other: "Resolved with lines of its own: neither the old version's nor the target branch's",
    }
    const resolutions = Object.keys(RESOLUTIONS) as ConflictItem['resolution'][]
    for (const resolution of resolutions) expect(text.resolutionText(resolved(resolution), WHOLE)).toBe(RESOLUTIONS[resolution])
    expectDistinct(resolutions.map((resolution) => text.resolutionText(resolved(resolution), FOCUSED)))
    expect(text.resolutionText(resolved('upstream-then-v1'), FOCUSED)).toBe("Resolved by keeping both: the new parent's lines, then the old commit's")
  })

  it('says so when a resolution that is neither side\'s has the old version\'s lines and deleted lines beside them', () => {
    expect(text.resolutionText(resolved('other', { kind: 'lines', start: 1, lines: ['a\n'] }), WHOLE)).toBe(
      "Resolved by keeping the old version's lines and deleting lines next to them: the change made by the target branch is not applied",
    )
  })

  it('speaks of lines only when the new version has lines there: a sentence about lines beside "no file", a binary file or a submodule falsifies this', () => {
    const resolutions: ConflictItem['resolution'][] = ['kept-v1', 'took-upstream', 'other']
    const withoutLines: Region[] = [ABSENT, { kind: 'binary' }, { kind: 'submodule', commit: oid('e') }]
    for (const resolution of resolutions) {
      for (const v2 of withoutLines) {
        const sentences = [
          text.resolutionText(resolved(resolution, v2), WHOLE),
          text.resolutionText(fileItem(resolution, A, U, v2), WHOLE),
          text.resolutionText(fileItem(resolution, ABSENT, U, v2), WHOLE),
          text.resolutionText(fileItem(resolution, A, ABSENT, v2), WHOLE),
        ]
        for (const sentence of sentences) {
          expectSentence(sentence)
          expect(sentence, `${resolution} ${v2.kind}`).not.toMatch(/'s lines|\blines (are|of)\b|keeps .* lines|takes .* lines/)
          if (v2.kind === 'absent') expect(sentence, resolution).toContain('with no file')
        }
      }
      // The whole file is the conflict: also with text on the new side the sentence is about the file.
      expect(text.resolutionText(fileItem(resolution, A, U, N), WHOLE)).not.toMatch(/\blines\b/)
    }
    expect(text.resolutionText(resolved('other', ABSENT), WHOLE)).toBe('Resolved with no file: neither change is applied')
    expect(text.resolutionText(fileItem('other', A, U, ABSENT), WHOLE)).toBe('Resolved with no file: neither change is applied')
    expect(text.resolutionText(fileItem('kept-v1', ABSENT, U, ABSENT), WHOLE)).toBe(
      'Resolved with no file, like the old version: the change made by the target branch is not applied',
    )
    expect(text.resolutionText(fileItem('took-upstream', A, ABSENT, ABSENT), WHOLE)).toBe(
      "Resolved with no file, like the target branch: the old version's change is not applied",
    )
    expect(text.resolutionText(fileItem('kept-v1', A, U, A), WHOLE)).toBe(
      "Resolved by keeping the old version's file: the change made by the target branch is not applied",
    )
    expect(text.resolutionText(fileItem('took-upstream', A, U, U), WHOLE)).toBe(
      "Resolved by taking the target branch's file: the old version's change is not applied",
    )
    expect(text.resolutionText(fileItem('other', A, U, N), WHOLE)).toBe("Resolved with a file of its own: neither the old version's nor the target branch's")
    expect(text.resolutionText(resolved('other', { kind: 'binary' }), WHOLE)).toBe('Resolved with a binary file: it has no lines to compare')
  })

  it('has words for every region that has no lines to draw, and none for one that has', () => {
    const REGIONS: Record<Region['kind'], readonly [Region, string | null]> = {
      lines: [{ kind: 'lines', start: 3, lines: ['a\n'] }, null],
      absent: [{ kind: 'absent' }, 'no file'],
      binary: [{ kind: 'binary' }, 'binary file'],
      submodule: [{ kind: 'submodule', commit: oid('e') }, `submodule at ${oid('e')}`],
    }
    for (const [region, expected] of Object.values(REGIONS)) expect(text.regionText(region)).toBe(expected)
    expect(text.regionText({ kind: 'lines', start: 3, lines: [] })).toBe('no lines')
  })

  it('heads the four parts of a conflict panel differently: the two sides of the rebase, then whose change each is', () => {
    const PARTS: Record<ConflictPart, string> = {
      sides: 'before and after the rebase',
      upstream: 'the change made by the target branch',
      v1: "the old version's own change",
      v2: "the new version's own change, from the target branch's lines",
    }
    const parts = Object.keys(PARTS) as ConflictPart[]
    for (const part of parts) expect(text.conflictPartTitle(part, WHOLE)).toBe(PARTS[part])
    expectDistinct(parts.map((part) => text.conflictPartTitle(part, FOCUSED)))
  })

  it('names a conflict by its place in the file, with the mark its lines carry', () => {
    expect(text.conflictMark(0)).toBe('!1')
    expect(text.conflictName(0)).toBe('Conflict !1')
    expect(text.conflictName(11)).toContain(text.conflictMark(11))
    expect(text.bothChangesText(false, WHOLE)).toBe("show each version's own change")
    expect(text.bothChangesText(true, WHOLE)).toBe("hide each version's own change")
    expect(text.bothChangesText(false, FOCUSED)).toBe("show each commit's own change")
  })

  it('heads the full diff of a file with the tags its lines really carry: each one for up to three conflicts, the first and last for more', () => {
    expect(text.conflictRowDelta(1)).toBe('Full diff of the file. Lines tagged !1 are the resolution of that conflict.')
    expect(text.conflictRowDelta(2)).toBe('Full diff of the file. Lines tagged !1, !2 are the resolutions of those conflicts.')
    for (let conflicts = 1; conflicts <= 40; conflicts++) {
      const sentence = text.conflictRowDelta(conflicts)
      const named = [...sentence.matchAll(/!(\d+)/g)].map((match) => Number(match[1]))
      expect(Math.max(...named), sentence).toBe(conflicts)
      expect(named, sentence).toContain(1)
      if (conflicts <= 3) for (let mark = 1; mark <= conflicts; mark++) expect(named, sentence).toContain(mark)
      else expect(sentence).toContain(`!1 to !${conflicts}`)
    }
  })

  it('says in place of an empty diff of a file with conflicts what is the same as what', () => {
    expect(text.conflictRowSame(WHOLE)).toBe('Nothing else differs in this file between the old version, rebased, and the new version.')
    expect(text.conflictRowSame(FOCUSED)).toBe(focused(text.conflictRowSame(WHOLE)))
  })

  it('says once what a conflict is, in one sentence: the panels head their own parts', () => {
    expect(text.conflictsMean(WHOLE)).toBe('Rebase conflicts: lines changed by the old version and by the target branch.')
    expect(text.conflictsMean(FOCUSED)).toBe('Rebase conflicts: lines changed by the old commit and between the two parents.')
  })
})

describe('history', () => {
  it('names every kind of row; a head known only from a later push reads "pushed, time unknown"', () => {
    const KINDS: Record<HeadRow['kind'], string> = {
      created: 'branch created',
      push: 'push',
      'force-push': 'force push',
      merge: 'merge',
      inferred: 'pushed, time unknown',
    }
    for (const kind of Object.keys(KINDS) as HeadRow['kind'][]) expect(text.rowKindText(kind)).toBe(KINDS[kind])
  })

  it('says of each note what the history could not establish', () => {
    const NOTES: Record<HistoryNote, string> = {
      'older-pushes-not-loaded': 'older pushes not loaded',
      'pushes-may-be-folded': 'ordinary pushes between force pushes may be folded together',
    }
    for (const note of Object.keys(NOTES) as HistoryNote[]) expect(text.noteText(note)).toContain(NOTES[note])
  })

  it('describes each base-branch event, with the commits it still has', () => {
    const push = (before: CommitSha | null, after: CommitSha | null): Separator => ({ kind: 'base-force-pushed', at: 0, actor: null, before, after })
    const SEPARATORS: Record<Separator['kind'], readonly [Separator, string]> = {
      'base-force-pushed': [push(sha('a'), sha('b')), 'target branch force-pushed from aaaaaaa to bbbbbbb'],
      'base-changed': [{ kind: 'base-changed', at: 0, actor: null, from: 'dev', to: 'main', automatic: false }, 'target branch changed from dev to main'],
    }
    for (const [separator, expected] of Object.values(SEPARATORS)) expect(text.separatorText(separator)).toBe(expected)
    expect(text.separatorText(push(null, sha('b')))).toBe('target branch force-pushed to bbbbbbb')
    expect(text.separatorText(push(null, null))).toBe('target branch force-pushed')
    expect(text.separatorText({ kind: 'base-changed', at: 0, actor: null, from: 'dev', to: HOSTILE, automatic: true })).toBe(
      `target branch changed from dev to ${HOSTILE} by GitHub`,
    )
  })

  it('marks a head that is no row, and says which parameter of the address is not a SHA', () => {
    expect(text.headChoiceText({ sha: sha('a'), row: 3 })).toBe('aaaaaaa')
    expect(text.headChoiceText({ sha: sha('a'), row: null })).toBe('aaaaaaa (outside the push history)')
    expect(text.unnamedText('commit', 'abc')).toContain('"abc" as the new head (commit=)')
    expect(text.unnamedText('base', HOSTILE)).toContain(`"${HOSTILE}" as the old head (base=)`)
    expect(text.unnamedText('base', 'abc')).toContain('Nothing is compared')
  })
})

describe('lines and commits', () => {
  it('marks each line ending differently', () => {
    const ENDINGS: Record<LineEnding, string> = { crlf: 'CRLF', lf: 'LF', none: 'no line ending' }
    for (const ending of Object.keys(ENDINGS) as LineEnding[]) expect(text.endingText(ending)).toBe(ENDINGS[ending])
    expect(text.newBaseLine(WHOLE)).toBe('numbered in the new base: this line comes from the target branch and is not in the old version')
    expect(text.upstreamLine(WHOLE)).toBe('line from the target branch, kept by the new version')
  })

  it('says why a long block is folded, and its count once, folded or open', () => {
    expect([text.longLinesText(false, 5001), text.foldText(false)]).toEqual(['5,001 lines not shown (long diff)', 'show'])
    expect([text.longLinesText(true, 5001), text.foldText(true)]).toEqual(['5,001 lines', 'hide'])
    expect(text.longLinesText(true, 1)).toBe('1 line')
  })

  it('counts the lines a gap stands for, and the lines left out at each end, beside a control for 20 more and one for all', () => {
    expect([text.gapText(37), text.gapText(1), text.gapText(1200)]).toEqual(['⋯ 37 lines', '⋯ 1 line', '⋯ 1,200 lines'])
    expect([text.endLinesText('above', 300), text.endLinesText('below', 1), text.endLinesText('below', 4857)]).toEqual([
      '⋯ 300 lines above',
      '⋯ 1 line below',
      '⋯ 4,857 lines below',
    ])
    expect([text.SHOW_MORE, text.SHOW_ALL]).toEqual(['show 20', 'show all'])
    expect(text.endControlLabel('more', 'below', 300)).toBe('show 20 more lines below')
    expect(text.endControlLabel('all', 'above', 300)).toBe('show all 300 lines above')
  })

  it('has a sentence for every state of the commit list except a ready list with lines', () => {
    const STATES: Record<CommitsView['state'], CommitsView> = {
      pending: { state: 'pending' },
      loading: { state: 'loading' },
      failed: { state: 'failed', failure: FAILURES.network, retryAt: null },
      ready: { state: 'ready', pairs: [], checks: [], unlisted: { old: 0, new: 0 } },
    }
    const sentences = Object.values(STATES).map(text.commitsText)
    sentences.forEach(expectSentence)
    expectDistinct(sentences as string[])
    expect(text.commitsText({ state: 'ready', pairs: [{ kind: 'added', new: commit('a') }], checks: [NONE], unlisted: { old: 0, new: 0 } })).toBeNull()
  })

  it('says of each line of the commit list what happened to the commit, for every mix of flags', () => {
    const both = paired('a', 'b', { reworded: true, reordered: true, sameTree: true })
    const PAIRINGS: Record<CommitPairing['kind'], readonly [CommitPairing, string]> = {
      paired: [both, 'rewritten, reworded, reordered, same tree'],
      added: [{ kind: 'added', new: commit('b') }, 'added'],
      dropped: [{ kind: 'dropped', old: commit('a') }, 'dropped'],
    }
    for (const [pairing, expected] of Object.values(PAIRINGS)) expect(text.pairingText(pairing, NONE)).toBe(expected)
    for (const reworded of [true, false]) {
      for (const reordered of [true, false]) {
        for (const sameTree of [true, false]) {
          const sentence = text.pairingText(paired('a', 'b', { reworded, reordered, sameTree }), NONE)
          expect(sentence.includes('reworded')).toBe(reworded)
          expect(sentence.includes('reordered')).toBe(reordered)
          expect(sentence.includes('same tree')).toBe(sameTree)
          expect(sentence.startsWith('rewritten')).toBe(true)
          expect(sentence === 'rewritten').toBe(!reworded && !reordered && !sameTree)
        }
      }
    }
    expect(text.pairingText(paired('a', 'a', { reordered: true, sameTree: true }), NONE)).toBe('same commit')
    for (const [pairing] of Object.values(PAIRINGS)) expectSentence(text.pairingText(pairing, NONE))
    expectSentence(text.REWRITTEN_MEANS)
    expectSentence(text.SAME_TREE_MEANS)
  })

  it('says what is the same when a commit\'s own change differs and its tree does not: the tree, so the two do not contradict', () => {
    const moved = paired('a', 'b', { sameTree: true })
    expect(text.pairingText(moved, checked(summary(0, 1, 0, 0, 'differs'), 1, 0))).toBe('changed +1 -0, same tree')
    for (const check of Object.values(CHECKS)) expect(text.pairingText(moved, check)).not.toContain('same content')
  })
})

function commit(digit: string): CommitInfo {
  return { sha: sha(digit), message: 'm', authorName: null, authorEmail: null, authorDate: null, tree: oid('f'), parents: [] }
}

type Paired = Extract<CommitPairing, { kind: 'paired' }>

function paired(old: string, next: string, flags: Partial<Pick<Paired, 'reworded' | 'reordered' | 'sameTree'>> = {}): Paired {
  return { kind: 'paired', old: commit(old), new: commit(next), reworded: false, reordered: false, sameTree: false, messageDiff: [], ...flags }
}

const NONE: CommitCheck = { state: 'none' }

function checked(s: Summary, added = 2, removed = 2): CommitCheck {
  return { state: 'ready', summary: { ...s, added, removed } }
}

const CHECKS: Record<CommitCheck['state'], CommitCheck> = {
  none: NONE,
  'not-asked': { state: 'not-asked' },
  loading: { state: 'loading' },
  failed: { state: 'failed', failure: FAILURES.network },
  refused: { state: 'refused' },
  ready: checked(summary(1, 1, 0, 0, 'differs')),
}

describe('commit checks', () => {
  it('says what each check found in the words of the list: unchanged, changed and conflict with their lines, files not compared after them', () => {
    expect(text.checkText(checked(summary(4, 0, 0, 0, 'equal'), 0, 0))).toBe('unchanged')
    expect(text.checkText(checked(summary(4, 1, 0, 0, 'differs')))).toBe('changed +2 -2')
    expect(text.checkText(checked(summary(4, 1, 2, 0, 'differs'), 3, 2))).toBe('conflict +3 -2')
    expect(text.checkText(checked(summary(4, 1, 0, 1, 'differs')))).toBe('changed +2 -2, 1 file not compared')
    expect(text.checkText(checked(summary(4, 0, 1, 3, 'differs'), 3, 2))).toBe('conflict +3 -2, 3 files not compared')
    expect(text.checkText(checked(summary(4, 0, 0, 2, 'equal-where-compared'), 0, 0))).toBe('2 files not compared')
    expect(text.checkText(checked(summary(4, 0, 0, 1, 'equal-where-compared'), 0, 0))).toBe('1 file not compared')
    // No line differs: a conflict resolved to the old lines, a change of mode.
    expect(text.checkText(checked(summary(4, 0, 1, 0, 'differs'), 0, 0))).toBe('conflict')
    expect(text.checkText(checked(summary(4, 1, 0, 1, 'differs'), 0, 0))).toBe('changed, 1 file not compared')
  })

  it('gives the page a note in parts that read back as the whole: the word, the line counts as numbers, then the rest', () => {
    const next = random(21)
    for (let i = 0; i < 500; i++) {
      const pick = (): number => (next() < 0.5 ? 0 : Math.floor(next() * 4))
      const check = next() < 0.2 ? CHECKS.loading : checked(summary(pick(), pick(), pick(), pick(), 'differs'), pick(), pick())
      const pairing = paired('a', 'b', { reworded: next() < 0.5, reordered: next() < 0.5, sameTree: next() < 0.5 })
      const note = text.pairingNote(pairing, check)
      const lines = note.lines === null ? '' : ` +${note.lines.added} -${note.lines.removed}`
      expect(text.pairingText(pairing, check)).toBe(`${note.first}${lines}${note.rest}`)
      expect(note.first).not.toMatch(/[+-]\d/)
      expect(note.rest).not.toMatch(/[+-]\d/)
      const facts = [pairing.reworded ? ', reworded' : '', pairing.reordered ? ', reordered' : '', pairing.sameTree ? ', same tree' : ''].join('')
      expect(text.pairingText(pairing, check)).toBe(`${text.checkText(check) ?? 'rewritten'}${facts}`)
    }
    expect(text.linePairText({ added: 2, removed: 2 })).toBe('+2 -2')
  })

  it('leaves "rewritten" on a line whose check has found nothing yet, and says "not checked" of one that could not be made', () => {
    const TEXTS: Record<CommitCheck['state'], string | null> = {
      none: null,
      'not-asked': null,
      loading: null,
      failed: 'not checked',
      refused: 'not checked',
      ready: 'changed +2 -2',
    }
    for (const state of Object.keys(TEXTS) as CommitCheck['state'][]) {
      expect(text.checkText(CHECKS[state])).toBe(TEXTS[state])
      const note = text.pairingNote(paired('a', 'b', { reworded: true }), CHECKS[state])
      expect(note.rewritten).toBe(TEXTS[state] === null)
      expect(note.first === 'rewritten').toBe(TEXTS[state] === null)
      expect(text.pairingText(paired('a', 'b', { reworded: true }), CHECKS[state])).toBe(`${TEXTS[state] ?? 'rewritten'}, reworded`)
    }
  })

  it('says "unchanged" only of a check whose every file is unchanged, and "conflict" exactly when a file has conflicts; any other summary that reads so falsifies this', () => {
    const VERDICTS: Record<Summary['verdict'], true> = { equal: true, 'equal-where-compared': true, differs: true }
    const verdicts = Object.keys(VERDICTS) as Summary['verdict'][]
    const next = random(8)
    for (let i = 0; i < 2000; i++) {
      const pick = (): number => (next() < 0.5 ? 0 : Math.floor(next() * 4))
      const s = summary(pick(), pick(), pick(), pick(), verdicts[Math.floor(next() * verdicts.length)])
      const check = checked(s, Math.floor(next() * 9), Math.floor(next() * 9))
      const sentence = text.checkText(check)
      const found = text.checkFound(check)
      expectSentence(sentence)
      expect(sentence.startsWith('conflict'), sentence).toBe(s.counts.conflict > 0)
      expect(found === 'conflict', sentence).toBe(s.counts.conflict > 0)
      if (sentence.includes('unchanged')) {
        expect(s.verdict).toBe('equal')
        expect(s.counts.changed + s.counts.conflict + s.counts['not-compared']).toBe(0)
      }
      expect(/\d+ files? not compared/.test(sentence), sentence).toBe(s.counts['not-compared'] > 0 && found !== 'not-checked')
      if (s.counts['not-compared'] > 0 && found !== 'not-checked') expect(sentence).toContain(`${s.counts['not-compared']} file`)
      // A count without a noun is not a note: every number that is not a line count says what it counts.
      expect(sentence.replace(/ [+-]\d+/g, ''), sentence).not.toMatch(/\d+ (?!files? )/)
      const { added, removed } = check.state === 'ready' ? check.summary : { added: 0, removed: 0 }
      const counted = (found === 'changed' || found === 'conflict') && added + removed > 0
      expect(sentence.includes(` +${added} -${removed}`), sentence).toBe(counted)
      expect(/[+-]\d/.test(sentence), sentence).toBe(counted)
      expect(sentence).not.toMatch(/pure rebase|no differences/i)
    }
  })

  it('explains "rewritten" exactly when a line says it and no check is running, and "same tree" exactly when a rewritten commit has it, each once, for the list as a whole', () => {
    for (const check of Object.values(CHECKS)) {
      for (const sameTree of [false, true]) {
        const pairing = paired('a', 'b', { sameTree })
        const legend = text.commitLegend([pairing, pairing], [check, check])
        const says = text.pairingNote(pairing, check).first === 'rewritten' && check.state !== 'loading'
        expect(legend, check.state).toEqual([
          ...(says ? [{ term: 'rewritten', meaning: text.REWRITTEN_MEANS }] : []),
          ...(sameTree ? [{ term: 'same tree', meaning: text.SAME_TREE_MEANS }] : []),
        ])
        for (const { term } of legend) expect(text.pairingText(pairing, check)).toContain(term)
      }
    }
    const same = paired('a', 'a', { sameTree: true })
    const added: CommitPairing = { kind: 'added', new: commit('b') }
    expect(text.commitLegend([same, added, { kind: 'dropped', old: commit('a') }], [NONE, NONE, NONE])).toEqual([])
    // The files under the list are one commit's under a focus: the explanation does not point at them.
    expect(text.REWRITTEN_MEANS).not.toMatch(/files|below/)
  })

  it('finds what stopped the list or its checks: the list\'s own failure, else the first failed check\'s; a refusal is not a failure', () => {
    const list = (...checks: CommitCheck[]): CommitsView => ({ state: 'ready', pairs: checks.map(() => paired('a', 'b')), checks, unlisted: { old: 0, new: 0 } })
    expect(text.commitsFailure({ state: 'failed', failure: FAILURES.http, retryAt: 7 })).toEqual({ failure: FAILURES.http, retryAt: 7 })
    expect(text.commitsFailure(list(CHECKS.ready, CHECKS.refused, CHECKS.failed, { state: 'failed', failure: FAILURES.http }))).toEqual({
      failure: FAILURES.network,
      retryAt: null,
    })
    for (const view of [{ state: 'pending' }, { state: 'loading' }, list(), list(CHECKS.ready, CHECKS.refused, CHECKS.loading)] as CommitsView[]) {
      expect(text.commitsFailure(view)).toBeNull()
    }
    expect(text.checkRefused(list(CHECKS.ready, CHECKS.refused))).toBe(true)
    expect(text.checkRefused(list(CHECKS.ready, CHECKS.failed))).toBe(false)
    expect(text.checkRefused({ state: 'loading' })).toBe(false)
    expectSentence(text.CHECK_REFUSED)
  })

  it('gives the line of every other kind its plain note whatever its check says', () => {
    const FOUND: Record<CheckFound, true> = { unchanged: true, changed: true, conflict: true, 'not-compared': true, 'not-checked': true }
    expect(Object.keys(FOUND)).toContain(text.checkFound(CHECKS.ready))
    for (const check of Object.values(CHECKS)) {
      expect(text.pairingText(paired('a', 'a'), check)).toBe('same commit')
      expect(text.pairingText({ kind: 'added', new: commit('b') }, check)).toBe('added')
      expect(text.pairingText({ kind: 'dropped', old: commit('a') }, check)).toBe('dropped')
    }
  })

  it('has one line for each section that says what it holds, and what a press does where a press does something', () => {
    const notes = [text.HISTORY_MEANS, text.METHOD, text.METHOD_NO_OLD, text.COMMITS_MEAN, text.FILES_MEAN]
    notes.forEach(expectSentence)
    expectDistinct(notes)
    expect(text.HISTORY_MEANS).toContain('Click one to compare it with the push before it')
    expect(text.COMMITS_MEAN).toContain('Click one to compare it alone and read its message')
  })

  it('names the controls of the list and of a line', () => {
    expect(text.COMPARE_COMMIT_ALONE).not.toBe(text.COMPARE_WHOLE_VERSIONS)
  })
})

describe('a focus', () => {
  type Ready = Extract<FocusView, { state: 'ready' }>
  const withOld: Ready = { state: 'ready', new: commit('b'), old: commit('a') }
  const added: Ready = { state: 'ready', new: commit('b'), old: null }
  const dropped: Ready = { state: 'ready', new: null, old: commit('a') }

  it('heads the files with the commit looked at alone, then which diff of it they are: against the old commit, or its own', () => {
    const line = (focus: Ready, view: ViewName): string => `${text.focusTitle(focus, view)} ${text.focusMethod(view)}`
    expect(line(withOld, 'interdiff')).toBe(
      'Only commit bbbbbbb, against aaaaaaa of the old version rebased onto its new parent.',
    )
    expect(line(withOld, 'new')).toBe('Only commit bbbbbbb: its own diff against its parent.')
    expect(line(withOld, 'old')).toBe('Only commit aaaaaaa of the old version: its own diff against its parent.')
    expect(line(added, 'new')).toBe(line(withOld, 'new'))
    expect(line(dropped, 'old')).toBe(line(withOld, 'old'))
  })

  it("names one commit under a commit's own diff: the other commit's SHA, or the old version beside the new commit, falsifies it", () => {
    expect(text.focusTitle(withOld, 'new')).not.toMatch(/aaaaaaa|old/)
    expect(text.focusTitle(withOld, 'old')).not.toMatch(/bbbbbbb|new/)
    for (const view of ['new', 'old'] as const) expect(text.focusMethod(view)).not.toMatch(/old|new/)
    expectSentence(text.FOCUS_PENDING)
  })

  it('prints a word, not a blank, for a commit the focus does not have', () => {
    for (const view of VIEW_NAMES) {
      for (const focus of [added, dropped]) expectSentence(text.focusTitle(focus, view))
    }
    expect(text.focusTitle(added, 'old')).toBe('Only commit unknown of the old version:')
  })

  it('says of an unusable focus which parameter names what, why it cannot be compared, and that nothing is', () => {
    const WHYS: Record<Extract<FocusView, { state: 'unusable' }>['why'], string> = {
      'not-a-sha': 'which is not a full commit SHA of 40 hex digits. Nothing is compared.',
      'not-in-version': "which is not one of the new version's commits. Nothing is compared.",
      'no-parent': 'which has no parent to compare it from. Nothing is compared.',
    }
    const sentences: string[] = []
    for (const why of Object.keys(WHYS) as (keyof typeof WHYS)[]) {
      for (const param of ['only', 'onlyold'] as const) {
        const sentence = text.focusUnusableText({ state: 'unusable', param, text: 'abc', why })
        const tail = param === 'only' ? WHYS[why] : WHYS[why].replace('the new version', 'the old version')
        expect(sentence).toBe(`The address names "abc" as the commit to compare alone (${param}=), ${tail}`)
        sentences.push(sentence)
      }
    }
    expectDistinct(sentences)
    expect(text.focusUnusableText({ state: 'unusable', param: 'only', text: HOSTILE, why: 'not-a-sha' })).toContain(`"${HOSTILE}"`)
  })
})

/// Every function that names a side, with a sample of its inputs.
function sideSentences(words: Words): readonly string[] {
  const roles = Object.keys(ROLES) as CommitRole[]
  const lines: Region = { kind: 'lines', start: 10, lines: ['x\n', 'y\n'] }
  const fileConflict: ConflictItem = { ...linesConflict({ kind: 'absent' }), scope: 'file', sides: { v1: 'deleted', upstream: 'modified' } }
  const sentences: (string | null)[] = [
    ...roles.map((role) => text.sideName(role, words)),
    ...roles.map((role) => text.commitText(role, sha('a'), words)),
    ...roles.map((at) => text.refusalText({ kind: 'tree-unknown', at, commit: sha('c'), dir: 'src', why: 'failed' }, words)),
    text.resultText(RESULTS.refused, words),
    text.verdictText(summary(3, 0, 0, 0, 'equal'), REBASED, words),
    text.verdictText(summary(3, 0, 0, 0, 'equal'), NO_OLD, words),
    text.verdictText(summary(3, 0, 0, 2, 'equal-where-compared'), ONE_BASE, words),
    text.linesText({ added: 5, addedFromUpstream: 2, removed: 3 }, words),
    text.labelText({ kind: 'added' }, words),
    text.labelText({ kind: 'removed' }, words),
    text.labelText({ kind: 'moved', base: 'z.txt', old: 'a.txt', new: 'b.txt' }, words),
    text.deltaText({ kind: 'lines', hunks: [], added: 4, addedFromUpstream: 1, removed: 1, rightEnd: 4 }, words),
    text.notComparedText({ kind: 'binary-both-changed' }, words),
    text.notComparedText({ kind: 'too-large', blobs: roles.map((at) => ({ at, oid: oid('a'), size: 9 })), limit: 5 }, words),
    text.notComparedText({ kind: 'content-unknown', blobs: roles.map((at) => ({ at, oid: oid('a'), why: 'failed' as const })) }, words),
    text.fallbackTitle('b2', words),
    text.fallbackTitle('h1', words),
    text.conflictTitle(fileConflict, words),
    text.conflictTitle(linesConflict(lines), words),
    text.conflictTitle(linesConflict({ kind: 'lines', start: 10, lines: [] }), words),
    text.conflictTitle(linesConflict({ kind: 'binary' }), words),
    text.resolutionText(linesConflict(lines, 'kept-v1'), words),
    text.resolutionText(linesConflict(lines, 'took-upstream'), words),
    text.resolutionText(linesConflict(lines, 'upstream-then-v1'), words),
    text.resolutionText(linesConflict(lines, 'v1-then-upstream'), words),
    text.resolutionText(linesConflict(lines, 'other'), words),
    text.resolutionText({ ...fileConflict, resolution: 'kept-v1' }, words),
    text.resolutionText({ ...fileConflict, v2: { kind: 'absent' }, resolution: 'took-upstream' }, words),
    text.resolutionText({ ...fileConflict, v2: { kind: 'absent' }, resolution: 'other' }, words),
    text.conflictRowSame(words),
    text.conflictPartTitle('sides', words),
    text.conflictPartTitle('upstream', words),
    text.conflictPartTitle('v1', words),
    text.conflictPartTitle('v2', words),
    text.bothChangesText(false, words),
    text.bothChangesText(true, words),
    text.conflictsMean(words),
    text.newBaseLine(words),
    text.upstreamLine(words),
  ]
  return sentences.filter((sentence): sentence is string => sentence !== null)
}

describe('the words of a comparison', () => {
  it('uses one set of sentences for whole versions and for a focus: swapping the nouns of the first gives the second, and a sentence that differs otherwise falsifies this', () => {
    const whole = sideSentences(WHOLE)
    const one = sideSentences(FOCUSED)
    expect(one).toHaveLength(whole.length)
    whole.forEach((sentence, index) => expect(one[index]).toBe(focused(sentence)))
    for (const sentence of one) expect(sentence).not.toMatch(/version|target branch|\bbase\b/)
  })

  it('names the sides of a focus as commits on their parents', () => {
    expect(FOCUSED).toEqual({
      side: 'commit',
      base: 'parent',
      third: 'the new parent',
      thirdBy: 'between the two parents',
      same: 'make the same change',
      own: null,
    })
    expect(WHOLE).toEqual({
      side: 'version',
      base: 'base',
      third: 'the target branch',
      thirdBy: 'by the target branch',
      same: 'have the same content',
      own: null,
    })
  })
})

describe('the views', () => {
  it('offers each view under a word of its own', () => {
    expectDistinct(text.VIEWS.map(text.viewText))
    expectSentence(text.VIEW_CHOICE)
  })

  it('says on each button what it shows, in the nouns of the mode', () => {
    expect(text.VIEWS.map((view) => text.viewTitle(view, WHOLE))).toEqual([
      'the old version, rebased, against the new version',
      "the new version's own diff",
      "the old version's own diff",
    ])
    expect(text.VIEWS.map((view) => text.viewTitle(view, FOCUSED))).toEqual([
      'the old commit, rebased, against the new commit',
      "the new commit's own diff",
      "the old commit's own diff",
    ])
  })

  it('names the switch of a row apart from the switch of the title line', () => {
    expectSentence(text.ROW_VIEW_CHOICE)
    expect(text.ROW_VIEW_CHOICE).not.toBe(text.VIEW_CHOICE)
  })

  it('says under a row set to a view without its file that the view does not touch it, in the nouns of the mode, naming only the sides that view reads', () => {
    expect(text.VIEWS.map((view) => text.notInViewText(view, WHOLE))).toEqual([
      'not changed by either version',
      'not changed by the new version',
      'not changed by the old version',
    ])
    expect(text.VIEWS.map((view) => text.notInViewText(view, FOCUSED))).toEqual([
      'not changed by either commit',
      'not changed by the new commit',
      'not changed by the old commit',
    ])
    for (const words of [WHOLE, FOCUSED]) {
      expect(text.notInViewText('new', words)).not.toMatch(/\bold\b/)
      expect(text.notInViewText('old', words)).not.toMatch(/\bnew\b/)
      expectDistinct(text.VIEWS.map((view) => text.notInViewText(view, words)))
    }
  })

  it("says under a row set to a view on its way which diff is loading, in the nouns of the mode", () => {
    expect(text.VIEWS.map((view) => text.rowLoadingText(view, WHOLE))).toEqual([
      'Loading the interdiff',
      "Loading the new version's own diff",
      "Loading the old version's own diff",
    ])
    expect(text.VIEWS.map((view) => text.rowLoadingText(view, FOCUSED))).toEqual([
      'Loading the interdiff',
      "Loading the new commit's own diff",
      "Loading the old commit's own diff",
    ])
  })

  it('says under the title of the files of whole versions which diff they are; an own diff names its side and not the other', () => {
    expect(text.filesMean('interdiff')).toBe(text.FILES_MEAN)
    expect(text.filesMean('new')).toBe("The new version's own diff against its base.")
    expect(text.filesMean('old')).toBe("The old version's own diff against its base.")
    expect(text.filesMean('new')).not.toMatch(/\bold\b/)
    expect(text.filesMean('old')).not.toMatch(/\bnew\b/)
  })
})

/// The four commits of a side's own diff: its base three times, then its head.
const OWN = { b1: REBASED.b2, h1: REBASED.b2, b2: REBASED.b2, h2: REBASED.h2 }

/// Every sentence that names a side and that a side's own diff can print:
/// the old side of such a comparison is empty, so it has no conflict, no
/// change under it and no file in two places.
function ownSentences(words: Words): readonly string[] {
  const roles = Object.keys(ROLES) as CommitRole[]
  const sentences: (string | null)[] = [
    ...roles.map((role) => text.sideName(role, words)),
    ...roles.map((role) => text.commitText(role, sha('a'), words)),
    ...roles.map((at) => text.refusalText({ kind: 'tree-unknown', at, commit: sha('c'), dir: 'src', why: 'failed' }, words)),
    text.verdictText(summary(3, 0, 0, 0, 'equal'), OWN, words),
    text.verdictText(summary(3, 0, 0, 2, 'equal-where-compared'), OWN, words),
    text.renamesNotFollowedText({ renamesFollowed: false, upstreamRenamesFollowed: true }, words),
    text.linesText({ added: 5, addedFromUpstream: 0, removed: 3 }, words),
    text.labelText({ kind: 'added' }, words),
    text.labelText({ kind: 'removed' }, words),
    text.labelText({ kind: 'renamed', from: 'a.txt' }, words),
    text.notComparedText({ kind: 'too-large', blobs: roles.map((at) => ({ at, oid: oid('a'), size: 9 })), limit: 5 }, words),
    text.notComparedText({ kind: 'content-unknown', blobs: roles.map((at) => ({ at, oid: oid('a'), why: 'failed' as const })) }, words),
  ]
  return sentences.filter((sentence): sentence is string => sentence !== null)
}

describe("one side's own diff", () => {
  const SIDES: readonly SideName[] = ['new', 'old']

  it('keeps the nouns of the mode and adds the side', () => {
    for (const words of [WHOLE, FOCUSED]) {
      for (const side of SIDES) expect(text.ownDiff(words, side)).toEqual({ ...words, own: side })
    }
  })

  it('names the four commits as the one side they are of: its base three times, then its head', () => {
    const roles: readonly CommitRole[] = ['b1', 'h1', 'b2', 'h2']
    const old = text.ownDiff(WHOLE, 'old')
    expect(roles.map((role) => text.sideName(role, old))).toEqual(['the old base', 'the old base', 'the old base', 'the old version'])
    expect(roles.map((role) => text.commitText(role, sha('a'), old))).toEqual([
      'old base aaaaaaa',
      'old base aaaaaaa',
      'old base aaaaaaa',
      'old aaaaaaa',
    ])
    const commit = text.ownDiff(FOCUSED, 'new')
    expect(roles.map((role) => text.sideName(role, commit))).toEqual(['the new parent', 'the new parent', 'the new parent', 'the new commit'])
  })

  it('names that side and never the other in every sentence it can print; "new" in the old side\'s diff, or "old" in the new side\'s, falsifies it', () => {
    for (const words of [WHOLE, FOCUSED]) {
      const ofNew = ownSentences(text.ownDiff(words, 'new'))
      const ofOld = ownSentences(text.ownDiff(words, 'old'))
      for (const sentence of ofNew) expect(sentence).not.toMatch(/\bold\b/)
      for (const sentence of ofOld) expect(sentence).not.toMatch(/\bnew\b/)
      // One set of sentences: the side's name is the only thing that differs.
      expect(ofOld).toEqual(ofNew.map((sentence) => sentence.replace(/\bnew\b/g, 'old')))
      for (const sentence of [...ofNew, ...ofOld]) expect(sentence).not.toMatch(/both|\b(versions|commits)\b|target branch|two parents/)
    }
  })

  it('reads a file the side adds or removes as "created" or "deleted": there is no other side to tell it from', () => {
    for (const words of [WHOLE, FOCUSED]) {
      for (const side of SIDES) {
        expect(text.labelText({ kind: 'added' }, text.ownDiff(words, side))).toBe('created')
        expect(text.labelText({ kind: 'removed' }, text.ownDiff(words, side))).toBe('deleted')
      }
    }
  })

  it('says of an own diff without a change that its side changes nothing against its base, in the sentence the new side has', () => {
    const equal = summary(3, 0, 0, 0, 'equal')
    expect(text.verdictText(equal, OWN, text.ownDiff(WHOLE, 'new'))).toBe(ONE_SIDE)
    expect(text.verdictText(equal, OWN, text.ownDiff(WHOLE, 'old'))).toBe('The old version changes nothing against its base')
    expect(text.verdictText(equal, OWN, text.ownDiff(FOCUSED, 'old'))).toBe('The old commit changes nothing against its parent')
    expect(text.verdictText(summary(0, 0, 0, 0, 'equal'), OWN, text.ownDiff(FOCUSED, 'new'))).toBe('The new commit changes nothing against its parent')
  })

  it('says whose renames were not followed: the one side\'s', () => {
    const lost = { renamesFollowed: false, upstreamRenamesFollowed: true }
    expect(text.renamesNotFollowedText(lost, text.ownDiff(WHOLE, 'old'))).toMatch(/^Renames made by the old version not followed: /)
    expect(text.renamesNotFollowedText(lost, text.ownDiff(FOCUSED, 'new'))).toMatch(/^Renames made by the new commit not followed: /)
    expect(text.renamesNotFollowedText(lost, WHOLE)).toMatch(/^Renames made by the versions not followed: /)
  })
})

describe('the two rules of wording, over every exported sentence', () => {
  const EQUAL = /pure rebase|no differences|changes nothing|nothing differs/i

  it('keeps the sentences of a comparison without differences to verdictText and "no changes" out of everything: a constant or a sample sentence holding either falsifies this', () => {
    const constants = Object.values<unknown>(text).filter((value) => typeof value === 'string')
    expect(constants.length).toBeGreaterThan(5)
    for (const constant of constants) {
      expectSentence(constant)
      expect(constant).not.toMatch(EQUAL)
    }
    const equal = summary(3, 0, 0, 0, 'equal')
    const unfinished = Object.values(RESULTS).filter((result) => result.state !== 'ready')
    const samples = [
      ...Object.values(FAILURES).map((failure) => text.failureText(failure, true, 'UTC')),
      ...Object.values(FETCHES).map(text.fetchText),
      ...Object.values(VERSIONS).map((view) => text.versionText(view, sha('a'))),
      ...Object.values(CHECKS).map(text.checkText),
      text.checkText(checked(equal)),
      text.checkText(checked(summary(3, 0, 0, 2, 'equal-where-compared'))),
      ...VIEW_NAMES.map((view) => text.focusTitle({ state: 'ready', new: commit('b'), old: commit('a') }, view)),
      ...VIEW_NAMES.map(text.focusMethod),
      ...VIEW_NAMES.map(text.filesMean),
      ...VIEW_NAMES.map(text.viewText),
      ...VIEW_NAMES.flatMap((view) => [WHOLE, FOCUSED].map((words) => text.viewTitle(view, words))),
      ...VIEW_NAMES.flatMap((view) => [WHOLE, FOCUSED].flatMap((words) => [text.notInViewText(view, words), text.rowLoadingText(view, words)])),
      text.focusUnusableText({ state: 'unusable', param: 'only', text: 'abc', why: 'no-parent' }),
    ]
    for (const words of [WHOLE, FOCUSED]) {
      const verdicts = [REBASED, ONE_BASE, NO_OLD].map((four) => text.verdictText(equal, four, words))
      verdicts.push(text.verdictText(summary(3, 0, 0, 2, 'equal-where-compared'), ONE_BASE, words))
      for (const verdict of verdicts) expect(verdict).toMatch(EQUAL)
      samples.push(...unfinished.map((result) => text.resultText(result, words)))
      samples.push(...sideSentences(words).filter((sentence) => !verdicts.includes(sentence)))
      for (const four of [REBASED, ONE_BASE, NO_OLD]) {
        samples.push(text.verdictText(summary(3, 0, 0, 2, 'equal'), four, words))
        samples.push(text.verdictText(summary(3, 1, 0, 0, 'equal'), four, words))
      }
    }
    for (const sample of samples) {
      if (sample === null) continue
      expect(sample).not.toMatch(EQUAL)
      expect(sample).not.toMatch(/no changes/i)
    }
  })
})
