import { describe, expect, it } from 'vitest'
import type { CommitSha } from '../core/types.ts'
import type { ActivityEntry, PullRequestSnapshot, TimelineEvent } from '../github/types.ts'
import { resolvePair } from './pairs.ts'
import { buildHistory } from './rows.ts'
import {
  below,
  created,
  deleted,
  forced,
  headsOf,
  inTimelineOrder,
  logOf,
  pushed,
  random,
  randomStory,
  sha,
  show,
  snapshotOf,
  tell,
} from './scenario.ts'
import type { Story } from './scenario.ts'

const [A, B, C, D, E, F] = [1, 2, 3, 4, 5, 6].map(sha)
const T1 = sha(0x71)
const T2 = sha(0x72)

const UNAVAILABLE = { status: 'unavailable', failure: { kind: 'forbidden' } } as const

function forcePush(before: CommitSha | null, after: CommitSha | null, at: number, actor: string | null = 'ann'): TimelineEvent {
  return { kind: 'head-force-pushed', at, actor, before, after }
}

function baseForcePush(before: CommitSha | null, after: CommitSha | null, at: number): TimelineEvent {
  return { kind: 'base-force-pushed', at, actor: 'cy', before, after }
}

function baseChanged(from: string, to: string, at: number): TimelineEvent {
  return { kind: 'base-changed', at, actor: 'cy', from, to, automatic: false }
}

/// The branch is created at A, the pull request opens, then B is force-pushed,
/// C is pushed, and D is force-pushed.
const mixed = tell({
  before: [created(A, 880)],
  createdAt: 1000,
  during: [forced(B, 2000, 'bo'), pushed(C, 3000), forced(D, 4000, 'bo')],
})

describe('rows from the two sources', () => {
  it('leaves a push after closing out of a closed pull request and keeps it for an open one', () => {
    const closed = tell({
      before: [created(A, 900)],
      createdAt: 1000,
      during: [pushed(B, 2000)],
      end: { state: 'CLOSED', at: 2500 },
      after: [pushed(C, 3000)],
    })
    // Reopened: the same log, and a closing time that no longer ends anything.
    const reopened: PullRequestSnapshot = { ...snapshotOf(closed), state: 'OPEN', headRefOid: C }

    expect(show(buildHistory(snapshotOf(closed)))).toEqual(['A created 900 ann', 'B push 2000 ann'])
    expect(show(buildHistory(reopened))).toEqual(['A created 900 ann', 'B push 2000 ann', 'C push 3000 ann'])
  })

  it('keeps two log entries of one timestamp in the order they happened; an inferred row between them falsifies it', () => {
    const story = tell({ before: [created(A, 900)], createdAt: 1000, during: [pushed(B, 2000), pushed(C, 2000)] })

    expect(show(buildHistory(snapshotOf(story)))).toEqual(['A created 900 ann', 'B push 2000 ann', 'C push 2000 ann'])
  })

  it('puts a push the log has before a force push of the same instant that only the timeline has', () => {
    const story = tell({ before: [created(A, 900)], createdAt: 1000, during: [pushed(B, 2000)] })
    const snapshot: PullRequestSnapshot = { ...snapshotOf(story), events: [forcePush(B, C, 2000, 'bo')], headRefOid: C }

    expect(show(buildHistory(snapshot))).toEqual(['A created 900 ann', 'B push 2000 ann', 'C force-push 2000 bo'])
  })
})

describe('commits GitHub has collected', () => {
  it('shows a null afterCommit as a row with a null SHA, never an empty one', () => {
    const snapshot: PullRequestSnapshot = {
      ...snapshotOf(tell({ before: [created(C, 900)], createdAt: 1000 })),
      activity: UNAVAILABLE,
      events: [forcePush(A, null, 2000), forcePush(null, C, 3000, 'bo')],
    }
    const history = buildHistory(snapshot)

    expect(show(history)).toEqual(['A inferred - -', 'null force-push 2000 ann', 'C force-push 3000 bo'])
    expect(history.rows[1].sha).toBeNull()
  })
})

