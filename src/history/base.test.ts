import { describe, expect, it } from 'vitest'
import type { CommitSha } from '../core/types.ts'
import type { PullRequestSnapshot, RangeAnswer, TimelineEvent } from '../github/types.ts'
import { candidateTips, chooseBase } from './base.ts'
import { buildHistory } from './rows.ts'
import {
  below,
  created,
  forced,
  inTimelineOrder,
  pushed,
  random,
  randomStory,
  sha,
  snapshotOf,
  TARGET,
  tell,
} from './scenario.ts'
import type { CandidateTip } from './types.ts'

const [A, B, C, D] = [1, 2, 3, 4].map(sha)
/// Tips the target branch had: P1 to P4 around force pushes, OLD for an earlier target.
const [P1, P2, P3, P4, OLD] = [0x71, 0x72, 0x73, 0x74, 0x7f].map(sha)
const [M1, M2, M3] = [0x81, 0x82, 0x83].map(sha)

function baseForcePush(before: CommitSha | null, after: CommitSha | null, at: number): TimelineEvent {
  return { kind: 'base-force-pushed', at, actor: 'cy', before, after }
}

function baseChanged(from: string, to: string, at: number): TimelineEvent {
  return { kind: 'base-changed', at, actor: null, from, to, automatic: true }
}

function withEvents(snapshot: PullRequestSnapshot, events: readonly TimelineEvent[]): PullRequestSnapshot {
  return { ...snapshot, events: inTimelineOrder([...snapshot.events, ...events]) }
}

function tipsOf(snapshot: PullRequestSnapshot, head: CommitSha): readonly CandidateTip[] {
  return candidateTips(snapshot, buildHistory(snapshot), head)
}

function found(mergeBase: CommitSha, aheadBy: number, behindBy: number): RangeAnswer {
  return { kind: 'found', mergeBase, aheadBy, behindBy }
}

const NOT_FOUND: RangeAnswer = { kind: 'not-found' }

/// The branch is created at A; the pull request opens; B is force-pushed at 2000 and C at 3000.
const story = tell({ before: [created(A, 900)], createdAt: 1000, during: [forced(B, 2000), forced(C, 3000)] })

