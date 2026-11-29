import { describe, expect, it } from 'vitest'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CommitSha } from '../../core/types.ts'
import type { HistoryNote, Selection } from '../../history/types.ts'
import type { ComparisonView, HistoryView, VersionView } from '../types.ts'
import { FOUR, HOSTILE, HOSTILE_ESCAPED, namedView } from './comparison-test-support.ts'
import { formatClock, formatTime, shortSha } from './format.ts'
import PushesSection from './PushesSection.tsx'
import { DONE, MINUTE, PR, T0, head, sha, shown, type Line } from './shell-test-support.ts'
import {
  MARKS,
  NEEDS_TOKEN,
  NONE,
  NOT_LOADED,
  NO_BASE,
  NO_BASE_WHY,
  OUTSIDE_HISTORY,
  SET_NEW,
  SET_OLD,
  SET_OLD_NONE,
  behindText,
  disabledRowText,
  failureText,
  fetchText,
  historySourceText,
  methodText,
  noteText,
  ownCommitsText,
  rowKindText,
  separatorText,
  tipText,
  unnamedText,
  versionText,
} from './text.ts'
import { Prose } from './Prose.tsx'

const noop = (): void => {}

interface Drawn {
  readonly comparison?: ComparisonView | null
  readonly hasToken?: boolean
  readonly printOld?: boolean
  readonly printNew?: boolean
}

function render(history: HistoryView, hasToken = true, drawn: Drawn = {}): string {
  return renderToStaticMarkup(
    <PushesSection
      pr={PR}
      history={history}
      comparison={drawn.comparison ?? null}
      hasToken={hasToken}
      printOld={drawn.printOld ?? true}
      printNew={drawn.printNew ?? true}
      onSelectNew={noop}
      onSelectOld={noop}
      onRetry={noop}
    />,
  )
}

/// `text` as React writes it into markup.
function escaped(text: string): string {
  return renderToStaticMarkup(<>{text}</>)
}

/// The `<tr>` elements of the table body, each as its own markup.
function lines(markup: string): string[] {
  const body = markup.slice(markup.indexOf('<tbody>'), markup.indexOf('</tbody>'))
  return body.split('<tr').slice(1)
}

/// The lines of the pushes and of the base events between them: the lines
/// of the history, without the none line and a head outside the history.
function bodyRows(markup: string): string[] {
  return lines(markup).filter((line) => !line.includes('none-line') && !line.includes('class="outside'))
}