describe('the last row', () => {
  it('is headRefOid, inferred with no time, whatever the sources lack: nothing recorded, a complete empty log, sources that stop short of it, a collected newest push', () => {
    const opened = snapshotOf(tell({ before: [created(A, 900)], createdAt: 1000 }))
    const cases: [PullRequestSnapshot, string[]][] = [
      [{ ...opened, activity: UNAVAILABLE, events: [] }, ['A inferred - -']],
      [{ ...opened, activity: { status: 'complete', entries: [] } }, ['A inferred - -']],
      [{ ...snapshotOf(mixed), headRefOid: E }, ['A created 880 ann', 'B force-push 2000 bo', 'C push 3000 ann', 'D force-push 4000 bo', 'E inferred - -']],
      [
        { ...snapshotOf(tell({ before: [created(B, 900)], createdAt: 1000 })), activity: UNAVAILABLE, events: [forcePush(A, null, 2000)] },
        ['A inferred - -', 'null force-push 2000 ann', 'B inferred - -'],
      ],
    ]
    for (const [index, [snapshot, shown]] of cases.entries()) {
      const history = buildHistory(snapshot)
      expect(show(history), `case ${index}`).toEqual(shown)
      expect(history.rows.at(-1), `case ${index}`).toEqual({ index: shown.length - 1, sha: snapshot.headRefOid, at: null, actor: null, kind: 'inferred' })
    }
  })
})

describe('when the activity log is not whole', () => {
  /// The branch is created at A; the pull request opens; then B is pushed, C
  /// force-pushed, D pushed, E force-pushed and F pushed.
  const story = tell({
    before: [created(A, 900)],
    createdAt: 1000,
    during: [pushed(B, 2000), forced(C, 3000, 'bo'), pushed(D, 4000), forced(E, 5000, 'bo'), pushed(F, 6000)],
  })

  it('adds the force pushes older than a cut log from the timeline, each once', () => {
    const history = buildHistory({
      ...snapshotOf(story, () => 1),
      activity: { status: 'partial', entries: logOf(story).slice(0, 2), failure: null },
    })

    expect(show(history)).toEqual([
      'B inferred - -',
      'C force-push 3001 bo',
      'D inferred - -',
      'E force-push 5000 bo',
      'F push 6000 ann',
    ])
  })

  it('does not let an old event without commits take the log entry of a later push', () => {
    const snapshot = snapshotOf(story, () => 1)
    const history = buildHistory({
      ...snapshot,
      events: [forcePush(null, null, 3001, 'bo'), snapshot.events[1]],
      activity: { status: 'partial', entries: logOf(story).slice(0, 2), failure: null },
    })

    expect(show(history)).toEqual([
      'null force-push 3001 bo',
      'D inferred - -',
      'E force-push 5000 bo',
      'F push 6000 ann',
    ])
  })

  it('says older pushes are not loaded, and starts with the oldest loaded push’s before, time unknown, when the log is cut short or is read to its end but starts after the pull request’s creation (GitHub keeps no entry that old); falsified by a head list presented as whole', () => {
    const newest = logOf(story).slice(0, 2)
    expect(newest.map((entry) => entry.after)).toEqual([F, E])
    const logs: PullRequestSnapshot['activity'][] = [
      { status: 'partial', entries: newest, failure: { kind: 'network' } },
      { status: 'complete', entries: newest },
    ]
    for (const activity of logs) {
      const history = buildHistory({ ...snapshotOf(story), events: [], activity })
      expect(show(history), activity.status).toEqual(['D inferred - -', 'E force-push 5000 bo', 'F push 6000 ann'])
      expect(history.notes, activity.status).toEqual(['older-pushes-not-loaded'])
    }
  })

  it('says pushes may be folded when a log read to its end is empty: the rows come from force pushes alone', () => {
    const history = buildHistory({ ...snapshotOf(story), activity: { status: 'complete', entries: [] } })

    expect(show(history)).toEqual(['B inferred - -', 'C force-push 3000 bo', 'D inferred - -', 'E force-push 5000 bo', 'F inferred - -'])
    expect(history.notes).toEqual(['pushes-may-be-folded'])
  })
})

