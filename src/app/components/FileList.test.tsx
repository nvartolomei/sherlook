import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Row } from '../../core/types.ts'
import type { OtherView, ResultView, ViewName } from '../types.ts'
import { ComparisonSectionBody } from './ComparisonSection.tsx'
import type { ComparisonSectionProps, StoredChoices } from './ComparisonSection.tsx'
import {
  FOUR,
  PR,
  VIEW_NAMES,
  added,
  comparisonOf,
  context,
  elementsOf,
  escaped,
  foldOf,
  linesDelta,
  namedView,
  occurrences,
  ownFour,
  removed,
  rowAt,
  rowOf,
  samePaths,
  shownView,
  treeOf,
} from './comparison-test-support.ts'
import type { Four, NamedView } from './comparison-test-support.ts'
import { FileList } from './FileList.tsx'
import type { RowViews } from './FileList.tsx'
import { RowSwitch } from './FileRow.tsx'
import { shortSha } from './format.ts'
import type { Entry, RowChoices } from './rows.ts'
import { CLOSED, sidesOf } from './rows.ts'
import {
  NOT_LOADED,
  WHOLE,
  notInViewText,
  refusalText,
  rowLoadingText,
  viewText,
  viewTitle,
} from './text.ts'

const noop = (): void => {}
const SPINNER = 'class="spinner"'

/// A changed row whose one line reads `text`, so the markup says which view's row is drawn.

/// `text` as a regular expression that matches it and nothing else.
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function changedAt(path: string, text: string): Row {
  return { ...rowOf('changed', path), status: 'changed', delta: linesDelta([context('keep\n', 1, 1), removed('was\n', 2), added(`${text}\n`, 2)]) }
}

// One pull request in its three views (see rows.test.ts): kept.ts changed by
// both versions; a.ts renamed by the old version to b.ts and by the new one
// to c.ts; same.ts changed alike by both, so unchanged in the interdiff;
// only-new.ts changed by the new version alone.
const INTERDIFF = [
  rowAt(changedAt('c.ts', 'interdiff of c'), { base: 'a.ts', upstream: 'a.ts', old: 'b.ts', new: 'c.ts' }),
  rowAt(changedAt('kept.ts', 'interdiff of kept'), samePaths('kept.ts')),
  rowAt(changedAt('only-new.ts', 'interdiff of only-new'), samePaths('only-new.ts')),
  rowAt(rowOf('identical', 'same.ts'), samePaths('same.ts')),
]
const NEW = [
  rowAt(changedAt('c.ts', 'new of c'), { base: 'a.ts', upstream: 'a.ts', old: 'a.ts', new: 'c.ts' }),
  rowAt(changedAt('kept.ts', 'new of kept'), samePaths('kept.ts')),
  rowAt(changedAt('only-new.ts', 'new of only-new'), samePaths('only-new.ts')),
  rowAt(changedAt('same.ts', 'new of same'), samePaths('same.ts')),
]
const OLD = [
  rowAt(changedAt('b.ts', 'old of b'), { base: 'a.ts', upstream: 'a.ts', old: 'a.ts', new: 'b.ts' }),
  rowAt(changedAt('kept.ts', 'old of kept'), samePaths('kept.ts')),
  rowAt(changedAt('same.ts', 'old of same'), samePaths('same.ts')),
]
const FOURS: Record<ViewName, Four> = { interdiff: FOUR, new: ownFour(FOUR.b2, FOUR.h2), old: ownFour(FOUR.b1, FOUR.h1) }
const ROWS: Record<ViewName, readonly Row[]> = { interdiff: INTERDIFF, new: NEW, old: OLD }

const ready = (view: ViewName): OtherView => ({ four: FOURS[view], result: { state: 'ready', comparison: comparisonOf(ROWS[view], FOURS[view]) }, full: {} })
const ALL_READY: NamedView['views'] = { interdiff: ready('interdiff'), new: ready('new'), old: ready('old') }

/// The comparison with `shown` as the default, the other views as `others` gives them.
function comparison(shown: ViewName, others: Partial<NamedView['views']> = {}, available: readonly ViewName[] = VIEW_NAMES): NamedView {
  const own = ready(shown)
  return namedView(own.result, {
    view: shownView(shown, available),
    four: own.four,
    views: { interdiff: null, new: null, old: null, ...others, [shown]: own },
  })
}

