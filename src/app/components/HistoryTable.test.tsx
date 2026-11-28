import { describe, expect, it } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { HistoryView } from '../types.ts'
import type { HistoryNote } from '../../history/types.ts'
import HistoryTable from './HistoryTable.tsx'
import { formatClock, formatTime, shortSha } from './format.ts'
import { DONE, MINUTE, T0, head, sha, shown, type Line } from './shell-test-support.ts'
import {
  NEEDS_TOKEN,
  disabledRowText,
  failureText,
  fetchText,
  historySourceText,
  noteText,
  rowKindText,
  separatorText,
} from './text.ts'

const noop = (): void => {}

function render(history: HistoryView, hasToken = true): string {
  return renderToStaticMarkup(
    <HistoryTable history={history} hasToken={hasToken} onSelectRow={noop} onRetry={noop} />,
  )
}

/// `text` as React writes it into markup.
function escaped(text: string): string {
  return renderToStaticMarkup(<>{text}</>)
}

/// The `<tr>` elements of the table body, each as its own markup.
function bodyRows(markup: string): string[] {
  const body = markup.slice(markup.indexOf('<tbody>'), markup.indexOf('</tbody>'))
  return body.split('<tr').slice(1)
}

function occurrences(markup: string, part: string): number {
  return markup.split(part).length - 1
}

const NOTES: readonly HistoryNote[] = ['older-pushes-not-loaded', 'pushes-may-be-folded']

const THREE: readonly Line[] = [
  head('created', sha(0xa11ce01), T0),
  head('push', sha(0xa11ce02), T0 + 5 * MINUTE, { isOld: true }, 'bob'),
  head('force-push', sha(0xa11ce03), T0 + 60 * MINUTE, { isNew: true }),
]

const SPINNER = 'class="spinner"'

describe('the fetch state', () => {
  it('says the pull request is loading, and draws no table, while nothing can be shown', () => {
    const markup = render({ shown: null, fetch: { state: 'loading' } })
    expect(markup).toContain('Loading the pull request from GitHub')
    expect(markup).toContain(SPINNER)
    expect(markup).not.toContain('<table')
  })

  it('says only "not loaded" when the fetch waits for a token or was refused for one: the token sentence stands beside the token field', () => {
    const states: HistoryView['fetch'][] = [{ state: 'needs-token' }, { state: 'failed', failure: { kind: 'unauthorized' }, retryAt: null }]
    for (const fetch of states) {
      for (const hasToken of [false, true]) {
        const markup = render({ shown: null, fetch }, hasToken)
        expect(markup).toContain(`<div class="history-state error">${fetchText(fetch)}</div>`)
        expect(markup).not.toContain(NEEDS_TOKEN)
        expect(markup).not.toContain('Token invalid or expired')
        expect(markup).not.toContain(SPINNER)
        expect(markup).not.toContain('<button')
      }
    }
  })

  it('says nothing about the fetch once it is done', () => {
    const markup = render({ shown: shown(THREE), fetch: DONE })
    expect(markup).not.toContain('Loading')
    expect(markup).not.toContain(SPINNER)
    expect(markup).not.toContain('cache')
    expect(markup).not.toContain('role="alert"')
  })

  it('prints its own failure with Retry, and "not loaded" with no table, when the fetch failed with nothing to show', () => {
    const fetch = { state: 'failed', failure: { kind: 'network' }, retryAt: null } as const
    const markup = render({ shown: null, fetch })
    expect(occurrences(markup, escaped(failureText(fetch.failure, true)))).toBe(1)
    expect(markup).toContain(fetchText(fetch) ?? 'missing')
    expect(occurrences(markup, 'Retry</button>')).toBe(1)
    expect(markup).not.toContain('<table')
  })

  it('keeps what is loaded when the rate limit is reached, and says when it retries', () => {
    const markup = render({
      shown: shown(THREE, { from: 'cache' }),
      fetch: { state: 'failed', failure: { kind: 'rate-limited', resetAt: T0 }, retryAt: T0 + MINUTE },
    })
    expect(markup).toContain('GitHub rate limit reached')
    expect(markup).toContain(`Retrying by itself at ${formatClock(T0 + MINUTE)}`)
    expect(markup).not.toContain('it resets at')
    expect(bodyRows(markup)).toHaveLength(3)
  })

  it('says a history is from the cache until the fetch answers, in place of "loading"', () => {
    const cached = shown(THREE, { from: 'cache' })
    const loading = render({ shown: cached, fetch: { state: 'loading' } })
    expect(loading).toContain(escaped(historySourceText('cache', { state: 'loading' })!))
    expect(loading).toContain(SPINNER)
    expect(loading).not.toContain('Loading the pull request')
    const waiting = render({ shown: cached, fetch: { state: 'needs-token' } }, false)
    expect(waiting).not.toContain(SPINNER)
    expect(waiting).not.toContain(NEEDS_TOKEN)
    expect(waiting).toContain(escaped(historySourceText('cache', { state: 'needs-token' })!))
    // The cached history is on the page: "not loaded" beside it would deny it.
    for (const fetch of [{ state: 'loading' }, { state: 'needs-token' }] as const) {
      expect(render({ shown: cached, fetch })).not.toContain(fetchText(fetch) ?? 'missing')
    }
  })
})

