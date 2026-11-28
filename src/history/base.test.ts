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
  random,
  randomStory,
  sha,
  snapshotOf,
  TARGET,
  tell,
} from './scenario.ts'
import type { CandidateTip } from './types.ts'

const [A, B, C] = [1, 2, 3].map(sha)
/// Tips the target branch had: P1 to P3 around force pushes, OLD for an earlier target.
const [P1, P2, P3, OLD] = [0x71, 0x72, 0x73, 0x7f].map(sha)
const [M1, M2] = [0x81, 0x82].map(sha)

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
  it('holds the tip a base force push left whether GitHub stamped it before or after the head push it belongs to', () => {
    for (const skew of [-2, -1, 0, 1, 2]) {
      const snapshot = withEvents(snapshotOf(story), [baseForcePush(P1, P2, 2000 + skew)])
      const tips = tipsOf(snapshot, B).map((tip) => tip.sha)

      expect(tips, `skew ${skew}: the tip the head was rebased onto`).toContain(P2)
      expect(tips, `skew ${skew}: the tip it replaced`).toContain(P1)
    }
  })

  it('outside what the property draws: a head that is not a row gets baseRefOid and the earlier targets with a tip, a target with no record of being left stays for every head, and a commit is listed once under its first source', () => {
    const notARow = sha(0xdead)
    expect(tipsOf(snapshotOf(story), notARow)).toEqual([{ sha: TARGET, source: 'pr-base' }])
    const retargeted: PullRequestSnapshot = {
      ...withEvents(snapshotOf(story), [baseChanged('parent', 'main', 2500)]),
      earlierTargets: [
        { name: 'parent', tip: OLD, leftAt: 2500 },
        { name: 'gone', tip: null, leftAt: 2500 },
      ],
    }
    expect(tipsOf(retargeted, notARow)).toEqual([
      { sha: TARGET, source: 'pr-base' },
      { sha: OLD, source: 'earlier-target' },
    ])

    const unrecorded: PullRequestSnapshot = { ...snapshotOf(story), earlierTargets: [{ name: 'parent', tip: OLD, leftAt: 2500 }] }
    expect(tipsOf(unrecorded, C).map((tip) => tip.sha)).toEqual([TARGET, OLD])

    // A base push that names baseRefOid leaves it 'pr-base', which chooseBase favours in a tie.
    const repeated: PullRequestSnapshot = {
      ...withEvents(snapshotOf(story), [baseForcePush(null, TARGET, 1500), baseForcePush(P3, null, 2500)]),
      earlierTargets: [{ name: 'parent', tip: P3, leftAt: 2500 }],
    }
    expect(tipsOf(repeated, B)).toEqual([
      { sha: TARGET, source: 'pr-base' },
      { sha: P3, source: 'base-push' },
    ])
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

  it('chooses nothing while any candidate has no answer, even when the others would settle it', () => {
    expect(chooseBase(B, [prBase, push1, push2], [found(M1, 0, 0), found(M2, 9, 4), null])).toEqual({ kind: 'pending' })
    expect(chooseBase(B, [prBase, push1], [null, NOT_FOUND])).toEqual({ kind: 'pending' })
    expect(chooseBase(B, [prBase, push1], [found(M1, 0, 0)])).toEqual({ kind: 'pending' })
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