/// Choices made under `view` of the sides 'sides', which `namedView`'s comparisons have.
/// Each row of `overrides` drew the view it is set to at the press, so it has no diff to keep while it waits.
function choices(view: ViewName, overrides: Record<string, ViewName> = {}, picked: RowChoices['picked'] = null): RowChoices {
  const set = Object.fromEntries(Object.entries(overrides).map(([key, name]) => [key, { view: name, prior: name }]))
  return { sides: 'sides', view, overrides: set, opened: {}, picked }
}

interface Calls {
  readonly loaded: ViewName[]
  readonly selected: ViewName[]
  readonly stored: RowChoices[]
  /// Each row asked for in full, as "<view> <key>".
  readonly full: string[]
}

function props(view: NamedView, stored: RowChoices | null, calls?: Calls): ComparisonSectionProps & StoredChoices {
  return {
    pr: PR,
    comparison: view,
    onSelectCommit: noop,
    onSelectView: (name) => calls?.selected.push(name),
    onLoadView: (name) => calls?.loaded.push(name),
    onLoadRowInFull: (name, key) => calls?.full.push(`${name} ${key}`),
    onCheckCommits: noop,
    onRetry: noop,
    onLoadLarge: noop,
    hasToken: true,
    printList: true,
    printResult: true,
    stored,
    setStored: (next) => calls?.stored.push(next),
  }
}

function draw(view: NamedView, stored: RowChoices | null = null): string {
  return renderToStaticMarkup(<ComparisonSectionBody {...props(view, stored)} />)
}

function newCalls(): Calls {
  return { loaded: [], selected: [], stored: [], full: [] }
}

/// What the section hands its list: how each row can be drawn and what a press does.
function rowViewsOf(view: NamedView, stored: RowChoices | null, calls: Calls): RowViews {
  const section = treeOf(ComparisonSectionBody, props(view, stored, calls))
  const [result] = elementsOf(section).filter((element) => (element.type as { name?: string }).name === 'Result')
  return (result.props as unknown as { rowViews: RowViews }).rowViews
}

/// The rows of the markup, each from its opening tag to its closing one.
function articles(markup: string): string[] {
  return [...markup.matchAll(/<article class="file-row[^"]*" data-status="[^"]*">[\s\S]*?<\/article>/g)].map(([article]) => article)
}

/// The row whose header prints `path`.
function articleOf(markup: string, path: string): string {
  const found = articles(markup).filter((article) => new RegExp(`<a class="file-path[^"]*"[^>]*>${escapeRegExp(path)}</a>`).test(article))
  expect(found, path).toHaveLength(1)
  return found[0]
}

interface Choice {
  readonly text: string
  readonly pressed: boolean
  readonly disabled: boolean
  readonly title: string
}

/// The buttons of a row's switch, in order.
function rowChoices(article: string): Choice[] {
  const buttons = article.matchAll(/<button type="button" class="row-choice" aria-pressed="(true|false)"( disabled="")? title="([^"]*)">([^<]*)<\/button>/g)
  return [...buttons].map(([, pressed, disabled, title, text]) => ({ text, pressed: pressed === 'true', disabled: disabled !== undefined, title }))
}

const entryOf = (row: Row): Entry => ({ planned: row, row })

