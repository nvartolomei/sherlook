/// Test support for the comparison components: hand-made rows, deltas and
/// views, and a seeded generator. Nothing in the app imports this file.

import type {
  AddedLine,
  CommitInfo,
  CommitPairing,
  CommitRole,
  CommitSha,
  Comparison,
  ConflictItem,
  ContextLine,
  Delta,
  DiffLine,
  Fallback,
  NotComparedReason,
  Region,
  RemovedLine,
  Row,
  RowLabel,
  RowPaths,
  RowStatus,
  Summary,
} from '../../core/types.ts'
import type { ReactNode } from 'react'
import type { CandidateTip } from '../../history/types.ts'
import { PR, oid, sha } from '../test-support.ts'
import type { ComparisonView, ResultView, VersionView, ViewName } from '../types.ts'
import type { RowViews } from './FileList.tsx'
import { WHOLE } from './format.ts'

export type Four = Readonly<Record<CommitRole, CommitSha>>
export type NamedView = Extract<ComparisonView, { kind: 'named' }>

export { PR, oid, sha }
export const FOUR: Four = { b1: sha('1'), h1: sha('2'), b2: sha('3'), h2: sha('4') }
const NO_SLOTS = { o: null, a: null, u: null, n: null }

/// What an attacker would put in a path, a message or a line.
export const HOSTILE = '<img src=x onerror=alert(1)>'
export const HOSTILE_ESCAPED = '&lt;img src=x onerror=alert(1)&gt;'

export function context(text: string, left: number, right: number, leftAt: CommitRole = 'h1'): ContextLine {
  return { op: 'context', text, left: { at: leftAt, line: left }, right: { at: 'h2', line: right } }
}

export function removed(text: string, line: number, extra: Partial<RemovedLine> = {}): RemovedLine {
  return { op: 'removed', text, left: { at: 'h1', line }, conflict: null, endingOnly: false, ...extra }
}

export function added(text: string, line: number, extra: Partial<AddedLine> = {}): AddedLine {
  return { op: 'added', text, right: { at: 'h2', line }, conflict: null, endingOnly: false, origin: 'new', ...extra }
}

/// A 'lines' delta over the given hunks, with the counts its lines imply. The
/// right file ends with the last hunk; spread `rightEnd` over it for a longer one.
export function linesDelta(...hunks: readonly (readonly DiffLine[])[]): Extract<Delta, { kind: 'lines' }> {
  const all = hunks.flat()
  return {
    kind: 'lines',
    hunks: hunks.map((lines) => ({ lines })),
    added: all.filter((line) => line.op === 'added').length,
    addedFromUpstream: all.filter((line) => line.op === 'added' && line.origin === 'upstream').length,
    removed: all.filter((line) => line.op === 'removed').length,
    rightEnd: Math.max(0, ...all.map((line) => (line.op === 'removed' ? 0 : line.right.line))),
  }
}

function common(path: string, key: string, labels: readonly RowLabel[]) {
  return { key, path, paths: { base: path, upstream: path, old: path, new: path }, slots: NO_SLOTS, labels }
}

/// `row` with these paths, the path it prints, and a file in each slot whose path is not null.
export function rowAt(row: Row, paths: RowPaths): Row {
  const file = (path: string | null) => (path === null ? null : { type: 'blob' as const, mode: 0o100644, oid: oid('f') })
  return {
    ...row,
    path: paths.new ?? paths.old ?? paths.base ?? row.path,
    paths,
    slots: { o: file(paths.base), a: file(paths.old), u: file(paths.upstream), n: file(paths.new) },
  }
}

/// The paths of a file that is at `path` in all four commits.
export function samePaths(path: string): RowPaths {
  return { base: path, upstream: path, old: path, new: path }
}

export function identicalRow(path: string, key = path): Row {
  return { ...common(path, key, []), status: 'identical', by: 'entry' }
}

export function changedRow(path: string, delta: Delta, labels: readonly RowLabel[] = [], key = path): Row {
  return { ...common(path, key, labels), status: 'changed', delta }
}

export function conflictRow(path: string, delta: Delta, conflicts: readonly ConflictItem[], key = path): Row {
  const [first, ...rest] = conflicts
  return { ...common(path, key, []), status: 'conflict', delta, conflicts: [first, ...rest] }
}

export function notComparedRow(
  path: string,
  reason: NotComparedReason,
  fallbacks: readonly Fallback[] = [],
  key = path,
): Row {
  return { ...common(path, key, []), status: 'not-compared', reason, fallbacks }
}

export function region(start: number, ...lines: readonly string[]): Region {
  return { kind: 'lines', start, lines }
}