describe('candidate target tips', () => {
  it('is baseRefOid alone for a pull request with no base events; a second candidate falsifies it', () => {
    const snapshot = snapshotOf(story)

    for (const head of [A, B, C, sha(0xdead)]) {
      expect(tipsOf(snapshot, head)).toEqual([{ sha: TARGET, source: 'pr-base' }])
    }
  })

  it('holds both commits of the base force pushes on each side of the head’s push; a missing one of the four falsifies it', () => {
    const snapshot = withEvents(snapshotOf(story), [
      baseForcePush(sha(0x61), sha(0x62), 1200),
      baseForcePush(P1, P2, 1500),
      baseForcePush(P3, P4, 2500),
      baseForcePush(sha(0x63), sha(0x64), 3500),
    ])

    expect(tipsOf(snapshot, B)).toEqual([
      { sha: TARGET, source: 'pr-base' },
      { sha: P1, source: 'base-push' },
      { sha: P2, source: 'base-push' },
      { sha: P3, source: 'base-push' },
      { sha: P4, source: 'base-push' },
    ])
  })

  it('holds the tip a base force push left whether GitHub stamped it before or after the head push it belongs to', () => {
    for (const skew of [-2, -1, 0, 1, 2]) {
      const snapshot = withEvents(snapshotOf(story), [baseForcePush(P1, P2, 2000 + skew)])
      const tips = tipsOf(snapshot, B).map((tip) => tip.sha)

      expect(tips, `skew ${skew}: the tip the head was rebased onto`).toContain(P2)
      expect(tips, `skew ${skew}: the tip it replaced`).toContain(P1)
    }
  })

  it('looks past a retarget to the nearest base force push', () => {
    const snapshot = withEvents(snapshotOf(story), [baseForcePush(P1, P2, 1500), baseChanged('parent', 'main', 1800)])

    expect(tipsOf(snapshot, B).map((tip) => tip.sha)).toEqual([TARGET, P1, P2])
  })

  it('gives a head that is a row twice the neighbours of both rows', () => {
    const twice = tell({ before: [created(A, 900)], createdAt: 1000, during: [forced(B, 2000), forced(A, 3000)] })
    const snapshot = withEvents(snapshotOf(twice), [baseForcePush(P1, P2, 1500), baseForcePush(P3, P4, 2500)])

    expect(tipsOf(snapshot, A).map((tip) => tip.sha)).toEqual([TARGET, P1, P2, P3, P4])
    expect(tipsOf(snapshot, B).map((tip) => tip.sha)).toEqual([TARGET, P1, P2, P3, P4])
  })

  it('gives the first row, when its push time is unknown, every base force push before it and the nearest after it', () => {
    const snapshot: PullRequestSnapshot = {
      ...withEvents(snapshotOf(story), [baseForcePush(P1, P2, 1500), baseForcePush(P3, P4, 2500)]),
      activity: { status: 'unavailable', failure: null },
    }
    const history = buildHistory(snapshot)

    expect(history.rows[0]).toMatchObject({ sha: A, kind: 'inferred' })
    expect(candidateTips(snapshot, history, A).map((tip) => tip.sha)).toEqual([TARGET, P1, P2, P3, P4])
  })

  it('holds the tip a stale head was built on, with the log or without it; the tip before the target’s first rewrite missing falsifies it', () => {
    // C is pushed on top of B. The target is then rewritten twice, from P1
    // to P2 to P3, before the head is rebased as D.
    const stale = tell({
      before: [created(A, 900)],
      createdAt: 1000,
      during: [forced(B, 2000), pushed(C, 3000), forced(D, 6000)],
    })
    const withLog = withEvents(snapshotOf(stale), [
      baseForcePush(P1, P2, 4000),
      baseForcePush(P2, P3, 5000),
      baseForcePush(P3, P4, 7000),
    ])
    const withoutLog: PullRequestSnapshot = { ...withLog, activity: { status: 'unavailable', failure: null } }

    expect(buildHistory(withoutLog).rows[2]).toMatchObject({ sha: C, at: null })
    expect(tipsOf(withLog, C).map((tip) => tip.sha)).toEqual([TARGET, P1, P2])
    expect(tipsOf(withoutLog, C).map((tip) => tip.sha)).toEqual([TARGET, P1, P2, P3, P4])
  })

  it('gives a last row of unknown push time every base force push since the row before it', () => {
    const snapshot: PullRequestSnapshot = {
      ...withEvents(snapshotOf(story), [baseForcePush(P1, P2, 2500), baseForcePush(P2, P3, 3500), baseForcePush(P3, P4, 4500)]),
      activity: { status: 'unavailable', failure: null },
      headRefOid: D,
    }
    const history = buildHistory(snapshot)

    expect(history.rows.at(-1)).toMatchObject({ sha: D, at: null })
    expect(candidateTips(snapshot, history, D).map((tip) => tip.sha)).toEqual([TARGET, P1, P2, P3, P4])
    expect(candidateTips(snapshot, history, C).map((tip) => tip.sha)).toEqual([TARGET, P1, P2, P3])
  })

  it('adds the tip of an earlier target after a retarget without a push, and leaves a deleted branch out', () => {
    const snapshot: PullRequestSnapshot = {
      ...withEvents(snapshotOf(story), [baseChanged('parent', 'main', 2500)]),
      earlierTargets: [
        { name: 'parent', tip: OLD, leftAt: 2500 },
        { name: 'gone', tip: null, leftAt: 2500 },
      ],
    }

    expect(buildHistory(snapshot).rows).toEqual(buildHistory(snapshotOf(story)).rows)
    for (const head of [B, sha(0xdead)]) {
      expect(tipsOf(snapshot, head)).toEqual([
        { sha: TARGET, source: 'pr-base' },
        { sha: OLD, source: 'earlier-target' },
      ])
    }
  })

  it('offers an earlier target only to heads pushed before the pull request left it; falsified by a later head that gets a branch it was never built on', () => {
    const snapshot: PullRequestSnapshot = {
      ...withEvents(snapshotOf(story), [baseChanged('parent', 'main', 2500)]),
      earlierTargets: [{ name: 'parent', tip: OLD, leftAt: 2500 }],
    }

    expect(tipsOf(snapshot, A).map((tip) => tip.sha)).toEqual([TARGET, OLD])
    expect(tipsOf(snapshot, B).map((tip) => tip.sha)).toEqual([TARGET, OLD])
    expect(tipsOf(snapshot, C).map((tip) => tip.sha)).toEqual([TARGET])
  })

  it('offers it to a head pushed at an unknown time unless the pull request left the branch before the row that precedes it', () => {
    const base: PullRequestSnapshot = { ...snapshotOf(story), activity: { status: 'unavailable', failure: null }, headRefOid: D }
    const tips = (at: number) => tipsOf({ ...withEvents(base, [baseChanged('parent', 'main', at)]), earlierTargets: [{ name: 'parent', tip: OLD, leftAt: at }] }, D)

    expect(buildHistory(base).rows.at(-1)).toMatchObject({ sha: D, at: null })
    expect(tips(3500).map((tip) => tip.sha)).toEqual([TARGET, OLD])
    expect(tips(2500).map((tip) => tip.sha)).toEqual([TARGET])
  })

  it('keeps an earlier target with no record of being left for every head', () => {
    const snapshot: PullRequestSnapshot = { ...snapshotOf(story), earlierTargets: [{ name: 'parent', tip: OLD, leftAt: 2500 }] }

    expect(tipsOf(snapshot, C).map((tip) => tip.sha)).toEqual([TARGET, OLD])
  })

  it('lists a commit once, under its first source, and leaves out collected commits', () => {
    const snapshot: PullRequestSnapshot = {
      ...withEvents(snapshotOf(story), [baseForcePush(null, TARGET, 1500), baseForcePush(P3, null, 2500)]),
      earlierTargets: [{ name: 'parent', tip: P3, leftAt: 2500 }],
    }

    expect(tipsOf(snapshot, B)).toEqual([
      { sha: TARGET, source: 'pr-base' },
      { sha: P3, source: 'base-push' },
    ])
  })

  it('treats a merged pull request like any other: baseRefOid is one candidate among the rest', () => {
    const mergedStory = tell({
      before: [created(A, 900)],
      createdAt: 1000,
      during: [forced(B, 2000)],
      end: { state: 'MERGED', at: 3000 },
      after: [pushed(C, 4000)],
    })
    const snapshot = withEvents(snapshotOf(mergedStory), [baseForcePush(P1, P2, 1500)])

    expect(buildHistory(snapshot).rows.map((row) => row.sha)).toEqual([A, B])
    expect(tipsOf(snapshot, B).map((tip) => tip.sha)).toEqual([TARGET, P1, P2])
  })

  it('for any history is baseRefOid, then the base force pushes nearest to any moment each row of the head can have been pushed at, then the earlier targets', () => {
    for (let seed = 0; seed < 400; seed++) {
      const rand = random(seed)
      const pullRequest = randomStory(rand)
      const pushes = Array.from({ length: below(rand, 6) }, (_, i) =>
        baseForcePush(
          below(rand, 5) === 0 ? null : sha(0x100 + below(rand, 6)),
          below(rand, 5) === 0 ? null : sha(0x100 + below(rand, 6)),
          950_000 + 1000 * below(rand, 900) + i,
        ),
      )
      const retargets = Array.from({ length: below(rand, 3) }, (_, i) => baseChanged(`t${i}`, `t${i + 1}`, 950_000 + below(rand, 900_000)))
      const snapshot: PullRequestSnapshot = {
        ...withEvents(snapshotOf(pullRequest), [...pushes, ...retargets]),
        earlierTargets: retargets.map((retarget, i) => ({ name: `t${i}`, tip: below(rand, 3) === 0 ? null : sha(0x100 + below(rand, 8)), leftAt: retarget.at })),
        ...(below(rand, 2) === 0 ? { activity: { status: 'unavailable', failure: null } } : {}),
      }
      const history = buildHistory(snapshot)
      const { rows } = history
      const inOrder = inTimelineOrder(pushes)

      for (const head of new Set(rows.map((row) => row.sha))) {
        if (head === null) continue
        const expected: (CommitSha | null)[] = [TARGET]
        for (const row of rows) {
          if (row.sha !== head) continue
          // A row with a time was pushed then. One without was pushed after
          // the row before it and before the row after it.
          const earliest = row.at ?? rows[row.index - 1]?.at ?? -Infinity
          const latest = row.at ?? rows[row.index + 1]?.at ?? Infinity
          const near = [
            inOrder.findLast((push) => push.at < earliest),
            ...inOrder.filter((push) => push.at >= earliest && push.at < latest),
            inOrder.find((push) => push.at >= latest),
          ]
          for (const event of near) {
            if (event?.kind === 'base-force-pushed') expected.push(event.before, event.after)
          }
        }
        // An earlier target is left out for a head whose every row was
        // pushed after the pull request last left that branch.
        const lastLeft = (name: string) => Math.max(...retargets.flatMap((event) => (event.kind === 'base-changed' && event.from === name ? [event.at] : [])))
        const pushedBy = (at: number) => rows.some((row) => row.sha === head && (row.at ?? rows[row.index - 1]?.at ?? -Infinity) <= at)
        expected.push(...snapshot.earlierTargets.filter((target) => pushedBy(lastLeft(target.name))).map((target) => target.tip))
        const tips = candidateTips(snapshot, history, head)

        expect(tips.map((tip) => tip.sha), `seed ${seed}`).toEqual([...new Set(expected.filter((commit) => commit !== null))])
        expect(tips[0], `seed ${seed}`).toEqual({ sha: TARGET, source: 'pr-base' })
      }
    }
  })
})