describe("a row's switch", () => {
  it('stands on every row, the unchanged ones in the fold and the ones not loaded among them, with the three views in one order; a row without it falsifies it', () => {
    const partial: ResultView = { state: 'loading', listings: 3, partial: { planned: INTERDIFF, rows: [INTERDIFF[0], null, null, INTERDIFF[3]] } }
    for (const markup of [draw(comparison('interdiff')), draw(namedView(partial, { views: { interdiff: { four: FOUR, result: partial, full: {} }, new: null, old: null } }))]) {
      const rows = articles(markup)
      expect(rows).toHaveLength(4)
      for (const row of rows) expect(rowChoices(row).map((choice) => choice.text)).toEqual(VIEW_NAMES.map(viewText))
    }
  })

  it('presses the view the row shows, disables exactly the views not available, all of them on a row not loaded, and says on each button what the title line says', () => {
    const sets: readonly (readonly ViewName[])[] = [VIEW_NAMES, ['new'], ['interdiff', 'old']]
    for (const available of sets) {
      const shown = available[0]
      const markup = draw(comparison(shown, {}, available), choices(shown))
      for (const row of articles(markup)) {
        const found = rowChoices(row)
        expect(found.map((choice) => choice.pressed)).toEqual(VIEW_NAMES.map((name) => name === shown))
        expect(found.map((choice) => choice.disabled)).toEqual(VIEW_NAMES.map((name) => !available.includes(name)))
        expect(found.map((choice) => choice.title)).toEqual(VIEW_NAMES.map((name) => escaped(viewTitle(name, WHOLE))))
      }
    }
    // A row whose own result is not in cannot be found in another view yet.
    const partial: ResultView = { state: 'loading', listings: 3, partial: { planned: INTERDIFF, rows: [null, null, null, null] } }
    const markup = draw(namedView(partial, { views: { interdiff: { four: FOUR, result: partial, full: {} }, new: null, old: null } }))
    for (const row of articles(markup)) expect(rowChoices(row).map((choice) => choice.disabled)).toEqual([true, true, true])
  })

  it('hands a press to the list with the view of its button', () => {
    const pressed: ViewName[] = []
    const tree = treeOf(RowSwitch, { shown: 'interdiff', waiting: null, available: VIEW_NAMES, words: WHOLE, onFlip: (view: ViewName) => pressed.push(view) })
    for (const button of elementsOf(tree).filter((element) => element.type === 'button')) button.props.onClick?.({})
    expect(pressed).toEqual(VIEW_NAMES)
  })
})

