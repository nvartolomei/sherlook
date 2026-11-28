/// Which view each file of the list draws, and the same file across views.
/// Pure; the files section keeps one `RowChoices` and draws from it.
///
/// A row of one view is the same file as a row of another when, on a side
/// both views show, the two hold the same path at that side's head, or at
/// its base. 'interdiff' shows both sides, 'new' and 'old' one each, so
/// 'new' and 'old' meet only through the interdiff's row.

import type { Fallback, PlannedRow, Row, RowLabel, Slot } from '../../core/types.ts'
import type { OtherView, ResultView, ViewName } from '../types.ts'
import type { SideName } from './format.ts'

/// A row of a list: what is known once the trees are walked, and its
/// result, null until it is computed.
export interface Entry {
  readonly planned: PlannedRow
  readonly row: Row | null
}

/// Where a file stands on one side: its path at the side's base and at its
/// head, each null where the side holds no file or it is not known yet.
export interface SidePaths {
  readonly base: string | null
  readonly head: string | null
}

/// A file, by the sides it is known on.
export type FileSides = Readonly<Partial<Record<SideName, SidePaths>>>

/// The sides a view shows.
export function sidesShown(view: ViewName): readonly SideName[] {
  return view === 'interdiff' ? ['old', 'new'] : [view]
}

function held(path: string | null, slot: Slot, row: Row | null): string | null {
  return row === null || slot === null ? null : path
}

/// The file of a row of `view`. A head's path is known from the plan; a
/// base's only once the row says the base holds a file there. Under an own
/// diff b2 and h2 are the side's base and head (see `ComparisonView.four`).
export function sidesOf(view: ViewName, { planned, row }: Entry): FileSides {
  const { paths } = planned
  const slots = row?.slots
  const b2 = { base: held(paths.upstream, slots?.u ?? null, row), head: paths.new }
  if (view !== 'interdiff') return { [view]: b2 }
  return { old: { base: held(paths.base, slots?.o ?? null, row), head: paths.old }, new: b2 }
}

function holds(a: FileSides, b: FileSides, at: keyof SidePaths): boolean {
  return (['old', 'new'] as const).some((side) => {
    const path = a[side]?.[at] ?? null
    return path !== null && path === (b[side]?.[at] ?? null)
  })
}

/// Which one version alone changed the file. It says what the views of the
/// switch show, so the switch draws it, whatever view the row is in.
export function isSideLabel(label: RowLabel): boolean {
  return label.kind === 'only-new' || label.kind === 'only-old'
}

/// What a list says of a file. 'unknown' while a row that may be it has no result yet.
export type Found = { readonly kind: 'found'; readonly entry: Entry } | { readonly kind: 'absent' } | { readonly kind: 'unknown' }

/// The row of `entries`, the rows of `view`, that is `file`, by its head's
/// path first. Only sides `view` shows are read.
export function fileIn(file: FileSides, view: ViewName, entries: readonly Entry[]): Found {
  const known: FileSides = Object.fromEntries(sidesShown(view).flatMap((side) => (file[side] ? [[side, file[side]]] : [])))
  for (const at of ['head', 'base'] as const) {
    const entry = entries.find((candidate) => holds(known, sidesOf(view, candidate), at))
    if (entry !== undefined) return { kind: 'found', entry }
  }
  return entries.some(({ row }) => row === null) ? { kind: 'unknown' } : { kind: 'absent' }
}

/// The lists at hand, by view: the list shown, and each other view whose comparison is ready.
export type Lists = Readonly<Partial<Record<ViewName, readonly Entry[]>>>

/// Where a file is in `view`, or which view's list it waits for: `view`'s
/// own, or the interdiff's when `file` is known on no side `view` shows.
export type Located = Found | { readonly kind: 'waiting'; readonly view: ViewName }

/// The file in `view`, through the interdiff when the two share no side.
export function locate(file: FileSides, view: ViewName, lists: Lists): Located {
  const target = lists[view]
  if (target === undefined) return { kind: 'waiting', view }
  if (sidesShown(view).some((side) => file[side] !== undefined)) return fileIn(file, view, target)
  const bridge = lists.interdiff
  if (bridge === undefined) return { kind: 'waiting', view: 'interdiff' }
  // The interdiff has a row for every file either side touches.
  const through = fileIn(file, 'interdiff', bridge)
  return through.kind === 'found' ? fileIn(sidesOf('interdiff', through.entry), view, target) : through
}

/// `file` with every side the lists at hand know of it.
export function knownSides(file: FileSides, lists: Lists): FileSides {
  let known = file
  for (const view of ['interdiff', 'new', 'old'] as const) {
    const entries = lists[view]
    if (entries === undefined) continue
    const found = fileIn(known, view, entries)
    if (found.kind === 'found') known = merged(known, sidesOf(view, found.entry))
  }
  return known
}

