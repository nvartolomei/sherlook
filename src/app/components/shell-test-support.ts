/// Synthetic views for the tests of the page's shell: the entry form, the
/// recent list, the history table and `App`. No node module and no vitest,
/// so the file type-checks with the app.

import type { CommitSha } from '../../core/types.ts'
import type { EpochMs, PullRequestSnapshot } from '../../github/types.ts'
import type { HeadRow, HistoryItem, HistoryNote, Separator } from '../../history/types.ts'
import type {
  ComparisonView,
  FetchState,
  HistoryRowView,
  HistoryView,
  PullView,
  Session,
  ShownHistory,
  View,
} from '../types.ts'
import { PR } from '../test-support.ts'

/// A commit id that starts with `n` in hex: `sha(0xa11ce01)` prints short as "a11ce01".
export function sha(n: number): CommitSha {
  return n.toString(16).padEnd(40, '0') as CommitSha
}

export { PR }
export const PR_URL = 'https://github.com/example/repo/pull/7'

/// 2026-03-09 14:05:00 UTC.
export const T0: EpochMs = Date.UTC(2026, 2, 9, 14, 5, 0)
export const MINUTE = 60_000

/// A token no markup may contain.
export const TOKEN = 'ghp_ThisTokenMustNotLeak0123456789'

export function snapshot(title = 'Add the thing'): PullRequestSnapshot {
  return {
    pr: PR,
    title,
    author: 'ann',
    state: 'OPEN',
    createdAt: T0,
    closedAt: null,
    mergedAt: null,
    baseRefName: 'main',
    baseRefOid: sha(0xba5e),
    headRefName: 'feature',
    headRefOid: sha(3),
    headRepository: PR.repo,
    commitCount: 1,
    events: [],
    activity: { status: 'complete', entries: [] },
    earlierTargets: [],
    fetchedAt: T0 + 60 * MINUTE,
  }
}

/// A line of a history under construction: a head, or a base event.
export type Line =
  | { readonly head: Omit<HeadRow, 'index'>; readonly enabled?: boolean; readonly isNew?: boolean; readonly isOld?: boolean }
  | { readonly separator: Separator }

export function head(
  kind: HeadRow['kind'],
  commit: CommitSha | null,
  at: EpochMs | null,
  marks: { enabled?: boolean; isNew?: boolean; isOld?: boolean } = {},
  actor: string | null = at === null ? null : 'ann',
): Line {
  return { head: { kind, sha: commit, at, actor }, ...marks }
}

/// A history as the session would show it. A head is enabled unless it says
/// otherwise or has no SHA.
export function shown(
  lines: readonly Line[],
  options: { notes?: readonly HistoryNote[]; from?: 'cache' | 'network'; title?: string } = {},
): ShownHistory {
  const rows: HeadRow[] = []
  const views: HistoryRowView[] = []
  const items: HistoryItem[] = []
  for (const line of lines) {
    if ('separator' in line) {
      items.push({ kind: 'separator', separator: line.separator })
      continue
    }
    const row: HeadRow = { index: rows.length, ...line.head }
    rows.push(row)
    items.push({ kind: 'row', row })
    views.push({
      row,
      enabled: line.enabled ?? row.sha !== null,
      isNew: line.isNew ?? false,
      isOld: line.isOld ?? false,
    })
  }
  return {
    snapshot: snapshot(options.title),
    history: { rows, items, notes: options.notes ?? [] },
    from: options.from ?? 'network',
    rows: views,
  }
}

export const DONE: FetchState = { state: 'done' }

export function pullView(history: HistoryView, comparison: ComparisonView | null = null): PullView {
  return { kind: 'pull', pr: PR, url: PR_URL, history, comparison }
}

export function view(pull: PullView, hasToken = true): View {
  return { hasToken, recent: [], pull }
}

/// A session that shows `shownView` and records the calls made to it as
/// lines such as "selectRow 2".
export function fakeSession(shownView: View, calls: string[] = []): Session {
  const note =
    (name: string) =>
    (...args: readonly unknown[]): void => {
      calls.push([name, ...args.map((arg) => String(arg))].join(' '))
    }
  return {
    subscribe: () => () => {},
    getView: () => shownView,
    openPullRequest: (text) => {
      note('openPullRequest')(text)
      return true
    },
    selectRow: note('selectRow'),
    selectOld: note('selectOld'),
    selectCommit: note('selectCommit'),
    selectView: note('selectView'),
    loadView: note('loadView'),
    loadRowInFull: note('loadRowInFull'),
    checkCommits: note('checkCommits'),
    setToken: note('setToken'),
    signOut: note('signOut'),
    retry: note('retry'),
    loadLarge: note('loadLarge'),
    dispose: note('dispose'),
  }
}