describe('while the pull request is closed its branch’s moves are not its heads', () => {
  const closed = (at: number): TimelineEvent => ({ kind: 'closed', at, actor: 'ann' })
  const reopened = (at: number): TimelineEvent => ({ kind: 'reopened', at, actor: 'ann' })
  const reopenedStory = (during: Story['during']) => {
    const snapshot = snapshotOf(tell({ before: [created(A, 900)], createdAt: 1000, during }))
    // A force push made while closed gets no timeline event.
    const events = snapshot.events.filter((event) => event.at < 2000 || event.at > 5000)
    return { ...snapshot, events: [...events, closed(2000), reopened(5000)] }
  }

  it('a branch moved away and back while closed adds no row; falsified by a default old head the pull request never had', () => {
    const history = buildHistory(reopenedStory([forced(B, 3000), forced(A, 4000)]))

    expect(show(history)).toEqual(['A created 900 ann'])
    expect(resolvePair(history, { new: null, old: null })).toEqual({ new: { sha: A, row: 0 }, old: 'none' })
  })

  it('the head it is reopened with is one row, a force push unless every move was a plain push', () => {
    const rewritten = buildHistory(reopenedStory([deleted(2500), created(B, 3000), forced(C, 3500), pushed(D, 4000, 'bo'), pushed(E, 6000)]))
    expect(show(rewritten)).toEqual(['A created 900 ann', 'D force-push 4000 bo', 'E push 6000 ann'])

    const extended = buildHistory(reopenedStory([pushed(B, 3000), pushed(C, 4000, 'bo')]))
    expect(show(extended)).toEqual(['A created 900 ann', 'C push 4000 bo'])
  })

  it('the force push GitHub records at the reopening is that row, not another', () => {
    const snapshot = reopenedStory([forced(B, 3000), forced(C, 4000)])
    const history = buildHistory({ ...snapshot, events: [...snapshot.events, forcePush(A, C, 5001)] })

    expect(show(history)).toEqual(['A created 900 ann', 'C force-push 4000 ann'])
  })

  it('moves at the instant of closing and of reopening are heads: the closed span has open ends', () => {
    const history = buildHistory(reopenedStory([pushed(B, 2000), pushed(C, 3000), pushed(D, 5000)]))

    expect(show(history)).toEqual(['A created 900 ann', 'B push 2000 ann', 'C push 3000 ann', 'D push 5000 ann'])
  })

  it('a pull request closed for good keeps the rule it had: nothing after the close is a row', () => {
    const story = tell({ before: [created(A, 900)], createdAt: 1000, during: [pushed(B, 2000)], end: { state: 'CLOSED', at: 3000 }, after: [forced(C, 4000)] })
    const snapshot = snapshotOf(story)

    expect(show(buildHistory({ ...snapshot, events: [closed(1500), reopened(1800), closed(3000)] }))).toEqual(['A created 900 ann', 'B push 2000 ann'])
    expect(show(buildHistory(snapshot))).toEqual(['A created 900 ann', 'B push 2000 ann'])
  })
})

describe('base-branch events', () => {
  it('stand after a row of the same instant', () => {
    const snapshot = snapshotOf(mixed)
    const history = buildHistory({ ...snapshot, events: inTimelineOrder([...snapshot.events, baseForcePush(T1, T2, 2000)]) })

    expect(show(history).slice(1, 3)).toEqual(['B force-push 2000 bo', '-- base-force-pushed 2000'])
  })

  it('stand before a row of unknown time when the row that follows it is later, and before a last row of unknown time', () => {
    const history = buildHistory({
      ...snapshotOf(tell({ before: [created(D, 900)], createdAt: 1000 })),
      activity: UNAVAILABLE,
      events: [baseForcePush(T1, T2, 1500), forcePush(B, C, 2000), baseChanged('parent', 'main', 2500)],
    })

    expect(show(history)).toEqual([
      '-- base-force-pushed 1500',
      'B inferred - -',
      'C force-push 2000 ann',
      '-- base-changed 2500',
      'D inferred - -',
    ])
  })
})