describe('the base of a head', () => {
  const prBase: CandidateTip = { sha: TARGET, source: 'pr-base' }
  const push1: CandidateTip = { sha: P1, source: 'base-push' }
  const push2: CandidateTip = { sha: P2, source: 'base-push' }
  const earlier: CandidateTip = { sha: OLD, source: 'earlier-target' }

  it('is the merge base with the tip that leaves the fewest own commits, even against baseRefOid', () => {
    expect(chooseBase(B, [prBase, push1, push2], [found(M1, 31, 0), found(M2, 9, 4), found(M3, 12, 0)])).toEqual({
      kind: 'based',
      version: { base: M2, head: B },
      tip: push1,
      ownCommits: 9,
      behind: 4,
    })
  })

  it('breaks a tie in own commits by the fewest commits behind', () => {
    expect(chooseBase(B, [prBase, push1], [found(M1, 9, 6), found(M2, 9, 2)])).toMatchObject({ tip: push1, behind: 2 })
  })

  it('breaks a full tie in favour of baseRefOid, wherever it stands in the list', () => {
    expect(chooseBase(B, [push1, earlier, prBase], [found(M1, 9, 2), found(M2, 9, 2), found(M3, 9, 2)])).toMatchObject({
      tip: prBase,
      version: { base: M3, head: B },
    })
  })

  it('breaks a full tie without baseRefOid in favour of the earlier candidate', () => {
    expect(chooseBase(B, [push1, earlier, push2], [found(M1, 9, 2), found(M2, 9, 2), found(M3, 9, 2)])).toMatchObject({
      tip: push1,
    })
  })

  it('has one candidate to choose from when there are no base events, and takes it', () => {
    const snapshot = snapshotOf(story)

    expect(chooseBase(C, tipsOf(snapshot, C), [found(M1, 3, 8)])).toEqual({
      kind: 'based',
      version: { base: M1, head: C },
      tip: prBase,
      ownCommits: 3,
      behind: 8,
    })
  })

  it('chooses nothing while any candidate has no answer, even when the others would settle it', () => {
    expect(chooseBase(B, [prBase, push1, push2], [found(M1, 0, 0), found(M2, 9, 4), null])).toEqual({ kind: 'pending' })
    expect(chooseBase(B, [prBase, push1], [null, NOT_FOUND])).toEqual({ kind: 'pending' })
    expect(chooseBase(B, [prBase, push1], [found(M1, 0, 0)])).toEqual({ kind: 'pending' })
  })

  it('skips candidates GitHub cannot compare and is unavailable when none can be', () => {
    expect(chooseBase(B, [prBase, push1], [NOT_FOUND, found(M2, 9, 4)])).toMatchObject({ kind: 'based', tip: push1 })
    expect(chooseBase(B, [prBase, push1], [NOT_FOUND, NOT_FOUND])).toEqual({ kind: 'unavailable' })
  })

  it('gives a head that its target tip contains the empty version', () => {
    expect(chooseBase(B, [prBase], [found(B, 0, 5)])).toMatchObject({ version: { base: B, head: B }, ownCommits: 0 })
  })

  it('for any answers leaves no found candidate with fewer own commits, and takes the base from that candidate’s answer', () => {
    const sources = ['pr-base', 'base-push', 'earlier-target'] as const
    for (let seed = 0; seed < 500; seed++) {
      const rand = random(seed)
      const candidates: CandidateTip[] = Array.from({ length: 1 + below(rand, 6) }, (_, i) => ({
        sha: sha(0x200 + i),
        source: sources[below(rand, 3)],
      }))
      const answers = candidates.map((_, i) =>
        below(rand, 5) === 0 ? NOT_FOUND : found(sha(0x300 + i), below(rand, 3), below(rand, 3)),
      )
      const choice = chooseBase(B, candidates, answers)
      const comparable = answers.flatMap((answer, i) => (answer.kind === 'found' ? [{ answer, tip: candidates[i], i }] : []))

      if (comparable.length === 0) {
        expect(choice, `seed ${seed}`).toEqual({ kind: 'unavailable' })
        continue
      }
      if (choice.kind !== 'based') throw new Error(`seed ${seed}: ${choice.kind}`)
      const chosen = candidates.findIndex((tip) => tip.sha === choice.tip.sha)
      expect(answers[chosen], `seed ${seed}`).toEqual(found(choice.version.base, choice.ownCommits, choice.behind))
      expect(choice.version.head, `seed ${seed}`).toBe(B)
      for (const other of comparable) {
        const order = [
          other.answer.aheadBy - choice.ownCommits,
          other.answer.behindBy - choice.behind,
          Number(choice.tip.source === 'pr-base') - Number(other.tip.source === 'pr-base'),
          other.i - chosen,
        ]
        expect(order.find((difference) => difference !== 0) ?? 0, `seed ${seed}: candidate ${other.i} against ${chosen}`).toBeGreaterThanOrEqual(0)
      }
    }
  })
})
