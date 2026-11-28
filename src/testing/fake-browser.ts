/// Stand-ins for the address bar, localStorage and the clock, for the
/// session's tests. Node-free, like the rest of `src/testing`.

import type { EpochMs } from '../github/types.ts'
import type { Navigation, RecentPullRequest, Settings, Timers } from '../app/types.ts'

/// One call the session made on the address bar.
export interface NavigationWrite {
  readonly how: 'push' | 'replace'
  readonly search: string
}

/// A tab's session history. The entry before the first is the page the
/// reviewer came from: going back to it leaves the app.
export interface FakeNavigation extends Navigation {
  /// Every `push` and `replace`, in order.
  readonly writes: readonly NavigationWrite[]
  /// The search strings of the tab's entries, oldest first.
  readonly entries: readonly string[]
  /// Index of the current entry.
  readonly index: number
  /// The Back button. False, and nothing changes, when it would leave the app.
  back(): boolean
  /// The Forward button. False when there is no later entry.
  forward(): boolean
  /// A popstate that stays on the entry, as a change of the fragment gives.
  pop(): void
}

/// A tab opened at `search`.
export function createFakeNavigation(search = ''): FakeNavigation {
  const entries = [search]
  const writes: NavigationWrite[] = []
  const listeners = new Set<() => void>()
  let index = 0

  const go = (to: number) => {
    if (to < 0 || to >= entries.length) return false
    index = to
    for (const listener of [...listeners]) listener()
    return true
  }

  return {
    writes,
    entries,
    get index() {
      return index
    },
    search: () => entries[index],
    push: (next) => {
      writes.push({ how: 'push', search: next })
      entries.splice(index + 1, entries.length, next)
      index += 1
    },
    replace: (next) => {
      writes.push({ how: 'replace', search: next })
      entries[index] = next
    },
    listen: (onPop) => {
      const listener = () => onPop()
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    back: () => go(index - 1),
    forward: () => go(index + 1),
    pop: () => void go(index),
  }
}

/// Settings held in memory.
export function createFakeSettings(token: string | null = null, recent: readonly RecentPullRequest[] = []): Settings {
  let held = { token, recent }
  return {
    token: () => held.token,
    setToken: (next) => {
      held = { ...held, token: next }
    },
    recent: () => held.recent,
    setRecent: (next) => {
      held = { ...held, recent: next }
    },
  }
}

/// A clock that moves only when a test moves it.
export interface FakeTimers extends Timers {
  /// Timers set and neither run nor cancelled.
  readonly pending: number
  /// Moves the clock to `time` and runs the timers due by then, in time
  /// order, each with the clock at its own time. A timer set by one that
  /// runs is run too if it is due.
  advanceTo(time: EpochMs): void
}

/// A clock standing at `start`.
export function createFakeTimers(start: EpochMs = 0): FakeTimers {
  const timers = new Set<{ readonly time: EpochMs; readonly run: () => void }>()
  let now = start
  return {
    now: () => now,
    at: (time, run) => {
      const timer = { time, run }
      timers.add(timer)
      return () => {
        timers.delete(timer)
      }
    },
    get pending() {
      return timers.size
    },
    advanceTo: (time) => {
      for (;;) {
        const due = [...timers].filter((timer) => timer.time <= time).sort((x, y) => x.time - y.time)[0]
        if (due === undefined) break
        timers.delete(due)
        now = Math.max(now, due.time)
        due.run()
      }
      now = Math.max(now, time)
    },
  }
}