describe('every head is a row, however it was pushed', () => {
  it('shows every one of 52 force pushes; a 51st head that cannot be selected falsifies it', () => {
    const story = tell({
      before: [created(sha(1000), 900)],
      createdAt: 1000,
      during: Array.from({ length: 52 }, (_, i) => forced(sha(1001 + i), 2000 + i)),
    })
    const withLog = buildHistory(snapshotOf(story))
    const withoutLog = buildHistory({ ...snapshotOf(story), activity: UNAVAILABLE })
    const heads = Array.from({ length: 53 }, (_, i) => sha(1000 + i))

    expect(withLog.rows.map((row) => row.sha)).toEqual(heads)
    expect(withoutLog.rows.map((row) => row.sha)).toEqual(heads)
  })
})

describe('what the old tests required, and what holds instead', () => {
  /// The branch is at A when the pull request opens; B is pushed, then C is force-pushed.
  const story = tell({ before: [created(A, 900)], createdAt: 1000, during: [pushed(B, 2000), forced(C, 3000, 'bo')] })

  it('a head known only as a force push’s beforeCommit is not dated by that force push: it has no time', () => {
    const { rows } = buildHistory({ ...snapshotOf(story), activity: UNAVAILABLE })

    expect(rows[0]).toEqual({ index: 0, sha: B, at: null, actor: null, kind: 'inferred' })
    expect(buildHistory(snapshotOf(story)).rows[1]).toMatchObject({ sha: B, at: 2000, kind: 'push' })
  })
})

function isSubsequence(part: readonly unknown[], whole: readonly unknown[]): boolean {
  let found = 0
  for (const item of whole) if (found < part.length && part[found] === item) found++
  return found === part.length
}

/// The snapshot of a random story, with what real data adds: the timeline
/// stamps a push up to two seconds from the log, and about one event commit
/// in four has been collected.
function randomSnapshot(rand: () => number, story: Story): PullRequestSnapshot {
  const snapshot = snapshotOf(story, () => below(rand, 4001) - 2000)
  const collected = (commit: CommitSha | null) => (below(rand, 4) === 0 ? null : commit)
  const events = snapshot.events.map((event) =>
    event.kind === 'head-force-pushed' ? { ...event, before: collected(event.before), after: collected(event.after) } : event,
  )
  return { ...snapshot, events }
}