function merged(a: FileSides, b: FileSides): FileSides {
  const side = (name: SideName): SidePaths | undefined => {
    const [x, y] = [a[name], b[name]]
    if (x === undefined || y === undefined) return x ?? y
    return { base: x.base ?? y.base, head: x.head ?? y.head }
  }
  const [old, next] = [side('old'), side('new')]
  return { ...(old === undefined ? {} : { old }), ...(next === undefined ? {} : { new: next }) }
}

/// A row set to another view than the default.
export interface Override {
  /// The view the row is set to.
  readonly view: ViewName
  /// The view the row drew when it was set. Its diff stays until the row of `view` is there.
  readonly prior: ViewName
}

/// One diff of a row: its own delta, or the fallback of that `from`.
export type DiffPart = 'delta' | Fallback['from']

/// The unchanged lines a reader opened in one diff: how many above its first
/// hunk and below its last, and the gaps, each by the index of the hunk after it.
export interface Opened {
  readonly above: number
  readonly below: number
  readonly gaps: readonly number[]
}

/// A diff with nothing opened.
export const CLOSED: Opened = { above: 0, below: 0, gaps: [] }

/// What a row opened in its diffs while it drew `view`.
export interface RowOpened {
  readonly view: ViewName
  readonly parts: Readonly<Partial<Record<DiffPart, Opened>>>
}

/// What the reader chose among the files of one pair of sides: the picked
/// file, the rows set to another view than the default, and what each row
/// opened in its diffs.
export interface RowChoices {
  /// `ComparisonView.sides` of the sides the choices belong to. Under other sides there is no choice.
  readonly sides: string
  /// The default the overrides were set under. Under another there is none.
  readonly view: ViewName
  /// Each row that does not follow the default, by its key in the default's list.
  readonly overrides: Readonly<Record<string, Override>>
  /// By the same key as `overrides`. A row's ends when the row is flipped.
  readonly opened: Readonly<Record<string, RowOpened>>
  /// Kept by its paths, so that it is found again in the list of another default.
  readonly picked: FileSides | null
}

/// The choices in force for `sides` under the default `view`.
export function choicesFor(state: RowChoices | null, sides: string, view: ViewName): RowChoices {
  if (state === null || state.sides !== sides) return { sides, view, overrides: {}, opened: {}, picked: null }
  return state.view === view ? state : { ...state, view, overrides: {}, opened: {} }
}

/// A press on a row's switch while the row draws `prior`: the row is set to
/// `view`, and follows the default again when that is `view`.
export function flipped(choices: RowChoices, key: string, view: ViewName, prior: ViewName): RowChoices {
  const rest = without(choices.overrides, key)
  return { ...choices, overrides: view === choices.view ? rest : { ...rest, [key]: { view, prior } }, opened: without(choices.opened, key) }
}

function without<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([other]) => other !== key))
}

const NOTHING_OPENED: RowOpened['parts'] = {}

/// What the row of `key` opened in its diffs while it draws `view`.
export function openedParts(choices: RowChoices, key: string, view: ViewName): RowOpened['parts'] {
  const row = choices.opened[key]
  return row === undefined || row.view !== view ? NOTHING_OPENED : row.parts
}

/// The choices once the row of `key`, drawing `view`, opens `open` in `part`.
export function withOpened(choices: RowChoices, key: string, view: ViewName, part: DiffPart, open: Opened): RowChoices {
  const parts = { ...openedParts(choices, key, view), [part]: open }
  return { ...choices, opened: { ...choices.opened, [key]: { view, parts } } }
}

/// The view a row of the default's list is set to.
export function viewOfRow(choices: RowChoices, key: string): ViewName {
  return choices.overrides[key]?.view ?? choices.view
}

/// The path to print for a file known only by its sides: a head's, the new one first.
export function pathOf(file: FileSides): string {
  return file.new?.head ?? file.old?.head ?? file.new?.base ?? file.old?.base ?? ''
}

/// The lists at hand: the rows of each view whose comparison is ready, and
/// `own`, the list of `view` as it stands, finished or not.
export function listsOf(views: Readonly<Record<ViewName, OtherView | null>>, view: ViewName, own: readonly Entry[]): Lists {
  const lists: Partial<Record<ViewName, readonly Entry[]>> = {}
  for (const name of ['interdiff', 'new', 'old'] as const) {
    const result = views[name]?.result
    if (result?.state === 'ready') lists[name] = result.comparison.rows.map((row) => ({ planned: row, row }))
  }
  lists[view] = own
  return lists
}

/// The rows of a result as they stand: every row once it is ready, those known so far while it runs or once it has stopped.
export function entriesOfResult(result: ResultView): readonly Entry[] {
  if (result.state === 'ready') return result.comparison.rows.map((row) => ({ planned: row, row }))
  if ((result.state === 'loading' || result.state === 'failed') && result.partial !== null) {
    const { planned, rows } = result.partial
    return planned.map((plan, index) => ({ planned: plan, row: rows[index] ?? null }))
  }
  return []
}
