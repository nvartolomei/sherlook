import { describe, expect, it } from 'vitest'
import { createFakeNavigation, createFakeTimers } from './fake-browser.ts'

describe('createFakeNavigation', () => {
  it('behaves as a tab does: push adds an entry and cuts the forward ones, replace adds none; Back at the first entry leaves the app; only Back and Forward tell a listener', () => {
    const tab = createFakeNavigation('?a')
    let pops = 0
    const stop = tab.listen(() => {
      pops += 1
    })
    expect(tab.back()).toBe(false)
    tab.push('?b')
    tab.push('?c')
    expect(pops).toBe(0)
    expect(tab.back()).toBe(true)
    expect([pops, tab.search()]).toEqual([1, '?b'])
    tab.replace('?b2')
    tab.push('?d')
    expect(tab.entries).toEqual(['?a', '?b2', '?d'])
    expect([pops, tab.search()]).toEqual([1, '?d'])
    expect(tab.forward()).toBe(false)
    expect(tab.back()).toBe(true)
    stop()
    expect(tab.forward()).toBe(true)
    expect([pops, tab.search()]).toEqual([2, '?d'])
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
