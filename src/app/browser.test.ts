import { describe, expect, it } from 'vitest'
import type { Clock, NavigationWindow } from './browser.ts'
import { createBrowserNavigation, createBrowserSettings, createBrowserTimers } from './browser.ts'

function fakeWindow(pathname: string, search: string) {
  const location = { pathname, search }
  const calls: string[] = []
  const listeners = new Set<() => void>()
  const go = (how: string) => (_data: unknown, _unused: string, url: string) => {
    calls.push(`${how} ${url}`)
    const at = url.indexOf('?')
    location.search = at < 0 ? '' : url.slice(at)
  }
  const target: NavigationWindow = {
    location,
    history: { pushState: go('push'), replaceState: go('replace') },
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
  }
  return { target, calls, listeners }
}

describe('createBrowserNavigation', () => {
  it('writes the search string after the page path, also an empty one, and reads it back', () => {
    const { target, calls } = fakeWindow('/sherlook/', '?pull=x')
    const navigation = createBrowserNavigation(target)
    expect(navigation.search()).toBe('?pull=x')
    navigation.push('?pull=y&commit=1')
    expect(navigation.search()).toBe('?pull=y&commit=1')
    navigation.replace('')
    expect(calls).toEqual(['push /sherlook/?pull=y&commit=1', 'replace /sherlook/'])
    expect(navigation.search()).toBe('')
  })

  it('drops a write the browser refuses: nothing is thrown and the address stays', () => {
    const { target } = fakeWindow('/', '?pull=x')
    const refuse = () => {
      throw new Error('too many calls')
    }
    const navigation = createBrowserNavigation({ ...target, history: { pushState: refuse, replaceState: refuse } })
    navigation.push('?pull=y')
    navigation.replace('?pull=z')
    expect(navigation.search()).toBe('?pull=x')
  })

  it('hears popstate until it stops listening', () => {
    const { target, listeners } = fakeWindow('/', '')
    let pops = 0
    const stop = createBrowserNavigation(target).listen(() => {
      pops += 1
    })
    for (const listener of listeners) listener()
    stop()
    expect([pops, listeners.size]).toEqual([1, 0])
  })
})

function memoryStorage(initial: Readonly<Record<string, string>> = {}) {
  const items = new Map(Object.entries(initial))
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  }
}

describe('createBrowserSettings', () => {
  it('keeps the token and the recent list under the keys the app has always used', () => {
    const storage = memoryStorage({
      gh_token: ' abc ',
      recent_prs: JSON.stringify([{ url: 'https://github.com/example/repo/pull/7', title: 'Seven' }]),
    })
    const settings = createBrowserSettings(() => storage)
    expect(settings.token()).toBe('abc')
    expect(settings.recent()).toEqual([{ url: 'https://github.com/example/repo/pull/7', title: 'Seven' }])

    settings.setToken('def')
    settings.setRecent([{ url: 'https://github.com/example/repo/pull/8', title: 'Eight' }])
    expect(storage.items.get('gh_token')).toBe('def')
    expect(JSON.parse(storage.items.get('recent_prs')!)).toEqual([
      { url: 'https://github.com/example/repo/pull/8', title: 'Eight' },
    ])
    settings.setToken(null)
    settings.setRecent([])
    expect([...storage.items.keys()]).toEqual([])
    expect([settings.token(), settings.recent()]).toEqual([null, []])
  })

  it('gives back no stored entry whose URL is not a pull request URL: one that did could become a link', () => {
    const stored: unknown[] = [
      { url: 'javascript:alert(1)', title: 'x' },
      { url: 'https://github.com/example/repo/pull/7/files#diff', title: 7 },
      { url: 'https://evil.test/github.com/a/b/pull/1', title: 'y' },
      'https://github.com/example/repo/pull/9',
      null,
      { title: 'no url' },
    ]
    const settings = createBrowserSettings(() => memoryStorage({ recent_prs: JSON.stringify(stored) }))
    expect(settings.recent()).toEqual([{ url: 'https://github.com/example/repo/pull/7', title: '' }])
    for (const text of ['{', '"text"', '{"url":1}', 'null', '']) {
      expect(createBrowserSettings(() => memoryStorage({ recent_prs: text })).recent()).toEqual([])
    }
  })

  it('never throws, and remembers for the page what storage would not take', () => {
    const blocked = () => {
      throw new DOMException('denied', 'SecurityError')
    }
    const settings = createBrowserSettings(blocked)
    expect([settings.token(), settings.recent()]).toEqual([null, []])
    settings.setToken('abc')
    settings.setRecent([{ url: 'https://github.com/example/repo/pull/7', title: 'Seven' }])
    expect(settings.token()).toBe('abc')
    expect(settings.recent()).toEqual([{ url: 'https://github.com/example/repo/pull/7', title: 'Seven' }])
    settings.setToken(null)
    expect(settings.token()).toBeNull()
  })
})

/// A wall clock and a timer that can disagree, as they do across a sleep.
function fakeClock(start: number) {
  let wall = start
  const waiting: { delay: number; run: () => void }[] = []
  const clock: Clock = {
    now: () => wall,
    after: (delay, run) => {
      const timer = { delay, run }
      waiting.push(timer)
      return () => {
        if (waiting.includes(timer)) waiting.splice(waiting.indexOf(timer), 1)
      }
    },
  }
  return {
    clock,
    waiting,
    /// The pending timer fires with the wall clock at `at`.
    fire(at: number) {
      wall = at
      waiting.shift()?.run()
    },
  }
}

describe('createBrowserTimers', () => {
  it('runs at the wall-clock time, however the browser timer counted: early firing waits again, a sleep is caught up', () => {
    const { clock, waiting, fire } = fakeClock(1_000)
    let ran = 0
    createBrowserTimers(clock).at(1_000 + 3_600_000, () => {
      ran += 1
    })
    expect(waiting.map((timer) => timer.delay)).toEqual([30_000])
    fire(1_000 + 29_000)
    expect([ran, waiting.length]).toEqual([0, 1])
    // The machine slept for two hours while the browser's timer stood still.
    fire(1_000 + 7_200_000)
    expect([ran, waiting.length]).toEqual([1, 0])
  })

  it('never runs in the turn that set it, and not once cancelled', () => {
    const { clock, waiting, fire } = fakeClock(5_000)
    let ran = 0
    const timers = createBrowserTimers(clock)
    const cancel = timers.at(4_000, () => {
      ran += 1
    })
    expect([ran, waiting.map((timer) => timer.delay)]).toEqual([0, [0]])
    cancel()
    expect(waiting).toEqual([])
    timers.at(5_010, () => {
      ran += 1
    })
    fire(5_010)
    expect([ran, timers.now()]).toEqual([1, 5_010])
  })
})