/// A line-scope conflict: V1 wrote "v1 text", upstream "upstream text", V2 "v2 text".
export function conflictItem(extra: Partial<ConflictItem> = {}): ConflictItem {
  const at = (role: CommitRole, line: number) => ({ at: role, line })
  const change = (from: CommitRole, to: CommitRole, was: string, now: string): Delta => ({
    kind: 'lines',
    hunks: [
      {
        lines: [
          { op: 'removed', text: was, left: at(from, 5), conflict: null, endingOnly: false },
          { op: 'added', text: now, right: at(to, 5), conflict: null, endingOnly: false, origin: 'new' },
        ],
      },
    ],
    added: 1,
    addedFromUpstream: 0,
    removed: 1,
    rightEnd: 5,
  })
  return {
    scope: 'lines',
    v1: region(5, 'v1 text\n'),
    base: region(5, 'base text\n'),
    upstream: region(5, 'upstream text\n'),
    v2: region(5, 'v2 text\n'),
    upstreamChange: change('b1', 'b2', 'base text\n', 'upstream text\n'),
    v1Change: change('b1', 'h1', 'base text\n', 'v1 text\n'),
    v2Change: change('b2', 'h2', 'upstream text\n', 'v2 text\n'),
    resolution: 'other',
    ...extra,
  } as ConflictItem
}

/// The summary the rows imply, as the core would compute it.
export function summaryOf(rows: readonly Row[]): Summary {
  const counts: Record<RowStatus, number> = { identical: 0, changed: 0, conflict: 0, 'not-compared': 0 }
  let addedLines = 0
  let fromUpstream = 0
  let removedLines = 0
  for (const row of rows) {
    counts[row.status] += 1
    if ((row.status === 'changed' || row.status === 'conflict') && row.delta.kind === 'lines') {
      addedLines += row.delta.added
      fromUpstream += row.delta.addedFromUpstream
      removedLines += row.delta.removed
    }
  }
  const verdict =
    counts.changed > 0 || counts.conflict > 0 ? 'differs' : counts['not-compared'] > 0 ? 'equal-where-compared' : 'equal'
  return { rows: rows.length, counts, added: addedLines, addedFromUpstream: fromUpstream, removed: removedLines, verdict }
}

export function comparisonOf(rows: readonly Row[], four: Four = FOUR): Comparison {
  return { commits: four, renamesFollowed: true, upstreamRenamesFollowed: true, rows, summary: summaryOf(rows) }
}

export function based(base: CommitSha, head: CommitSha): VersionView {
  const tip: CandidateTip = { sha: base, source: 'pr-base' } as CandidateTip
  return { state: 'based', version: { base, head }, tip, ownCommits: 2, behind: 3 }
}

/// The three views in the order the switch offers them.
export const VIEW_NAMES: readonly ViewName[] = ['interdiff', 'new', 'old']

/// `ComparisonView.view`: the diff shown, among those that can be chosen (all three unless given).
export function shownView(shown: ViewName, available: readonly ViewName[] = VIEW_NAMES): NamedView['view'] {
  return { shown, available }
}

/// The four commits of a side's own diff: the empty version at `base` against the side.
export function ownFour(base: CommitSha, head: CommitSha): Four {
  return { b1: base, h1: base, b2: base, h2: head }
}

/// `ComparisonView.views` with the view shown holding `four` and `result`, and no other asked for.
export function viewsOf(shown: ViewName, four: Four | null, result: ResultView, others: Partial<NamedView['views']> = {}): NamedView['views'] {
  return { interdiff: null, new: null, old: null, ...others, [shown]: { four, result, full: {} } }
}

/// A named view of H1 against H2 with both versions based, holding `result`:
/// the interdiff of the whole versions, with every view available. Unless
/// `extra` gives `views`, the view shown is the only one there.
export function namedView(result: ResultView, extra: Partial<NamedView> = {}): NamedView {
  const shown = extra.view?.shown ?? 'interdiff'
  const four = extra.four === undefined ? FOUR : extra.four
  return {
    views: viewsOf(shown, four, extra.result ?? result),
    kind: 'named',
    key: 'key',
    sides: 'sides',
    selection: { new: { sha: FOUR.h2, row: 2 }, old: { sha: FOUR.h1, row: 1 } },
    oldChoices: [
      { sha: FOUR.h1, row: 1 },
      { sha: sha('9'), row: 0 },
    ],
    old: based(FOUR.b1, FOUR.h1),
    new: based(FOUR.b2, FOUR.h2),
    focus: null,
    view: shownView('interdiff'),
    four: FOUR,
    result,
    commits: { state: 'pending' },
    ...extra,
  }
}

