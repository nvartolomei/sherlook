import type { CommitRole, Entry, FileKind, RowPaths, RowSlots, SideAction, Slot } from './types.ts'

const MODE_SYMLINK = 0o120000

/// Equality of what two trees hold under a name: both absent, or the same type, mode and id.
export function sameSlot(x: Slot, y: Slot): boolean {
  if (x === null || y === null) return x === y
  return x.type === y.type && x.mode === y.mode && x.oid === y.oid
}

/// What an entry is without its content.
export type Shape = Pick<Entry, 'type' | 'mode'>

/// What an entry is to a reader.
export function fileKind(entry: Shape): FileKind {
  if (entry.type === 'commit') return 'submodule'
  return entry.mode === MODE_SYMLINK ? 'symlink' : 'file'
}

function isRegularFile(slot: Slot): slot is Entry {
  return slot !== null && slot.type === 'blob' && slot.mode !== MODE_SYMLINK
}

/// How the expected head E of one row is found from its entries.
export type Plan =
  /// The entries alone give E's entry. `from` is the commit whose file holds
  /// E's blob, for line numbers: H1 whenever H1 holds that blob.
  | { readonly kind: 'settled'; readonly e: Slot; readonly from: 'h1' | 'b2' }
  /// Three regular files with three different contents: E is the merge of
  /// their lines, with this mode.
  | { readonly kind: 'merge'; readonly mode: number }
  /// V1 and upstream changed the entry in different ways and it cannot be
  /// merged by lines: E is V1's entry, and the row is a conflict.
  | { readonly kind: 'file-conflict'; readonly sides: { readonly v1: SideAction; readonly upstream: SideAction } }

function sideAction(o: Slot, x: Slot): SideAction {
  if (o === null) return 'added'
  if (x === null) return 'deleted'
  return fileKind(o) === fileKind(x) ? 'modified' : 'type-changed'
}

/// Which side moved the file, read from a row's paths. `apart` when both
/// did, to different paths.
function moves(paths: RowPaths): { readonly v1: boolean; readonly upstream: boolean; readonly apart: boolean } {
  const v1 = paths.base !== null && paths.old !== null && paths.old !== paths.base
  const upstream = paths.upstream !== paths.base
  return { v1, upstream, apart: v1 && upstream && paths.old !== paths.upstream }
}

/// The entry merge. A side that left the entry alone yields to the other;
/// two sides that agree yield that entry; `a = n` alone decides nothing, so
/// the new head's entry is not looked at. The path is part of what a side
/// leaves alone: a rename against a deletion, or two renames to different
/// paths, are changes that do not agree, and the row is a conflict. A rename
/// against an edit merges, each side keeping its part.
export function planRow({ o, a, u }: RowSlots, paths: RowPaths): Plan {
  const moved = moves(paths)
  const numberedIn = (e: Slot) => (e !== null && a !== null && e.oid === a.oid ? 'h1' : 'b2')
  if (sameSlot(a, o) && !moved.v1) return { kind: 'settled', e: u, from: numberedIn(u) }
  if ((sameSlot(u, o) && !moved.upstream) || (sameSlot(a, u) && !moved.apart)) return { kind: 'settled', e: a, from: 'h1' }
  if (!isRegularFile(o) || !isRegularFile(a) || !isRegularFile(u) || moved.apart) {
    return { kind: 'file-conflict', sides: { v1: sideAction(o, a), upstream: sideAction(o, u) } }
  }
  const mode = a.mode === o.mode ? u.mode : a.mode
  if (a.oid === o.oid) return { kind: 'settled', e: { ...u, mode }, from: numberedIn(u) }
  if (u.oid === o.oid || a.oid === u.oid) return { kind: 'settled', e: { ...a, mode }, from: 'h1' }
  return { kind: 'merge', mode }
}

/// What E is at a row, known from the entries before any content is read. Null when E has no file.
export function expectedShape(slots: RowSlots, plan: Plan): Shape | null {
  if (plan.kind === 'settled') return plan.e
  if (plan.kind === 'merge') return { type: 'blob', mode: plan.mode }
  return slots.a
}

/// A blob a row reads, with the commit whose file holds it.
export interface NeededBlob {
  readonly at: CommitRole
  readonly entry: Entry
}

/// The blobs a row reads: none when the entries settle the row,
/// E's and the new head's when they settle E, and all four otherwise.
export function blobsNeeded(slots: RowSlots, plan: Plan): NeededBlob[] {
  const blobs = (...sides: [CommitRole, Slot][]) =>
    sides.flatMap(([at, entry]) => (entry !== null && entry.type === 'blob' ? [{ at, entry }] : []))
  if (plan.kind !== 'settled') return blobs(['b1', slots.o], ['h1', slots.a], ['b2', slots.u], ['h2', slots.n])
  const { e } = plan
  const { n } = slots
  if (e?.type === 'commit' || n?.type === 'commit') return []
  if (e !== null && n !== null && e.oid === n.oid) return []
  return blobs([plan.from, e], ['h2', n])
}