/// The cells of a line: the old column, the new column, then the rest.
function cells(line: string): string[] {
  return line.split('<td').slice(1)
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
        expect(markup).toContain(`<div class="pushes-state error">${fetchText(fetch)}</div>`)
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

  it('marks the new head in the new column and the old head in the old column, and no other row', () => {
    const rows = bodyRows(render({ shown: shown(THREE), fetch: DONE }))
    expect(rows[0]).not.toMatch(/selected|aria-current/)
    expect(rows[0]).not.toMatch(`${MARKS.old.chosen}|${MARKS.new.chosen}`)
    expect(rows[1]).toContain('selected-old')
    expect(cells(rows[1])[0]).toContain(MARKS.old.chosen)
    expect(cells(rows[1])[1]).not.toContain(MARKS.new.chosen)
    expect(rows[1]).not.toContain('aria-current')
    expect(rows[2]).toContain('aria-current="true"')
    expect(cells(rows[2])[0]).not.toContain(MARKS.old.chosen)
    expect(cells(rows[2])[1]).toContain(MARKS.new.chosen)
  })

  it('prints a head known only from a later push as "pushed, time unknown", with no time', () => {
    const rows = bodyRows(render({ shown: shown([head('inferred', sha(0xa11ce01), null), THREE[2]]), fetch: DONE }))
    expect(rows[0]).toContain('pushed, time unknown')
    expect(rows[0]).not.toContain('<time')
  })

  it('draws a base event as a separator between heads, never as a push to choose', () => {
    const forced = { kind: 'base-force-pushed', at: T0 + MINUTE, actor: 'bob', before: sha(0xba5e01), after: sha(0xba5e02) } as const
    const moved = { kind: 'base-changed', at: T0 + 2 * MINUTE, actor: null, from: 'release', to: 'main', automatic: true } as const
    const rows = bodyRows(
      render({ shown: shown([THREE[0], { separator: forced }, { separator: moved }, THREE[1]]), fetch: DONE }),
    )
    expect(rows).toHaveLength(4)
    expect(rows[1]).toContain(separatorText(forced))
    expect(rows[2]).toContain(separatorText(moved))
    expect(rows[1]).toContain('class="separator"')
    expect(rows[2]).toContain('class="separator"')
    expect(rows[3]).toContain('<td class="dim">1</td>')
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
    const marks = { enabled: next() < 0.7, isNew: next() < 0.3, isOld: next() < 0.3, canBeNew: next() < 0.5, canBeOld: next() < 0.5 }
    lines.push(head(kind, commit, kind === 'inferred' ? null : T0 + i * MINUTE, marks))
  }
  return lines
}

interface Node {
  readonly type: unknown
  readonly key: string | null
  readonly props: { readonly children?: ReactNode; readonly className?: string; readonly onClick?: (event: unknown) => void }
}

type Component = (props: object) => ReactNode

/// The element tree with every component of the section called in place.
/// `memo` keeps the function it wraps as `type`, and none of them uses a
/// hook, so each can be called outside a render. Keys stay on the elements.
function expand(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object' || node === null || !('props' in node)) return node
  const element = node as unknown as Node
  const wrapped = (element.type as { type?: Component } | null)?.type
  const call = typeof element.type === 'function' ? (element.type as Component) : typeof wrapped === 'function' ? wrapped : null
  if (call !== null) {
    const drawn = expand(call(element.props))
    return typeof drawn === 'object' && drawn !== null && 'props' in drawn ? ({ ...drawn, key: element.key } as ReactNode) : drawn
  }
  return { ...element, props: { ...element.props, children: expand(element.props.children) } } as unknown as ReactNode
}

interface Calls {
  readonly news: CommitSha[]
  readonly olds: (CommitSha | 'none')[]
}

function tree(history: HistoryView, comparison: ComparisonView | null = null, calls: Calls = { news: [], olds: [] }): ReactNode {
  return expand(
    <PushesSection
      pr={PR}
      history={history}
      comparison={comparison}
      hasToken
      printOld
      printNew
      onSelectNew={(sha) => calls.news.push(sha)}
      onSelectOld={(old) => calls.olds.push(old)}
      onRetry={noop}
    />,
  )
}

function all(node: ReactNode, test: (element: Node) => boolean): Node[] {
  if (Array.isArray(node)) return node.flatMap((child) => all(child, test))
  if (typeof node !== 'object' || node === null || !('props' in node)) return []
  const element = node as unknown as Node
  return [...(test(element) ? [element] : []), ...all(element.props.children, test)]
}

function find(node: ReactNode, type: string): Node | null {
  return all(node, (element) => element.type === type)[0] ?? null
}

describe('selection', () => {
  it('offers a column on a push exactly when the view says that side can be set to it, and draws a push that cannot be chosen dim, with its SHA and why (300 random histories)', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const lines = randomLines(random(seed))
      const view = shown(lines)
      const rows = bodyRows(render({ shown: view, fetch: DONE }))
      expect(rows, `seed ${seed}`).toHaveLength(view.history.items.length)
      view.history.items.forEach((item, position) => {
        const at = `seed ${seed}, line ${position}`
        if (item.kind !== 'row') {
          expect(rows[position], at).not.toContain(SIDE_CHOICE)
          return
        }
        const { enabled, canBeNew, canBeOld } = view.rows[item.row.index]
        const choosable = enabled && item.row.sha !== null
        const [old, next] = cells(rows[position])
        expect(old.includes(SIDE_CHOICE), at).toBe(canBeOld && item.row.sha !== null)
        expect(next.includes(SIDE_CHOICE), at).toBe(canBeNew && item.row.sha !== null)
        expect(rows[position].includes(disabledRowText(item.row.sha !== null)), at).toBe(!choosable)
        expect(rows[position].includes('; '), at).toBe(!choosable)
        expect(rows[position].includes('class="disabled'), at).toBe(!choosable)
        if (item.row.sha !== null) expect(rows[position], at).toContain(shortSha(item.row.sha))
      })
    }
  })

  it('keys lines by their place in the history, so a SHA that is a head twice is two rows', () => {
    const again = shown([
      head('created', sha(0xa), T0, { isNew: true }),
      head('force-push', sha(0xb), T0 + MINUTE),
      head('force-push', sha(0xa), T0 + 2 * MINUTE, { isNew: true }),
    ])
    const body = find(tree({ shown: again, fetch: DONE }), 'tbody')
    const pushes = all(body?.props.children, (element) => element.type === 'tr' && element.key !== null)
    expect(pushes.map((line) => line.key)).toEqual(['0', '1', '2'])
    const rows = bodyRows(render({ shown: again, fetch: DONE }))
    expect(rows).toHaveLength(3)
    expect(rows.filter((row) => row.includes('aria-current="true"'))).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------
// The pair

const A = sha(0xa11ce01)
const B = sha(0xa11ce02)
const C = sha(0xa11ce03)

/// `THREE` as the view draws it under the pair (B, C): every push can be new, and every push but the last can be old.
const NAMED: readonly Line[] = [
  head('created', A, T0, { canBeNew: true, canBeOld: true }),
  head('push', B, T0 + 5 * MINUTE, { isOld: true, canBeNew: true, canBeOld: true }, 'bob'),
  head('force-push', C, T0 + 60 * MINUTE, { isNew: true, canBeNew: true }),
]

const BC: Selection = { new: { sha: C, row: 2 }, old: { sha: B, row: 1 } }

function pair(selection: Selection, extra: { old?: VersionView; new?: VersionView } = {}): ComparisonView {
  return namedView({ state: 'pending' }, { selection, ...extra })
}

function drawPair(comparison: ComparisonView, history: readonly Line[] = NAMED, drawn: Drawn = {}): string {
  return render({ shown: shown(history), fetch: DONE }, true, { ...drawn, comparison })
}

/// The old and new lines and what stands under them.
function versionsOf(markup: string): string {
  return markup.slice(markup.indexOf('class="versions"'))
}

function oldLine(markup: string): string {
  return markup.slice(markup.indexOf('data-side="old"'), markup.indexOf('data-side="new"'))
}

function newLine(markup: string): string {
  return markup.slice(markup.indexOf('data-side="new"'), markup.lastIndexOf('class="section-note"'))
}

const SIDE_CHOICE = 'class="side-choice"'

describe('the pair', () => {
  it('offers each column on the pushes the view says it can be set to, and on the none line for old only, and presses the two chosen', () => {
    const [none, ...rows] = lines(drawPair(pair(BC)))
    expect(none).toContain('none-line')
    expect(cells(none)[0]).toContain(`${SIDE_CHOICE} aria-pressed="false" aria-label="${SET_OLD_NONE}"`)
    expect(cells(none)[0]).toContain(`>${MARKS.old.choosable}</button>`)
    expect(cells(none)[1]).not.toContain(SIDE_CHOICE)
    expect(cells(rows[0])[0]).toContain(`${SIDE_CHOICE} aria-pressed="false" aria-label="${SET_OLD}"`)
    expect(cells(rows[0])[1]).toContain(`${SIDE_CHOICE} aria-pressed="false" aria-label="${SET_NEW}"`)
    expect(cells(rows[1])[0]).toContain(`${SIDE_CHOICE} aria-pressed="true"`)
    expect(cells(rows[1])[0]).toContain(`>${MARKS.old.chosen}</button>`)
    expect(cells(rows[2])[0]).not.toContain(SIDE_CHOICE)
    expect(cells(rows[2])[1]).toContain(`${SIDE_CHOICE} aria-pressed="true"`)

    const empty: Selection = { new: { sha: C, row: 2 }, old: 'none' }
    const history = [head('created', A, T0, { canBeOld: true }), head('push', B, T0 + MINUTE, { canBeOld: true }), NAMED[2]]
    const [chosen, ...others] = lines(drawPair(pair(empty, { old: { state: 'empty', at: FOUR.b2 } }), history))
    expect(chosen).toContain('selected-old')
    expect(cells(chosen)[0]).toContain(`${SIDE_CHOICE} aria-pressed="true"`)
    expect(others.filter((line) => cells(line)[0].includes('aria-pressed="true"'))).toEqual([])
  })

  it('draws the same lines whether or not the address names a pair, with no old column while it names none', () => {
    const unnamed = drawPair({ kind: 'unnamed', param: 'commit', text: 'abc' }, THREE)
    expect(unnamed).not.toContain(SIDE_CHOICE)
    expect(lines(unnamed)).toHaveLength(lines(drawPair(pair(BC))).length)
    expect(lines(unnamed)[0]).toContain('none-line')
  })

  it('sets each side from its own column: the none line sets old to none, a push sets the side to its SHA', () => {
    const calls: Calls = { news: [], olds: [] }
    const resolving = pair(BC, { old: { state: 'resolving' }, new: { state: 'resolving' } })
    const view = tree({ shown: shown(NAMED), fetch: DONE }, resolving, calls)
    const buttons = all(view, (element) => element.type === 'button' && element.props.className === 'side-choice')
    for (const button of buttons) button.props.onClick?.({})
    expect(calls.olds).toEqual(['none', A, B])
    expect(calls.news).toEqual([A, B, C])
  })

  it('draws a head outside the push history once, at the end, marked in the column of each side it is', () => {
    const D = sha(0xd)
    const E = sha(0xe)
    const outside = (selection: Selection) => lines(drawPair(pair(selection), THREE)).filter((line) => line.includes('class="outside'))
    const old = outside({ new: { sha: C, row: 2 }, old: { sha: D, row: null } })
    expect(old).toHaveLength(1)
    expect(old[0]).toContain(shortSha(D))
    expect(old[0]).toContain(OUTSIDE_HISTORY)
    expect(cells(old[0])[0]).toContain(MARKS.old.chosen)
    expect(cells(old[0])[1]).not.toContain(MARKS.new.chosen)
    const both = outside({ new: { sha: D, row: null }, old: { sha: D, row: null } })
    expect(both).toHaveLength(1)
    expect(cells(both[0])[0]).toContain(MARKS.old.chosen)
    expect(cells(both[0])[1]).toContain(MARKS.new.chosen)
    expect(outside({ new: { sha: E, row: null }, old: { sha: D, row: null } })).toHaveLength(2)
    expect(lines(drawPair(pair({ new: { sha: E, row: null }, old: { sha: D, row: null } }), THREE)).at(-1)).toContain('class="outside')
    expect(outside(BC)).toEqual([])
  })

  it('tints the lines between the two pushes compared, base events with them, and no line outside', () => {
    const moved = { kind: 'base-force-pushed', at: T0 + 10 * MINUTE, actor: null, before: null, after: sha(0xba5e) } as const
    const history = [...NAMED.slice(0, 2), { separator: moved }, NAMED[2]]
    const spanOf = (comparison: ComparisonView) => lines(drawPair(comparison, history)).map((line) => line.includes('in-span'))
    // The none line, A, B, the base event, C.
    expect(spanOf(pair({ new: { sha: C, row: 2 }, old: { sha: A, row: 0 } }))).toEqual([false, false, true, true, false])
    expect(spanOf(pair(BC))).toEqual([false, false, false, true, false])
    expect(spanOf(pair({ new: { sha: C, row: 2 }, old: 'none' }, { old: { state: 'empty', at: FOUR.b2 } }))).toEqual([false, true, true, true, false])
    expect(spanOf(pair({ new: { sha: C, row: 2 }, old: { sha: sha(0xd), row: null } }))).toEqual([false, false, false, false, false, false])
  })

  it('says on a push with no base only that it has none, and why to a reader who points at it', () => {
    const [gone] = bodyRows(render({ shown: shown([head('push', A, T0, { enabled: false })]), fetch: DONE }))
    expect(gone).toContain(`title="${NO_BASE_WHY}">; ${NO_BASE}</span>`)
  })
})

describe('the old and new lines', () => {
  it('names the four commits once each: the head and the base of each side, with its commits and its distance from the target', () => {
    const view = namedView({ state: 'pending' })
    const versions = versionsOf(drawPair(view, THREE))
    for (const version of [view.old, view.new]) {
      if (version.state !== 'based') throw new Error('the fixture has two based versions')
      expect(versions).toContain(`${escaped(ownCommitsText(version))} <a`)
      expect(versions).toContain(`>${shortSha(version.version.base)}</a>`)
      // The tip stands on the page under its count, where a keyboard and a touch screen reach it; not in a title.
      expect(versions).toContain(`aria-expanded="false">${escaped(behindText(version))}</button><div class="line-fold-content version-tip dim" hidden="">${escaped(tipText(version.tip))}</div>`)
    }
    expect(versions.slice(0, versions.lastIndexOf('class="section-note"'))).not.toContain('title=')
    for (const role of ['b1', 'h1', 'b2', 'h2'] as const) expect(occurrences(versions, `>${shortSha(FOUR[role])}</a>`), role).toBe(1)
  })

  it('names no head for an old side that is none, and says nothing more of it', () => {
    const markup = drawPair(pair({ new: { sha: C, row: 2 }, old: 'none' }, { old: { state: 'empty', at: FOUR.b2 } }))
    expect(oldLine(markup)).toContain(`<span class="version-head">${NONE}</span><div class="version-facts"></div>`)
  })

  it('prints each state of a side: resolving, failed with its remedy unless an earlier part printed it, unavailable', () => {
    const resolving = drawPair(pair(BC, { old: { state: 'resolving' } }))
    expect(oldLine(resolving)).toContain(versionText({ state: 'resolving' }))
    expect(oldLine(resolving)).toContain(SPINNER)
    expect(newLine(resolving)).not.toContain(SPINNER)

    const failed = pair(BC, { new: { state: 'failed', failure: { kind: 'network' }, retryAt: null } })
    const printed = newLine(drawPair(failed))
    expect(printed).toContain(`<span class="error">${NOT_LOADED}</span>`)
    expect(printed).toContain(escaped(failureText({ kind: 'network' }, true)))
    expect(printed).toContain('>Retry<')
    const quiet = newLine(drawPair(failed, NAMED, { printNew: false }))
    expect(quiet).toContain(`<span class="error">${NOT_LOADED}</span>`)
    expect(quiet).not.toContain(escaped(failureText({ kind: 'network' }, true)))
    expect(quiet).not.toContain('>Retry<')

    const unavailable = drawPair(pair(BC, { old: { state: 'unavailable' } }))
    expect(oldLine(unavailable)).toContain(escaped(`${NO_BASE}: ${NO_BASE_WHY}`))
  })

  it('says under them how the interdiff is made, naming the target branch, whenever the address names a pair', () => {
    const sentence = renderToStaticMarkup(<Prose text={methodText('main')} />)
    for (const comparison of [pair(BC), pair({ new: { sha: C, row: 2 }, old: 'none' }, { old: { state: 'empty', at: FOUR.b2 } })]) {
      const markup = drawPair(comparison)
      expect(occurrences(markup, sentence)).toBe(1)
      expect(markup).toContain('>main</code>')
    }
    expect(drawPair({ kind: 'unnamed', param: 'base', text: 'abc' })).not.toContain(sentence)
  })

  it('says in their place, as text, why the address compares nothing', () => {
    const markup = drawPair({ kind: 'unnamed', param: 'base', text: HOSTILE }, THREE)
    expect(markup).toContain(escaped(unnamedText('base', HOSTILE)))
    expect(markup).toContain(HOSTILE_ESCAPED)
    expect(markup).not.toContain('<img')
    expect(markup).not.toContain('class="versions"')
  })
})