describe('a row set to another view', () => {
  it("draws that view's row of the same file, with its path, words and commits there: the renamed file is b.ts under 'old' and c.ts under 'new'", () => {
    const markup = draw(comparison('interdiff', ALL_READY), choices('interdiff', { 'c.ts': 'old', 'kept.ts': 'new' }))
    const renamed = articleOf(markup, 'b.ts')
    expect(renamed).toContain('old of b')
    expect(renamed).toContain(`>old base ${shortSha(FOUR.b1)}</a>`)
    expect(renamed).not.toMatch(/\bnew\b(?![^<]*<\/button>)/)
    expect(rowChoices(renamed).map((choice) => choice.pressed)).toEqual([false, false, true])
    const kept = articleOf(markup, 'kept.ts')
    expect(kept).toContain('new of kept')
    expect(kept).toContain(`>new base ${shortSha(FOUR.b2)}</a>`)
    expect(markup).not.toContain('interdiff of c')
    expect(markup).not.toContain('interdiff of kept')
    const fromNew = draw(comparison('new', ALL_READY), choices('new', { 'c.ts': 'old' }))
    expect(articleOf(fromNew, 'b.ts')).toContain('old of b')
    const fromOld = draw(comparison('old', ALL_READY), choices('old', { 'b.ts': 'new' }))
    expect(articleOf(fromOld, 'c.ts')).toContain('new of c')
  })

  it('draws an unchanged file set to a view that changes it with its diff there, in its place in the fold', () => {
    const markup = draw(comparison('interdiff', ALL_READY), choices('interdiff', { 'same.ts': 'old' }))
    expect(articleOf(foldOf(markup), 'same.ts')).toContain('old of same')
  })

  it('says in one line, and with no diff, that a view does not touch a file it has no row for', () => {
    const markup = draw(comparison('interdiff', ALL_READY), choices('interdiff', { 'only-new.ts': 'old' }))
    const row = articleOf(markup, 'only-new.ts')
    expect(row).toContain(`<p class="dim">${notInViewText('old', WHOLE)}</p>`)
    expect(row).not.toContain('status-tag')
    expect(row).not.toContain('hunk')
  })

  it('says on the row, with the spinner, that a view is on its way, and with Retry that it stopped or was refused; a page-wide notice falsifies it', () => {
    const refusal = { kind: 'tree-unknown', at: 'h1', commit: FOUR.h1, dir: 'src', why: 'missing' } as const
    const states: readonly [OtherView | null, string][] = [
      [null, rowLoadingText('old', WHOLE)],
      [{ four: null, result: { state: 'pending' }, full: {} }, rowLoadingText('old', WHOLE)],
      [{ four: FOURS.old, result: { state: 'loading', listings: 1, partial: null }, full: {} }, rowLoadingText('old', WHOLE)],
      [{ four: FOURS.old, result: { state: 'failed', failure: { kind: 'network' }, retryAt: null, partial: null }, full: {} }, NOT_LOADED],
      [{ four: FOURS.old, result: { state: 'refused', refusal }, full: {} }, refusalText(refusal, { ...WHOLE, own: 'old' })],
    ]
    const plain = draw(comparison('interdiff'))
    for (const [old, line] of states) {
      const view = comparison('interdiff', { old })
      const markup = draw(view, choices('interdiff', { 'kept.ts': 'old' }))
      const row = articleOf(markup, 'kept.ts')
      expect(row, line).toContain(escaped(line))
      expect(row.includes(SPINNER), line).toBe(line === rowLoadingText('old', WHOLE))
      const retry = line === rowLoadingText('old', WHOLE) ? 0 : 1
      expect(occurrences(row, 'class="failure-retry"'), line).toBe(retry)
      // Every other row, and everything around the rows, is as it is with no row flipped.
      expect(markup.replace(row, ''), line).toBe(plain.replace(articleOf(plain, 'kept.ts'), ''))
    }
  })

  it('waits for the interdiff to find a file of one own diff in the other, and says so on the row', () => {
    const markup = draw(comparison('new', { old: ready('old') }), choices('new', { 'c.ts': 'old' }))
    const row = articleOf(markup, 'c.ts')
    expect(row).toContain(SPINNER)
    expect(row).toContain(escaped(rowLoadingText('interdiff', WHOLE)))
    expect(row).not.toContain('old of b')
  })

  it('changes nothing on the page but what is under the row flipped: no other row, the picker, the summary or the switch on the title line', () => {
    const plain = draw(comparison('interdiff', ALL_READY))
    for (const row of INTERDIFF) {
      for (const view of ['new', 'old'] as const) {
        const markup = draw(comparison('interdiff', ALL_READY), choices('interdiff', { [row.key]: view }))
        const before = articleOf(plain, row.path)
        const after = articles(markup).find((article) => !articles(plain).includes(article))
        expect(after, `${row.key} ${view}`).toBeDefined()
        expect(markup.replace(after ?? '', ''), `${row.key} ${view}`).toBe(plain.replace(before, ''))
      }
    }
  })
})

