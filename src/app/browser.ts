/// The real address bar, localStorage and clock behind the session's three
/// interfaces. Each takes the browser object it wraps, so a test can pass a
/// stand-in; `wire.ts` passes none.

import type { Navigation, RecentPullRequest, Settings, Timers } from './types.ts'
import { MAX_RECENT } from './state.ts'
import { parsePullRequestUrl, pullRequestUrl } from './url.ts'

/// The part of `window` the address bar needs.
export interface NavigationWindow {
  readonly location: { readonly pathname: string; readonly search: string }
  readonly history: {
    pushState(data: unknown, unused: string, url: string): void
    replaceState(data: unknown, unused: string, url: string): void
  }
  addEventListener(type: 'popstate', listener: () => void): void
  removeEventListener(type: 'popstate', listener: () => void): void
}

/// The address bar of `target`. Writes keep the path and drop the fragment.
/// A write the browser refuses (Safari allows 100 in 30 seconds) is dropped,
/// and the address bar keeps the URL it had.
export function createBrowserNavigation(target: NavigationWindow = window): Navigation {
  const write = (how: 'pushState' | 'replaceState', search: string) => {
    try {
      target.history[how](null, '', target.location.pathname + search)
    } catch {
      // Refused: the page goes on with the address bar unchanged.
    }
  }
  return {
    search: () => target.location.search,
    push: (search) => write('pushState', search),
    replace: (search) => write('replaceState', search),
    listen: (onPop) => {
      const listener = () => onPop()
      target.addEventListener('popstate', listener)
      return () => target.removeEventListener('popstate', listener)
    },
  }
}

const TOKEN_KEY = 'gh_token'
const RECENT_KEY = 'recent_prs'

// Stored text is outside text: an entry is kept only if its URL is a pull
// request URL, and it is given back in canonical form.
function recentFrom(text: string | null): RecentPullRequest[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text ?? '[]')
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed
    .flatMap((entry: unknown): RecentPullRequest[] => {
      if (typeof entry !== 'object' || entry === null) return []
      const { url, title } = entry as { readonly url?: unknown; readonly title?: unknown }
      const pr = typeof url === 'string' ? parsePullRequestUrl(url) : null
      return pr ? [{ url: pullRequestUrl(pr), title: typeof title === 'string' ? title : '' }] : []
    })
    .slice(0, MAX_RECENT)
}

/// The token and the recent list in `storage`, under the keys the app has
/// always used. `storage` is called at each use, because reading
/// `window.localStorage` can itself throw. A value that cannot be written is
/// kept in memory for the life of the page.
export function createBrowserSettings(
  storage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = () => localStorage,
): Settings {
  const unwritten = new Map<string, string | null>()
  const read = (key: string): string | null => {
    if (unwritten.has(key)) return unwritten.get(key) ?? null
    try {
      return storage().getItem(key)
    } catch {
      return null
    }
  }
  const write = (key: string, value: string | null) => {
    try {
      if (value === null) storage().removeItem(key)
      else storage().setItem(key, value)
      unwritten.delete(key)
    } catch {
      unwritten.set(key, value)
    }
  }
  return {
    token: () => read(TOKEN_KEY)?.trim() || null,
    setToken: (token) => write(TOKEN_KEY, token),
    recent: () => recentFrom(read(RECENT_KEY)),
    setRecent: (recent) => write(RECENT_KEY, recent.length === 0 ? null : JSON.stringify(recent)),
  }
}

/// The wall clock and the browser's timer, as `createBrowserTimers` uses them.
export interface Clock {
  now(): number
  /// Runs `run` after `delay` milliseconds. Returns the function that cancels it.
  after(delay: number, run: () => void): () => void
}

const browserClock: Clock = {
  now: () => Date.now(),
  after: (delay, run) => {
    const id = setTimeout(run, delay)
    return () => clearTimeout(id)
  },
}

// A browser timer counts in a clock that can stop while the machine sleeps,
// and takes no delay above 2^31 ms. So a wait is cut into steps and the
// wall clock is read again after each.
const LONGEST_STEP_MS = 30_000

/// Timers on the wall clock: `run` is called once, in a later turn, by the
/// first step that finds `time` reached.
export function createBrowserTimers(clock: Clock = browserClock): Timers {
  return {
    now: () => clock.now(),
    at: (time, run) => {
      let cancel = () => {}
      const wait = () => {
        const left = Math.max(time - clock.now(), 0)
        cancel = clock.after(Math.min(left, LONGEST_STEP_MS), () => (time <= clock.now() ? run() : wait()))
      }
      wait()
      return () => cancel()
    },
  }
}
