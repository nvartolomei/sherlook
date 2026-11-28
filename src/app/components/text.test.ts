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
import type { ConflictPart, FailureRemedy, Words } from './text.ts'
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
  it('has a different sentence for every failure, with or without a token, and words and a Retry for a kind the types did not foresee', () => {
    const odd = { kind: 'from-a-newer-version' } as unknown as Failure
    for (const hasToken of [true, false]) {
      const sentences = [...Object.values(FAILURES), odd].map((failure) => text.failureText(failure, hasToken, 'UTC'))
      sentences.forEach(expectSentence)
      expectDistinct(sentences)
    }
    expect(text.failureRemedy(odd)).toBe('retry')
  })

  it('asks for a token, and does not call a missing one invalid, when none is stored', () => {
    expect(text.failureText(FAILURES.unauthorized, false)).toBe(text.NEEDS_TOKEN)
    for (const failure of Object.values(FAILURES)) {
      if (failure.kind !== 'unauthorized') expect(text.failureText(failure, false, 'UTC')).toBe(text.failureText(failure, true, 'UTC'))
    }
  })

  it('passes messages and the status from outside through unchanged, as text for a text node, and adds nothing for messages that are not there', () => {
    expect(text.failureText({ kind: 'graphql', messages: [HOSTILE] }, true)).toBe(`GitHub GraphQL error: ${HOSTILE}`)
    expect(text.failureText({ kind: 'internal', message: HOSTILE }, true)).toBe(`Internal error: ${HOSTILE}`)
    expect(text.failureText(FAILURES.http, true)).toContain('502')
    expect(text.failureText(FAILURES.graphql, true)).toContain('first message; second message')
    expect(text.failureText({ kind: 'graphql', messages: [] }, true)).toBe('GitHub GraphQL error')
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
        for (const dir of ['', 'src/app', HOSTILE]) {
          const refusal: Refusal = { kind: 'tree-unknown', at, commit: sha('c'), dir, why }
          const sentence = text.refusalText(refusal, WHOLE)
          expectSentence(sentence)
          expect(sentence.startsWith('Comparison refused: the listing of ')).toBe(true)
          expect(sentence).toContain(dir === '' ? 'the root' : dir)
          expect(sentence).toContain(`in ${ROLES[at]} (ccccccc) could not be read`)
          expect(sentence).toContain(text.unknownWhyText(why))
          expect(sentence).not.toMatch(/added|removed|identical|unchanged|equals|no differences|nothing differs/i)
          sentences.push(sentence)
        }
      }
    }
    expectDistinct(sentences)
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
  it("has a different sentence for every state of a version, with the version's own head, commits, base, distance and tip", () => {
    const sentences = Object.values(VERSIONS).map((view) => text.versionText(view, sha('a')))
    sentences.forEach(expectSentence)
    expectDistinct(sentences)
    expectSentence(text.versionText({ state: 'empty', at: null }, null))
    expectSentence(text.unavailableText(null))
    expect(text.versionText(VERSIONS.unavailable, sha('e'))).toContain('eeeeeee')
    const based = (tip: CandidateTip, ownCommits: number, behind: number): VersionView => ({
      state: 'based',
      version: { base: sha('b'), head: sha('a') },
      tip,
      ownCommits,
      behind,
    })
    const sentence = text.versionText(based(TIPS['base-push'], 3, 12), sha('a'))
    for (const part of ['3 commits', 'bbbbbbb', '12 behind', 'ddddddd']) expect(sentence).toContain(part)
    expect(text.versionText(based(TIPS['pr-base'], 1, 0), sha('a'))).toMatch(/^1 commit on base bbbbbbb; at the target tip/)
    expectDistinct(Object.values(TIPS).map((tip) => text.versionText(based(tip, 3, 12), sha('a'))))
  })

  it('says of a version that failed only that it is not loaded: the failure is printed once, by a notice', () => {
    for (const failure of Object.values(FAILURES)) {
      expect(text.versionText({ state: 'failed', failure, retryAt: null }, sha('a'))).toBe(text.NOT_LOADED)
    }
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
  it('has a different sentence for every state; one that failed part way counts the files it has, of all', () => {
    const sentences = Object.values(RESULTS).map((result) => text.resultText(result, WHOLE))
    sentences.forEach(expectSentence)
    expectDistinct(sentences)
    expect(text.resultText(RESULTS.failed, WHOLE)).toContain('2 of 5 files')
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
      const order: RowStatus[] = []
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
        order.push(status)
      }
      expect(read, sentence).toEqual(s.counts)
      expect(order, sentence).toEqual(statuses.map((part) => part.status))
      expect(statuses.map((part) => part.status)).toEqual(text.STATUS_ORDER.filter((status) => s.counts[status] > 0))
      expect(statuses.reduce((sum, part) => sum + part.count, 0)).toBe(s.rows)
      expect(text.filesTotalText(s)).toBe(lead === null ? null : `${s.rows} files:`)
    }
    // Disjoint statuses: "3 changed · 2 with conflicts" would read as two of the three.
    expect(text.STATUS_ORDER.indexOf('conflict')).toBeLessThan(text.STATUS_ORDER.indexOf('changed'))
    expect(text.countsText(summary(0, 0, 0, 0, 'equal'))).toBe(text.NO_FILES)
    expect(text.resultText(RESULTS.ready, WHOLE)).toBe(text.NO_FILES)
  })

  it('says that nothing differs only for the verdict equal with every file unchanged; any summary with a file not compared, changed or in conflict that gets such a sentence falsifies this', () => {
    const next = random(4)
    // The last: a commit compared with none, whose old side is its own base.
    const fours = [REBASED, ONE_BASE, NO_OLD, { ...REBASED, h1: REBASED.b1 }]
    for (let i = 0; i < 2000; i++) {
      const pick = (): number => (next() < 0.5 ? 0 : Math.floor(next() * 4))
      const s = summary(pick(), pick(), pick(), pick(), verdicts[Math.floor(next() * verdicts.length)])
      const four = fours[Math.floor(next() * fours.length)]
      const words = next() < 0.5 ? WHOLE : FOCUSED
      const sentence = text.verdictText(s, four, words)
      const allIdentical = s.counts.changed + s.counts.conflict + s.counts['not-compared'] === 0
      const oneSide = four.h1 === four.b1
      const rebased = !oneSide && four.b1 !== four.b2
      const whole = oneSide ? ONE_SIDE : rebased ? PURE_REBASE : SAME_BASE
      const equal = words === WHOLE || rebased ? whole : oneSide ? focused(ONE_SIDE) : SAME_PARENT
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

  it('does not say equal for a summary whose counts do not add up to its rows', () => {
    for (const four of [REBASED, ONE_BASE, NO_OLD]) expect(text.verdictText({ ...summary(2, 0, 0, 0, 'equal'), rows: 3 }, four, WHOLE)).toBeNull()
  })

  it("prints the summary's own line counts, and the target branch's share of the added lines only when there is one", () => {
    for (const [added, addedFromUpstream, removed] of [[5, 2, 3], [1, 1, 0], [0, 0, 7]]) {
      const counts = { added, addedFromUpstream, removed }
      const share = text.upstreamShareText(counts, WHOLE)
      if (addedFromUpstream === 0) expect(share).toBeNull()
      else expect(share).toMatch(new RegExp(`^${addedFromUpstream} added ${addedFromUpstream === 1 ? 'line' : 'lines'} from `))
      const lines = text.linesText(counts, WHOLE)
      expect(lines.startsWith(`+${added} -${removed}`), lines).toBe(true)
      expect(lines.includes('target branch'), lines).toBe(share !== null)
    }
  })

  it('says whose renames were not followed, for each side whose file list is incomplete, and nothing when all were; an own diff names its one side', () => {
    const say = (renamesFollowed: boolean, upstreamRenamesFollowed: boolean, words: Words = WHOLE) =>
      text.renamesNotFollowedText({ renamesFollowed, upstreamRenamesFollowed }, words)
    expect(say(true, true)).toBeNull()
    expect(say(true, false)).toMatch(/^Renames made by the target branch not followed: /)
    expect(say(false, true)).toMatch(/^Renames made by the versions not followed: /)
    expect(say(false, false)).toMatch(/^Renames not followed: /)
    expect(say(true, false, FOCUSED)).toMatch(/^Renames made between the two parents not followed: /)
    expect(say(false, true, FOCUSED)).toMatch(/^Renames made by the commits not followed: /)
    expect(say(true, true, FOCUSED)).toBeNull()
    expect(say(false, true, text.ownDiff(WHOLE, 'old'))).toMatch(/^Renames made by the old version not followed: /)
    expect(say(false, true, text.ownDiff(FOCUSED, 'new'))).toMatch(/^Renames made by the new commit not followed: /)
  })

  it('counts the older commits the list leaves out, by version, and says nothing of a version listed whole', () => {
    expect(text.unlistedCommitsText({ old: 0, new: 0 })).toBeNull()
    expect(text.unlistedCommitsText({ old: 0, new: 13281 })).toBe('Older commits not listed: 13281 of the new version')
    expect(text.unlistedCommitsText({ old: 300, new: 0 })).toBe('Older commits not listed: 300 of the old version')
    expect(text.unlistedCommitsText({ old: 300, new: 1 })).toBe('Older commits not listed: 300 of the old version, 1 of the new version')
  })
})

describe('rows', () => {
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

  it('speaks of lines only when the new version has lines there, and of the old version\'s lines when it has those and no more: a sentence about lines beside "no file", a binary file or a submodule falsifies this', () => {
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
    expect(text.resolutionText(resolved('other', A), WHOLE)).toMatch(/^Resolved by keeping the old version's lines and deleting lines next to them/)
  })

  it('heads the full diff of a file with the tags its lines really carry: each one for up to three conflicts, the first and last for more', () => {
    for (let conflicts = 1; conflicts <= 40; conflicts++) {
      const sentence = text.conflictRowDelta(conflicts)
      const named = [...sentence.matchAll(/!(\d+)/g)].map((match) => Number(match[1]))
      expect(Math.max(...named), sentence).toBe(conflicts)
      expect(named, sentence).toContain(1)
      if (conflicts <= 3) for (let mark = 1; mark <= conflicts; mark++) expect(named, sentence).toContain(mark)
      else expect(sentence).toContain(`!1 to !${conflicts}`)
    }
  })
})

describe('the address', () => {
  it('says which parameter of the address is not a SHA, as the head of which side, and that nothing is compared', () => {
    expect(text.unnamedText('commit', 'abc')).toContain('"abc" as the new head (commit=)')
    expect(text.unnamedText('base', HOSTILE)).toContain(`"${HOSTILE}" as the old head (base=)`)
    expect(text.unnamedText('base', 'abc')).toContain('Nothing is compared')
  })
})

describe('lines and commits', () => {
  it('counts the lines a long block, a gap or an end of a diff leaves out once, as their own number with the noun in its number, at the end they are at', () => {
    for (const lines of [1, 37, 1200]) {
      const count = `${lines.toLocaleString('en-US')} ${lines === 1 ? 'line' : 'lines'}`
      for (const end of ['above', 'below'] as const) {
        const sentences = [
          text.gapText(lines),
          text.longLinesText(false, lines),
          text.longLinesText(true, lines),
          text.endLinesText(end, lines),
          text.endControlLabel('all', end, lines),
        ]
        for (const sentence of sentences) {
          expect(sentence.match(/\d[\d,]*/g), sentence).toEqual([lines.toLocaleString('en-US')])
          expect(sentence, sentence).toMatch(new RegExp(`(^|\\s)${count}(?!\\w)`))
        }
        for (const sentence of [text.endLinesText(end, lines), text.endControlLabel('all', end, lines), text.endControlLabel('more', end, lines)]) {
          expect(sentence).toMatch(new RegExp(`\\b${end}$`))
        }
      }
    }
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
})

describe('a focus', () => {
  type Ready = Extract<FocusView, { state: 'ready' }>
  const withOld: Ready = { state: 'ready', new: commit('b'), old: commit('a') }
  const added: Ready = { state: 'ready', new: commit('b'), old: null }
  const dropped: Ready = { state: 'ready', new: null, old: commit('a') }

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
  })

  it('says of an unusable focus which parameter names what, why it cannot be compared, of which version, and that nothing is', () => {
    const WHYS: Record<Extract<FocusView, { state: 'unusable' }>['why'], true> = { 'not-a-sha': true, 'not-in-version': true, 'no-parent': true }
    const sentences: string[] = []
    for (const why of Object.keys(WHYS) as (keyof typeof WHYS)[]) {
      for (const param of ['only', 'onlyold'] as const) {
        const sentence = text.focusUnusableText({ state: 'unusable', param, text: HOSTILE, why })
        expect(sentence).toContain(`"${HOSTILE}"`)
        expect(sentence).toContain(`(${param}=)`)
        expect(sentence).toMatch(/Nothing is compared\.$/)
        if (why === 'not-in-version') expect(sentence).toContain(param === 'only' ? 'the new version' : 'the old version')
        sentences.push(sentence)
      }
    }
    expectDistinct(sentences)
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

})

describe('the views', () => {
  it('says of one view, on its button, under a row set to it and over the files, only the sides it reads, in the nouns of the mode: "old" of the new side\'s own diff, or "new" of the old side\'s, falsifies it', () => {
    for (const words of [WHOLE, FOCUSED]) {
      const sentences = {
        viewTitle: (view: ViewName) => text.viewTitle(view, words),
        notInViewText: (view: ViewName) => text.notInViewText(view, words),
        rowLoadingText: (view: ViewName) => text.rowLoadingText(view, words),
        ...(words === WHOLE ? { filesMean: text.filesMean } : {}),
      }
      for (const [name, say] of Object.entries(sentences)) {
        expectDistinct(text.VIEWS.map(say))
        for (const [side, other] of [['new', 'old'], ['old', 'new']] as const) {
          const sentence = say(side)
          expect(sentence, name).toMatch(new RegExp(`\\b${side} ${words.side}`))
          expect(sentence, name).not.toMatch(new RegExp(`\\b${other}\\b`))
        }
        for (const view of text.VIEWS) expect(say(view), name).not.toMatch(words === WHOLE ? /\bcommits?\b/ : /\bversions?\b/)
      }
    }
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
  it('names that side and never the other in every sentence it can print, and says without a change that the side changes nothing; "new" in the old side\'s diff, or "old" in the new side\'s, falsifies it', () => {
    for (const words of [WHOLE, FOCUSED]) {
      const ofNew = ownSentences(text.ownDiff(words, 'new'))
      const ofOld = ownSentences(text.ownDiff(words, 'old'))
      for (const side of ['new', 'old'] as const) {
        expect(text.verdictText(summary(3, 0, 0, 0, 'equal'), OWN, text.ownDiff(words, side))).toMatch(
          new RegExp(`^The ${side} ${words.side} changes nothing against its ${words.base}$`),
        )
      }
      for (const sentence of ofNew) expect(sentence).not.toMatch(/\bold\b/)
      for (const sentence of ofOld) expect(sentence).not.toMatch(/\bnew\b/)
      // One set of sentences: the side's name is the only thing that differs.
      expect(ofOld).toEqual(ofNew.map((sentence) => sentence.replace(/\bnew\b/g, 'old')))
      for (const sentence of [...ofNew, ...ofOld]) expect(sentence).not.toMatch(/both|\b(versions|commits)\b|target branch|two parents/)
    }
  })
})

describe('unions', () => {
  const STATUSES: Record<RowStatus, true> = { identical: true, changed: true, conflict: true, 'not-compared': true }
  const LABELS: Record<RowLabel['kind'], RowLabel> = {
    added: { kind: 'added' },
    removed: { kind: 'removed' },
    mode: { kind: 'mode', from: 0o100644, to: 0o100755 },
    'file-kind': { kind: 'file-kind', from: 'file', to: 'symlink' },
    renamed: { kind: 'renamed', from: HOSTILE },
    moved: { kind: 'moved', base: 'was.txt', old: 'was.txt', new: 'now.txt' },
    coarse: { kind: 'coarse' },
    'only-new': { kind: 'only-new' },
    'only-old': { kind: 'only-old' },
  }
  const MOVED_FROM_BASE: RowLabel = { kind: 'moved', base: 'first.txt', old: 'was.txt', new: 'now.txt' }
  const DELTAS: Record<Delta['kind'], Delta> = {
    none: { kind: 'none' },
    lines: { kind: 'lines', hunks: [], added: 4, addedFromUpstream: 0, removed: 1, rightEnd: 4 },
    binary: { kind: 'binary' },
    submodule: { kind: 'submodule', from: null, to: oid('e') },
  }
  const TOO_LARGE: NotComparedReason = {
    kind: 'too-large',
    blobs: [{ at: 'h1', oid: oid('a'), size: 1200000 }, { at: 'h2', oid: oid('b'), size: 1000001 }],
    limit: 1000000,
  }
  const REASONS: Record<NotComparedReason['kind'], NotComparedReason> = {
    'too-large': TOO_LARGE,
    'content-unknown': { kind: 'content-unknown', blobs: [{ at: 'b2', oid: oid('a'), why: 'failed' }] },
    'binary-both-changed': { kind: 'binary-both-changed' },
  }
  const FALLBACKS: Record<Fallback['from'], true> = { b2: true, h1: true }
  /// One word per action, as a title says it of the side that did it.
  const ACTIONS: Record<SideAction, string> = { added: 'added', deleted: 'deleted', modified: 'modified', 'type-changed': 'type changed' }
  const actions = Object.keys(ACTIONS) as SideAction[]
  const fileConflict = (v1: SideAction, upstream: SideAction): ConflictItem => ({ ...linesConflict({ kind: 'absent' }), scope: 'file', sides: { v1, upstream } })
  const RESOLUTIONS: Record<ConflictItem['resolution'], true> = {
    'kept-v1': true,
    'took-upstream': true,
    'upstream-then-v1': true,
    'v1-then-upstream': true,
    other: true,
  }
  const resolution = (r: ConflictItem['resolution'], words: Words): string =>
    text.resolutionText(linesConflict({ kind: 'lines', start: 1, lines: ['o\n'] }, r), words)
  // `lines` stands for a region of no lines: one with lines has no words, the page draws them.
  const REGIONS: Record<Region['kind'], Region> = {
    lines: { kind: 'lines', start: 3, lines: [] },
    absent: { kind: 'absent' },
    binary: { kind: 'binary' },
    submodule: { kind: 'submodule', commit: oid('e') },
  }
  const PARTS: Record<ConflictPart, true> = { sides: true, upstream: true, v1: true, v2: true }
  const KINDS: Record<HeadRow['kind'], true> = { created: true, push: true, 'force-push': true, merge: true, inferred: true }
  const NOTES: Record<HistoryNote, true> = { 'older-pushes-not-loaded': true, 'pushes-may-be-folded': true }
  const push = (before: CommitSha | null, after: CommitSha | null): Separator => ({ kind: 'base-force-pushed', at: 0, actor: null, before, after })
  const changed = (to: string, automatic: boolean): Separator => ({ kind: 'base-changed', at: 0, actor: null, from: 'dev', to, automatic })
  const SEPARATORS: readonly Separator[] = [push(sha('a'), sha('b')), push(null, sha('b')), push(null, null), changed('main', false), changed(HOSTILE, true)]
  const ENDINGS: Record<LineEnding, true> = { crlf: true, lf: true, none: true }
  const keys = <K extends string>(record: Record<K, unknown>): K[] => Object.keys(record) as K[]

  /// The sentence of each member of each union the page tells apart.
  const UNIONS: Record<string, (words: Words) => readonly (string | null)[]> = {
    'row statuses': () => keys(STATUSES).map(text.statusText),
    labels: (words) => [...Object.values(LABELS), MOVED_FROM_BASE].map((label) => text.labelText(label, words)),
    deltas: (words) => Object.values(DELTAS).map((delta) => text.deltaText(delta, words)),
    'not-compared reasons': (words) => Object.values(REASONS).map((reason) => text.notComparedText(reason, words)),
    fallbacks: (words) => keys(FALLBACKS).map((from) => text.fallbackTitle(from, words)),
    'file-conflict titles': (words) => actions.flatMap((v1) => actions.map((upstream) => text.conflictTitle(fileConflict(v1, upstream), words))),
    resolutions: (words) => keys(RESOLUTIONS).map((r) => resolution(r, words)),
    regions: () => Object.values(REGIONS).map(text.regionText),
    'conflict-panel parts': (words) => keys(PARTS).map((part) => text.conflictPartTitle(part, words)),
    'history row kinds': () => keys(KINDS).map(text.rowKindText),
    'history notes': () => keys(NOTES).map(text.noteText),
    'target branch events': () => SEPARATORS.map(text.separatorText),
    'line endings': () => keys(ENDINGS).map(text.endingText),
    views: () => text.VIEWS.map(text.viewText),
  }

  it.each(Object.keys(UNIONS))('gives each member of the %s a sentence of its own, under either set of words', (union) => {
    for (const words of [WHOLE, FOCUSED]) {
      const sentences = UNIONS[union](words)
      sentences.forEach(expectSentence)
      expectDistinct(sentences as string[])
    }
  })

  it('prints text from outside as it is, and claims nothing it does not have: no words over lines, no result for a row not compared, no commit the event did not give', () => {
    expect(text.labelText(LABELS.renamed, WHOLE)).toContain(HOSTILE)
    expect(text.labelText(MOVED_FROM_BASE, WHOLE)).toContain('first.txt')
    expect(text.separatorText(changed(HOSTILE, true))).toContain(HOSTILE)
    expect(text.regionText({ kind: 'lines', start: 3, lines: ['a\n'] })).toBeNull()
    expect(text.regionText(REGIONS.lines)).toMatch(/no lines/)
    expect(text.fallbackTitle('b2', WHOLE)).toMatch(/^not compared/)
    expect(text.separatorText(push(null, sha('b')))).not.toMatch(/\bfrom\b/)
    expect(text.separatorText(push(null, null))).not.toMatch(/\b(from|to)\b/)
  })

  it('says which way a change went and which side did what: swapping from and to, old and new, or the two sides falsifies it', () => {
    const inOrder = (sentence: string, ...parts: string[]): void => {
      const at = parts.map((part) => sentence.indexOf(part))
      expect(at.every((index) => index >= 0), `${sentence} holds ${parts.join(', ')}`).toBe(true)
      expect(at, `${sentence} has ${parts.join(', ')} in order`).toEqual([...at].sort((a, b) => a - b))
    }
    inOrder(text.labelText(LABELS.moved, WHOLE), 'old', 'was.txt', 'new', 'now.txt')
    inOrder(text.deltaText({ kind: 'submodule', from: oid('d'), to: oid('e') }, WHOLE), oid('d'), oid('e'))
    inOrder(text.deltaText(DELTAS.submodule, WHOLE), 'none', oid('e'))
    expect(text.deltaText(DELTAS.lines, WHOLE)).toContain('+4 -1')
    for (const words of [WHOLE, FOCUSED]) {
      const reason = text.notComparedText(TOO_LARGE, words)
      inOrder(reason, `1,200,000 bytes in ${text.sideName('h1', words)}`, `1,000,001 bytes in ${text.sideName('h2', words)}`, '1,000,000')
      inOrder(resolution('upstream-then-v1', words), words.third, `old ${words.side}`)
      inOrder(resolution('v1-then-upstream', words), `old ${words.side}`, words.third)
    }
    for (const v1 of actions) {
      for (const upstream of actions) {
        const title = text.conflictTitle(fileConflict(v1, upstream), WHOLE)
        expect(title).toContain(`${ACTIONS[v1]} by the old version`)
        expect(title).toContain(`${ACTIONS[upstream]} by the target branch`)
      }
    }
    inOrder(text.separatorText(push(sha('a'), sha('b'))), 'from aaaaaaa', 'to bbbbbbb')
    inOrder(text.separatorText(changed('main', false)), 'from dev', 'to main')
    expect(text.rowKindText('force-push')).toMatch(/force/)
    expect(text.rowKindText('push')).not.toMatch(/force/)
    expect(text.endingText('crlf')).toMatch(/\bCRLF\b/)
    expect(text.endingText('lf')).toMatch(/(?<!CR)LF\b/)
    expect(text.endingText('lf')).not.toContain('CRLF')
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