describe('a row set to a view on its way', () => {
  const kept = (set: ViewName, prior: ViewName): RowChoices => ({ ...choices('interdiff'), overrides: { 'kept.ts': { view: set, prior } } })
  const loading: OtherView = { four: FOURS.old, result: { state: 'loading', listings: 1, partial: null }, full: {} }
  const button = (name: ViewName, state: 'pressed' | 'busy') =>
    state === 'pressed'
      ? `aria-pressed="true" title="${escaped(viewTitle(name, WHOLE))}">${viewText(name)}</button>`
      : `aria-pressed="false" aria-busy="true" title="${escaped(viewTitle(name, WHOLE))}">${viewText(name)}</button>`

  it("keeps the diff it drew at the press under that view's pressed button, and marks the button of the view it waits for busy, with nothing beside its word; the loading line in its place falsifies it", () => {
    const states: readonly (OtherView | null)[] = [null, { four: null, result: { state: 'pending' }, full: {} }, loading]
    // The last: a row set to "new", a view that is not the default, and then to "old".
    const cases: readonly (readonly [Partial<NamedView['views']>, ViewName, string])[] = [
      ...states.map((old) => [{ old }, 'interdiff', old?.result.state ?? 'not asked'] as const),
      [{ new: ready('new'), old: loading }, 'new', 'from new'],
    ]
    for (const [others, prior, state] of cases) {
      const row = articleOf(draw(comparison('interdiff', others), kept('old', prior)), 'kept.ts')
      expect(row, state).toContain(`${prior} of kept`)
      expect(row, state).not.toContain(escaped(rowLoadingText('old', WHOLE)))
      expect(row, state).toContain(button(prior, 'pressed'))
      expect(row, state).toContain(button('old', 'busy'))
      expect(row, state).not.toContain(SPINNER)
    }
  })

  it('draws the row of the view it is set to once that is there, with no button busy', () => {
    const row = articleOf(draw(comparison('interdiff', { old: ready('old') }), kept('old', 'interdiff')), 'kept.ts')
    expect(row).toContain('old of kept')
    expect(row).not.toContain('interdiff of kept')
    expect(row).toContain(button('old', 'pressed'))
    expect(row).not.toContain('aria-busy')
  })

  it('says with Retry that the view stopped, in place of the diff it kept', () => {
    const failed: OtherView = { four: FOURS.old, result: { state: 'failed', failure: { kind: 'network' }, retryAt: null, partial: null }, full: {} }
    const row = articleOf(draw(comparison('interdiff', { old: failed }), kept('old', 'interdiff')), 'kept.ts')
    expect(row).toContain(NOT_LOADED)
    expect(occurrences(row, 'class="failure-retry"')).toBe(1)
    expect(row).not.toContain('interdiff of kept')
    expect(row).not.toContain(SPINNER)
  })

  it('keeps a diff and nothing else: a row that said its view does not touch the file says that the next one is loading', () => {
    const stored = { ...choices('interdiff'), overrides: { 'only-new.ts': { view: 'new', prior: 'old' } } } as const
    const row = articleOf(draw(comparison('interdiff', { old: ready('old') }), stored), 'only-new.ts')
    expect(row).toContain(escaped(rowLoadingText('new', WHOLE)))
    expect(row).not.toContain(escaped(notInViewText('old', WHOLE)))
  })

  it('hands a press on its switch on with the view it draws, so a press while it waits keeps the same diff', () => {
    const calls = newCalls()
    const view = comparison('interdiff', { old: loading })
    const section = treeOf(ComparisonSectionBody, props(view, kept('old', 'interdiff'), calls))
    const [result] = elementsOf(section).filter((element) => (element.type as { name?: string }).name === 'Result')
    const [list] = elementsOf(treeOf(result.type, result.props)).filter((element) => element.type === FileList)
    const [row] = elementsOf(treeOf(list.type, list.props)).filter(
      (element) => (element.type as { name?: string }).name === 'ListRow' && (element.props as unknown as { entry: Entry }).entry.planned.path === 'kept.ts',
    )
    const drawn = elementsOf(treeOf(row.type, row.props))[0].props as unknown as { control: { props: { onFlip: (view: ViewName) => void } } }
    drawn.control.props.onFlip('new')
    expect(calls.stored).toEqual([{ ...choices('interdiff'), overrides: { 'kept.ts': { view: 'new', prior: 'interdiff' } } }])
  })
})

describe('a press on a row', () => {
  const kept = entryOf(INTERDIFF[1])

  it('sets the row to its view and asks for that view when it is not there; a view that is there is not asked for again', () => {
    const calls = newCalls()
    rowViewsOf(comparison('interdiff'), null, calls).onFlip(kept, 'old', 'interdiff')
    expect(calls.stored).toEqual([{ ...choices('interdiff'), overrides: { 'kept.ts': { view: 'old', prior: 'interdiff' } } }])
    expect(calls.loaded).toEqual(['old'])
    const again = newCalls()
    rowViewsOf(comparison('interdiff', { old: ready('old') }), null, again).onFlip(kept, 'old', 'interdiff')
    expect(again.loaded).toEqual([])
    expect(again.selected).toEqual([])
  })

  it('also asks for the interdiff when the row goes from one own diff to the other and the interdiff is not there', () => {
    const calls = newCalls()
    rowViewsOf(comparison('new'), null, calls).onFlip(entryOf(NEW[1]), 'old', 'new')
    expect(calls.loaded).toEqual(['old', 'interdiff'])
  })

  it('keeps what a press opens under the row of the list and the view it draws, and asks for the row drawn in full only when told to', () => {
    const open = { above: 0, below: 0, gaps: [1] }
    const calls = newCalls()
    const rows = rowViewsOf(comparison('interdiff'), null, calls)
    rows.onOpen(kept, 'old', 'old of kept', 'delta', open, true)
    rows.onOpen(kept, 'old', 'old of kept', 'b2', open, false)
    expect(calls.stored.map((stored) => stored.opened)).toEqual([
      { 'kept.ts': { view: 'old', parts: { delta: open } } },
      { 'kept.ts': { view: 'old', parts: { b2: open } } },
    ])
    expect(calls.full).toEqual(['old old of kept'])
  })

  it('makes the row follow the default again when the default view is pressed on it, and asks for nothing', () => {
    const calls = newCalls()
    rowViewsOf(comparison('interdiff'), choices('interdiff', { 'kept.ts': 'old' }), calls).onFlip(kept, 'interdiff', 'old')
    expect(calls.stored).toEqual([choices('interdiff')])
    expect(calls.loaded).toEqual([])
  })
})