describe('rows', () => {
  it('prints index, commit, time, actor and kind of push for each head', () => {
    const rows = bodyRows(render({ shown: shown(THREE), fetch: DONE }))
    expect(rows).toHaveLength(3)
    const [date, clock] = formatTime(T0 + 5 * MINUTE).split(' ')
    expect(rows[1]).toContain('<td class="dim">1</td>')
    expect(rows[1]).toContain(shortSha(sha(0xa11ce02)))
    expect(rows[1]).toContain(`<span>${date}</span> <span>${clock}</span>`)
    expect(rows[1]).toContain('dateTime="2026-03-09T14:10:00.000Z"')
    expect(rows[1]).toContain('>bob</td>')
    expect(rows[0]).toContain(rowKindText('created'))
    expect(rows[1]).toContain(rowKindText('push'))
    expect(rows[2]).toContain(rowKindText('force-push'))
  })

  it('marks the new head and the old head, and no other row', () => {
    const rows = bodyRows(render({ shown: shown(THREE), fetch: DONE }))
    expect(rows[0]).not.toMatch(/selected|aria-current|>new<|>old</)
    expect(rows[1]).toContain('selected-old')
    expect(rows[1]).toContain('>old</td>')
    expect(rows[1]).not.toContain('aria-current')
    expect(rows[2]).toContain('aria-current="true"')
    expect(rows[2]).toContain('>new</td>')
  })

  it('prints a head known only from a later push as "pushed, time unknown", with no time', () => {
    const rows = bodyRows(render({ shown: shown([head('inferred', sha(0xa11ce01), null), THREE[2]]), fetch: DONE }))
    expect(rows[0]).toContain('pushed, time unknown')
    expect(rows[0]).not.toContain('<time')
    expect(rows[0]).toContain('data-row="0"')
  })

  it('draws a base event as a separator between heads, never as a selectable row', () => {
    const forced = { kind: 'base-force-pushed', at: T0 + MINUTE, actor: 'bob', before: sha(0xba5e01), after: sha(0xba5e02) } as const
    const moved = { kind: 'base-changed', at: T0 + 2 * MINUTE, actor: null, from: 'release', to: 'main', automatic: true } as const
    const rows = bodyRows(
      render({ shown: shown([THREE[0], { separator: forced }, { separator: moved }, THREE[1]]), fetch: DONE }),
    )
    expect(rows).toHaveLength(4)
    expect(rows[1]).toContain(separatorText(forced))
    expect(rows[2]).toContain(separatorText(moved))
    expect(rows[1]).not.toContain('data-row')
    expect(rows[2]).not.toContain('data-row')
    expect(rows[3]).toContain('data-row="1"')
  })

  it.each<{ notes: readonly HistoryNote[] }>([
    { notes: [] },
    { notes: ['older-pushes-not-loaded'] },
    { notes: ['pushes-may-be-folded'] },
    { notes: ['older-pushes-not-loaded', 'pushes-may-be-folded'] },
  ])('prints each note the history has, once, and no other: $notes', ({ notes }) => {
    const markup = render({ shown: shown(THREE, { notes }), fetch: DONE })
    for (const note of NOTES) expect(occurrences(markup, escaped(noteText(note))), note).toBe(notes.includes(note) ? 1 : 0)
  })

  it('writes text from GitHub as text: markup in a title, a login or a branch name stays escaped', () => {
    const evil = '<img src=x onerror=alert(1)>'
    const markup = render({
      shown: shown(
        [
          head('push', sha(1), T0, {}, evil),
          { separator: { kind: 'base-changed', at: T0, actor: evil, from: evil, to: evil, automatic: false } },
        ],
        { title: evil },
      ),
      fetch: DONE,
    })
    expect(markup).not.toContain('<img')
    expect(markup.split(escaped(evil)).length - 1).toBe(5)
  })
})

/// A small seeded generator (mulberry32), so a failing case can be replayed.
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

const KINDS = ['created', 'push', 'force-push', 'merge', 'inferred'] as const