/// What a list needs to draw its rows in other views: by default every view
/// available, none but the list's own there, no choice made, and presses that do nothing.
export function rowViews(extra: Partial<RowViews> = {}): RowViews {
  const view = extra.view ?? 'interdiff'
  return {
    view,
    available: VIEW_NAMES,
    views: { interdiff: null, new: null, old: null },
    sides: WHOLE,
    choices: { sides: '', view, overrides: {}, opened: {}, picked: null },
    onFlip: () => {},
    onPick: () => {},
    onOpen: () => {},
    onRetry: () => {},
    ...extra,
  }
}

/// A commit of a version's own commits, with the SHA and tree of `digit`.
export function commitInfo(digit: string, message: string, parent?: string): CommitInfo {
  return {
    sha: sha(digit),
    message,
    authorName: 'A',
    authorEmail: 'a@example.com',
    authorDate: '2026-01-01T00:00:00Z',
    tree: oid(digit),
    parents: parent === undefined ? [] : [sha(parent)],
  }
}

type Paired = Extract<CommitPairing, { kind: 'paired' }>

/// A line of the commit list that has both commits; nothing else is said
/// of it unless `extra` says so.
export function pairedLine(old: CommitInfo, next: CommitInfo, extra: Partial<Paired> = {}): Paired {
  return { kind: 'paired', old, new: next, reworded: false, reordered: false, sameTree: false, messageDiff: [], ...extra }
}

/// A seeded generator (mulberry32): the same seed gives the same sequence.
export function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

const STATUSES: readonly RowStatus[] = ['identical', 'changed', 'conflict', 'not-compared']

/// A row of the given status at `path`, small and valid.
export function rowOf(status: RowStatus, path: string, key = path): Row {
  switch (status) {
    case 'identical':
      return identicalRow(path, key)
    case 'changed':
      return changedRow(path, linesDelta([removed('old\n', 1), added('new\n', 1)]), [], key)
    case 'conflict':
      return conflictRow(path, { kind: 'none' }, [conflictItem({ resolution: 'kept-v1' })], key)
    case 'not-compared':
      return notComparedRow(path, { kind: 'binary-both-changed' }, [], key)
  }
}

/// Up to `most` rows of random statuses, drawn from `statuses`. Paths repeat
/// now and then; keys never do.
export function randomRows(next: () => number, most: number, statuses: readonly RowStatus[] = STATUSES): Row[] {
  const count = Math.floor(next() * (most + 1))
  return Array.from({ length: count }, (_, index) => {
    const status = statuses[Math.floor(next() * statuses.length)]
    const path = next() < 0.2 ? 'shared/path.ts' : `dir/file-${index}.ts`
    return rowOf(status, path, `key-${index}`)
  })
}

/// An element of the tree a component returned.
export interface TreeNode {
  readonly type: unknown
  readonly key: string | null
  readonly props: {
    readonly children?: ReactNode
    readonly className?: string
    readonly onClick?: (event: unknown) => void
  }
}

/// Every element of a tree, parents before children. Components in it are
/// listed and not rendered.
export function elementsOf(node: ReactNode): TreeNode[] {
  if (Array.isArray(node)) return node.flatMap(elementsOf)
  if (typeof node !== 'object' || node === null || !('props' in node)) return []
  const element = node as unknown as TreeNode
  return [element, ...elementsOf(element.props.children)]
}

/// What a component that uses no hook returns for `props`. `memo` keeps the
/// function it wraps as `type`, so both kinds can be called outside a render.
export function treeOf<Props>(component: unknown, props: Props): ReactNode {
  const wrapped = component as { type?: (props: Props) => ReactNode }
  const render = typeof component === 'function' ? (component as (props: Props) => ReactNode) : wrapped.type
  return render === undefined ? null : render(props)
}

/// How often `part` occurs in `text`.
export function occurrences(text: string, part: string): number {
  return text.split(part).length - 1
}

/// Text as React writes it into markup: these five characters escaped and nothing else.
export function escaped(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;')
}

/// The unchanged files' fold, from its opening tag to its closing one; '' when there is none.
export function foldOf(markup: string): string {
  const start = markup.indexOf('<div class="line-fold-content unchanged-files"')
  if (start === -1) return ''
  const tags = /<div[ >]|<\/div>/g
  tags.lastIndex = start
  let depth = 0
  for (const tag of markup.matchAll(tags)) {
    depth += tag[0] === '</div>' ? -1 : 1
    if (depth === 0) return markup.slice(start, tag.index + tag[0].length)
  }
  throw new Error('the fold is not closed')
}