describe('the default and the pick', () => {
  /// What the switch on the title line hands on a press of `name`.
  function pressDefault(view: NamedView, stored: RowChoices | null, name: ViewName, calls: Calls): void {
    const section = treeOf(ComparisonSectionBody, props(view, stored, calls))
    const [viewSwitch] = elementsOf(section).filter((element) => (element.type as { name?: string }).name === 'ViewSwitch')
    ;(viewSwitch.props as unknown as { onSelectView: (view: ViewName) => void }).onSelectView(name)
  }

  it('ends every override and everything opened when a view is pressed on the title line, the one shown among them, and hands the press on', () => {
    const flippedRows = { ...choices('interdiff', { 'kept.ts': 'old', 'c.ts': 'new' }), opened: { 'b.ts': { view: 'interdiff', parts: { delta: CLOSED } } } } as const
    for (const name of VIEW_NAMES) {
      const calls = newCalls()
      pressDefault(comparison('interdiff', ALL_READY), flippedRows, name, calls)
      expect(calls.stored, name).toEqual([choices(name)])
      expect(calls.selected, name).toEqual([name])
    }
  })

  it('ends the overrides of one default under another, however the default changed (Back, Forward)', () => {
    const markup = draw(comparison('new', ALL_READY), choices('interdiff', { 'kept.ts': 'old' }))
    expect(markup).toContain('new of kept')
    expect(markup).not.toContain('old of kept')
  })

  it('keeps no choice under other sides: another commit compared alone starts with every row at the default', () => {
    const focused = { ...comparison('interdiff', ALL_READY), sides: 'other sides' }
    expect(draw(focused, choices('interdiff', { 'kept.ts': 'old' }))).not.toContain('old of kept')
  })

  it('keeps the picked file across default views, found by the rule of the same file: c.ts picked in the interdiff is b.ts under "old"', () => {
    const calls = newCalls()
    rowViewsOf(comparison('interdiff', ALL_READY), null, calls).onPick(entryOf(INTERDIFF[0]))
    const [picked] = calls.stored
    expect(picked.picked).toEqual(sidesOf('interdiff', entryOf(INTERDIFF[0])))
    for (const [view, path, text] of [['interdiff', 'c.ts', 'interdiff of c'], ['new', 'c.ts', 'new of c'], ['old', 'b.ts', 'old of b']] as const) {
      const markup = draw(comparison(view, ALL_READY), { ...picked, view })
      expect(articles(markup).filter((article) => !article.includes('data-status="identical"')), view).toEqual([articleOf(markup, path)])
      expect(markup, view).toContain(text)
      expect(markup, view).toContain(`aria-pressed="true" data-status="changed"><span class="file-entry-path">${path}</span>`)
    }
  })

  it('learns the other side of a file picked in an own diff when the title line is pressed, or asks for the interdiff to learn it', () => {
    const picked = choices('new', {}, sidesOf('new', entryOf(NEW[0])))
    const seen = newCalls()
    pressDefault(comparison('new', { interdiff: ready('interdiff') }), picked, 'old', seen)
    expect(seen.stored[0].picked?.old).toEqual({ base: 'a.ts', head: 'b.ts' })
    expect(seen.loaded).toEqual([])
    const unseen = newCalls()
    pressDefault(comparison('new'), picked, 'old', unseen)
    expect(unseen.loaded).toEqual(['interdiff'])
    // Until it comes, the picked file says on its own row that it waits for it.
    const waiting = draw(comparison('old'), { ...picked, view: 'old' })
    expect(articleOf(waiting, 'c.ts')).toContain(escaped(rowLoadingText('interdiff', WHOLE)))
  })

  it('draws a picked file that is unchanged in the default as its row, out of the fold, and offers it in the picker', () => {
    const picked = choices('interdiff', {}, sidesOf('new', entryOf(NEW[3])))
    const markup = draw(comparison('interdiff', ALL_READY), picked)
    // The summary still counts it: the list is the default's.
    expect(markup).toContain('aria-expanded="false">1 unchanged</button>')
    expect(foldOf(markup)).not.toContain('<article')
    const row = articleOf(markup, 'same.ts')
    expect(row).toContain('data-status="identical"')
    expect(markup).toContain(`aria-pressed="true" data-status="identical"><span class="file-entry-path">same.ts</span>`)
  })

  it('shows every file when the picked one is not in the default view', () => {
    const picked = choices('new', {}, sidesOf('new', entryOf(NEW[2])))
    const markup = draw(comparison('old', ALL_READY), { ...picked, view: 'old' })
    expect(markup).toContain('aria-pressed="true">all files</button>')
    expect(articles(markup)).toHaveLength(OLD.length)
  })
})

