import { expect, it } from 'vitest'
import type { TimelineEvent } from '../github/types.ts'
import * as history from './index.ts'
import { created, forced, inTimelineOrder, pushed, sha, snapshotOf, tell } from './scenario.ts'
import type { HistoryModule } from './types.ts'

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    Object.values(value).forEach(deepFreeze)
  }
  return value
}

it('exports the history module under the contract’s names and nothing else', () => {
  const module: HistoryModule = history

  expect(Object.keys(module).sort()).toEqual(['buildHistory', 'candidateTips', 'chooseBase', 'resolvePair'])
})

it('is pure: frozen inputs give the same answers, twice; a write to an input falsifies it', () => {
  const [A, B, C] = [1, 2, 3].map(sha)
  const story = tell({ before: [created(A, 900)], createdAt: 1000, during: [forced(B, 2000), pushed(C, 3000)] })
  const baseEvents: TimelineEvent[] = [
    { kind: 'base-force-pushed', at: 2500, actor: null, before: sha(0x71), after: sha(0x72) },
    { kind: 'base-changed', at: 1500, actor: null, from: 'parent', to: 'main', automatic: true },
  ]
  const make = () => {
    const snapshot = snapshotOf(story)
    return { ...snapshot, events: inTimelineOrder([...snapshot.events, ...baseEvents]) }
  }
  const run = (snapshot: ReturnType<typeof make>) => {
    const pushes = deepFreeze(history.buildHistory(snapshot))
    const tips = deepFreeze(history.candidateTips(snapshot, pushes, C))
    const answers = deepFreeze(tips.map((_, i) => ({ kind: 'found' as const, mergeBase: sha(0x80 + i), aheadBy: 3 - i, behindBy: i })))
    return { pushes, tips, base: history.chooseBase(C, tips, answers), pair: history.resolvePair(pushes, { new: null, old: null }) }
  }
  const frozen = deepFreeze(make())

  expect(run(frozen)).toEqual(run(make()))
  expect(run(frozen)).toEqual(run(frozen))
  expect(frozen).toEqual(make())
})