/// A history with repeated SHAs, collected commits, disabled heads and base
/// events. `enabled` is drawn independently of the SHA, so it also covers a
/// view that claims a head without a SHA is enabled.
function randomLines(next: () => number): Line[] {
  const lines: Line[] = []
  const count = 1 + Math.floor(next() * 8)
  for (let i = 0; i < count; i++) {
    if (next() < 0.2) {
      lines.push({ separator: { kind: 'base-force-pushed', at: T0 + i * MINUTE, actor: null, before: null, after: sha(0xba5e) } })
    }
    const kind = KINDS[Math.floor(next() * KINDS.length)]
    const commit = next() < 0.3 ? null : sha(0xa0 + Math.floor(next() * 3))
    const marks = { enabled: next() < 0.7, isNew: next() < 0.3, isOld: next() < 0.3 }
    lines.push(head(kind, commit, kind === 'inferred' ? null : T0 + i * MINUTE, marks))
  }
  return lines
}

/// The component's own element tree. `memo` keeps the function it wraps as
/// `type`, and the function uses no hook, so it can be called outside a render.
function tree(history: HistoryView, onSelectRow: (index: number) => void = noop): ReactElement {
  const component = HistoryTable as unknown as { type: (props: object) => ReactElement }
  return component.type({ history, hasToken: true, onSelectRow, onRetry: noop })
}

interface Node {
  readonly type: unknown
  readonly key: string | null
  readonly props: { readonly children?: ReactNode; readonly onClick?: (event: unknown) => void }
}

function find(node: ReactNode, type: string): Node | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, type)
      if (found !== null) return found
    }
    return null
  }
  if (typeof node !== 'object' || node === null || !('props' in node)) return null
  const element = node as unknown as Node
  return element.type === type ? element : find(element.props.children, type)
}

describe('selection', () => {
  it('makes a row selectable exactly when it is enabled and has a SHA, under its own index, and draws any other disabled, with its SHA and why (300 random histories)', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const lines = randomLines(random(seed))
      const view = shown(lines)
      const rows = bodyRows(render({ shown: view, fetch: DONE }))
      expect(rows, `seed ${seed}`).toHaveLength(view.history.items.length)
      view.history.items.forEach((item, position) => {
        const selectable = item.kind === 'row' && view.rows[item.row.index].enabled && item.row.sha !== null
        const index = item.kind === 'row' ? item.row.index : -1
        expect(rows[position].includes(`data-row="${index}"`), `seed ${seed}, line ${position}`).toBe(selectable)
        expect(rows[position].includes('data-row'), `seed ${seed}, line ${position}`).toBe(selectable)
        expect(rows[position].includes('<button'), `seed ${seed}, line ${position}`).toBe(selectable)
        if (item.kind === 'row') {
          expect(rows[position].includes(disabledRowText(item.row.sha !== null)), `seed ${seed}, line ${position}`).toBe(!selectable)
          expect(rows[position].includes('; '), `seed ${seed}, line ${position}`).toBe(!selectable)
          expect(rows[position].includes('aria-disabled="true"'), `seed ${seed}, line ${position}`).toBe(!selectable)
          expect(rows[position].includes('clickable'), `seed ${seed}, line ${position}`).toBe(selectable)
          if (item.row.sha !== null) expect(rows[position], `seed ${seed}, line ${position}`).toContain(shortSha(item.row.sha))
        }
      })
    }
  })

  it('reports a click by the index its row carries, and reports nothing for a click outside a selectable row', () => {
    const calls: number[] = []
    const body = find(tree({ shown: shown(THREE), fetch: DONE }, (index) => calls.push(index)), 'tbody')
    const inRow = (index: string) => ({
      closest: (selector: string) =>
        selector === 'tr[data-row]' ? { getAttribute: (name: string) => (name === 'data-row' ? index : null) } : null,
    })
    body?.props.onClick?.({ target: inRow('2') })
    body?.props.onClick?.({ target: inRow('0') })
    body?.props.onClick?.({ target: { closest: () => null } })
    expect(calls).toEqual([2, 0])
  })

  it('keys lines by their place in the history, so a SHA that is a head twice is two rows', () => {
    const again = shown([
      head('created', sha(0xa), T0, { isNew: true }),
      head('force-push', sha(0xb), T0 + MINUTE),
      head('force-push', sha(0xa), T0 + 2 * MINUTE, { isNew: true }),
    ])
    const body = find(tree({ shown: again, fetch: DONE }), 'tbody')
    const lines = body?.props.children as readonly Node[]
    expect(lines.map((line) => line.key)).toEqual(['0', '1', '2'])
    const rows = bodyRows(render({ shown: again, fetch: DONE }))
    expect(rows[0]).toContain('data-row="0"')
    expect(rows[2]).toContain('data-row="2"')
    expect(rows.filter((row) => row.includes('aria-current="true"'))).toHaveLength(2)
  })
})