function shuffled<T>(rand: () => number, list: readonly T[]): T[] {
  const copy = [...list]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = below(rand, i + 1)
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

const SEEDS = Array.from({ length: 500 }, (_, seed) => seed)

describe('any pull request (seeded stories)', () => {
  it('with a complete log has exactly the heads from its opening to its end, each once, with the push’s time, actor and kind, whatever the timeline lost, and no note', () => {
    for (const seed of SEEDS) {
      const rand = random(seed)
      const story = randomStory(rand)

      const history = buildHistory(randomSnapshot(rand, story))
      expect(history.rows, `seed ${seed}`).toEqual(headsOf(story))
      expect(history.notes, `seed ${seed}: notes`).toEqual([])
    }
  })

  it('loses no recorded head and invents none, whatever part of the log is missing', () => {
    for (const seed of SEEDS) {
      const rand = random(seed)
      const story = randomStory(rand)
      const snapshot = randomSnapshot(rand, story)
      const log = logOf(story)
      const loaded = log.slice(0, below(rand, log.length + 1))
      const activity = ([
        { status: 'partial', entries: loaded, failure: null },
        { status: 'unavailable', failure: null },
      ] as const)[below(rand, 2)]
      const history = buildHistory({ ...snapshot, activity })
      const shas = history.rows.map((row) => row.sha)
      const end = story.end?.at ?? Infinity
      const moves: readonly ActivityEntry[] = activity.status === 'partial' ? activity.entries.filter((entry) => entry.kind !== 'deleted') : []
      const recorded = [
        ...moves.filter((entry) => entry.at > story.createdAt && entry.at <= end).map((entry) => entry.after),
        ...(moves.some((entry) => entry.at <= story.createdAt) ? [headsOf(story)[0].sha] : []),
        ...snapshot.events.flatMap((event) => (event.kind === 'head-force-pushed' ? [event.before, event.after] : [])),
      ].filter((commit) => commit !== null)

      for (const commit of recorded) expect(shas, `seed ${seed}: a recorded head`).toContain(commit)
      expect(
        isSubsequence(
          shas.filter((commit) => commit !== null),
          headsOf(story).map((row) => row.sha),
        ),
        `seed ${seed}: rows in the order the heads happened`,
      ).toBe(true)
      expect(shas.at(-1), `seed ${seed}: last row`).toBe(snapshot.headRefOid)
      expect(history.rows.map((row) => row.index), `seed ${seed}: index`).toEqual(history.rows.map((_, i) => i))
      expect(shas.every((commit) => commit === null || /^[0-9a-f]{40}$/.test(commit)), `seed ${seed}: a SHA or null`).toBe(true)
      expect(history.notes, `seed ${seed}: notes`).toEqual([
        activity.status === 'partial' ? 'older-pushes-not-loaded' : 'pushes-may-be-folded',
      ])
    }
  })

  it('does not depend on the order the log’s entries arrive in', () => {
    for (const seed of SEEDS) {
      const rand = random(seed)
      const story = randomStory(rand)
      const snapshot = randomSnapshot(rand, story)
      const mixedUp: PullRequestSnapshot = {
        ...snapshot,
        activity: { status: 'complete', entries: shuffled(rand, logOf(story)) },
      }

      expect(buildHistory(mixedUp), `seed ${seed}`).toEqual(buildHistory(snapshot))
    }
  })

  it('never turns a base event into a row, and puts each one between the rows before it and the rows after it', () => {
    for (const seed of SEEDS) {
      const rand = random(seed)
      const story = randomStory(rand)
      const snapshot = snapshotOf(story)
      const span = 1_000_000 + below(rand, 800_000)
      const baseEvents = Array.from({ length: below(rand, 6) }, (_, i) =>
        below(rand, 2) === 0
          ? baseForcePush(sha(100 + i), sha(200 + i), 950_000 + below(rand, span))
          : baseChanged(`target-${i}`, `target-${i + 1}`, 950_000 + below(rand, span)),
      )
      const history = buildHistory({ ...snapshot, events: inTimelineOrder([...snapshot.events, ...baseEvents]) })
      const separators = history.items.flatMap((item) => (item.kind === 'separator' ? [item.separator] : []))

      expect(history.rows, `seed ${seed}: rows`).toEqual(buildHistory(snapshot).rows)
      expect(history.items.flatMap((item) => (item.kind === 'row' ? [item.row] : [])), `seed ${seed}: items hold the rows`).toEqual(history.rows)
      expect(separators, `seed ${seed}: separators`).toEqual(inTimelineOrder(baseEvents))
      history.items.forEach((item, at) => {
        if (item.kind !== 'separator') return
        const earlier = history.items.slice(0, at).flatMap((other) => (other.kind === 'row' ? [other.row.at] : []))
        const later = history.items.slice(at + 1).flatMap((other) => (other.kind === 'row' ? [other.row.at] : []))
        for (const time of earlier) expect(time, `seed ${seed}: a row before a separator`).toBeLessThanOrEqual(item.separator.at)
        for (const time of later) expect(time, `seed ${seed}: a row after a separator`).toBeGreaterThan(item.separator.at)
      })
    }
  })
})
