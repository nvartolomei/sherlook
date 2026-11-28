import { describe, expect, it } from 'vitest'
import { createFakeNavigation, createFakeSettings, createFakeTimers } from './fake-browser.ts'

describe('createFakeNavigation', () => {
  it('behaves as a tab does: push adds an entry and cuts the forward ones, replace adds none', () => {
    const tab = createFakeNavigation('?a')
    tab.push('?b')
    tab.push('?c')
    expect(tab.back()).toBe(true)
    tab.replace('?b2')
    tab.push('?d')
    expect(tab.entries).toEqual(['?a', '?b2', '?d'])
    expect(tab.search()).toBe('?d')
    expect(tab.forward()).toBe(false)
  })

  it('Back at the first entry leaves the app: it reports false and tells no listener', () => {
    const tab = createFakeNavigation('?a')
    let pops = 0
    const stop = tab.listen(() => {
      pops += 1
    })
    expect(tab.back()).toBe(false)
    expect(pops).toBe(0)
    tab.push('?b')
    expect(pops).toBe(0)
    expect(tab.back()).toBe(true)
    expect([pops, tab.search()]).toEqual([1, '?a'])
    stop()
    tab.forward()
    expect(pops).toBe(1)
  })
})

describe('createFakeSettings', () => {
  it('gives back what was set', () => {
    const settings = createFakeSettings('t')
    settings.setRecent([{ url: 'u', title: 'x' }])
    settings.setToken(null)
    expect([settings.token(), settings.recent()]).toEqual([null, [{ url: 'u', title: 'x' }]])
  })
})

describe('createFakeTimers', () => {
  it('runs each timer once, in time order, with the clock at its time, and not after it is cancelled', () => {
    const timers = createFakeTimers(100)
    const ran: string[] = []
    timers.at(300, () => ran.push(`late at ${timers.now()}`))
    timers.at(200, () => {
      ran.push(`early at ${timers.now()}`)
      timers.at(250, () => ran.push(`chained at ${timers.now()}`))
    })
    const cancel = timers.at(150, () => ran.push('cancelled'))
    cancel()
    timers.advanceTo(199)
    expect(ran).toEqual([])
    timers.advanceTo(400)
    expect(ran).toEqual(['early at 200', 'chained at 250', 'late at 300'])
    expect([timers.now(), timers.pending]).toEqual([400, 0])
  })
})