describe('the interdiff mark', () => {
  const MARK = 'class="interdiff-mark"'
  const markedRows = (markup: string) => articles(markup).filter((article) => article.includes(MARK)).map((article) => /<a class="file-path[^"]*"[^>]*>([^<]*)<\/a>/.exec(article)?.[1])
  const markedEntries = (markup: string) =>
    [...markup.matchAll(/<button type="button" class="file-entry[^"]*"[^>]*><span class="file-entry-path">([^<]*)<\/span>([\s\S]*?)<\/button>/g)]
      .filter(([, , rest]) => rest.includes(MARK))
      .map(([, path]) => path)
  const markedButton = (markup: string) => /class="view-choice"[^>]*>interdiff<span class="interdiff-mark"/.test(markup)

  it('marks every file that is not identical in the interdiff, on its row and in the picker, and the interdiff button, wherever another view is drawn; an unchanged file marked, or a mark in the interdiff, falsifies it', () => {
    for (const [view, files] of [['new', ['c.ts', 'kept.ts', 'only-new.ts']], ['old', ['b.ts', 'kept.ts']]] as const) {
      const markup = draw(comparison(view, ALL_READY), choices(view))
      expect(markedRows(markup), view).toEqual(files)
      expect(markedEntries(markup), view).toEqual(files)
      expect(markedButton(markup), view).toBe(true)
    }
    const plain = draw(comparison('interdiff', ALL_READY), choices('interdiff'))
    expect([markedRows(plain), markedEntries(plain), markedButton(plain)]).toEqual([[], [], false])
    // A row flipped away from the interdiff is marked, and nothing else.
    const flipped = draw(comparison('interdiff', ALL_READY), choices('interdiff', { 'kept.ts': 'new' }))
    expect([markedRows(flipped), markedEntries(flipped), markedButton(flipped)]).toEqual([['kept.ts'], [], false])
  })

  it('marks nothing until the interdiff is there, and nothing when it is identical throughout', () => {
    const waiting = draw(comparison('new', { old: ready('old') }), choices('new'))
    expect([markedRows(waiting), markedEntries(waiting), markedButton(waiting)]).toEqual([[], [], false])
    const same: OtherView = { four: FOUR, result: { state: 'ready', comparison: comparisonOf(INTERDIFF.map((row) => rowAt(rowOf('identical', row.path), row.paths)), FOUR) }, full: {} }
    const pure = draw(comparison('new', { interdiff: same, old: ready('old') }), choices('new'))
    expect([markedRows(pure), markedEntries(pure), markedButton(pure)]).toEqual([[], [], false])
  })
})
