import type { CommitRole, RenameHints, RowLabel, RowPaths, RowSlots } from './types.ts'
import type { TouchedPath } from './walk.ts'
import { sameSlot } from './entries.ts'

/// One file of the comparison before any content is read: where it stands in
/// the four trees, and what the paths alone say about it.
export interface RowIdentity {
  readonly key: string
  readonly path: string
  readonly paths: RowPaths
  readonly slots: RowSlots
  /// `renamed` or `moved`, or nothing.
  readonly labels: readonly RowLabel[]
}

/// Which one version alone changed the file, if one did: see the labels
/// 'only-new' and 'only-old'. A version changed it when its head holds
/// another entry than its base, or holds it at another path.
export function sideLabels(row: RowIdentity): RowLabel[] {
  const { o, a, u, n } = row.slots
  const { base, upstream, old, new: next } = row.paths
  const byOld = !sameSlot(o, a) || old !== base
  const byNew = !sameSlot(u, n) || next !== upstream
  if (!byOld && byNew && u !== null) return [{ kind: 'only-new' }]
  if (byOld && !byNew && n !== null) return [{ kind: 'only-old' }]
  return []
}

/// The rename hints of the three sides: V1 (B1 to H1), V2 (B2 to H2) and
/// upstream (B1 to B2).
export interface SideHints {
  readonly old: RenameHints
  readonly new: RenameHints
  readonly upstream: RenameHints
}

/// What `formRows` returns.
export interface FormedRows {
  /// Sorted by `path`, then by `key`.
  readonly rows: RowIdentity[]
  /// False when either version's hints were incomplete; no rename from a version's list is then followed.
  readonly renamesFollowed: boolean
  /// False when upstream's hints were incomplete; no file is then followed to another path in B2.
  readonly upstreamRenamesFollowed: boolean
}

const byText = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0)

type Heads = [old: string | null, next: string | null]

const OWN = 0
const BORROWED = 1
const IN_PLACE = 2

/// Rows by file identity. A row is one file, read at one path in each tree:
/// `base` in B1, the path upstream gave it in B2, and each version's head
/// path. Every entry of every touched path lands in exactly one row.
///
/// A hint `p <- q` of a side counts only if that side's two trees show the
/// rename: `q` is in the first and not in the second, and `p` is in the
/// second and not in the first. A side without a hint for `p` borrows
/// another side's where its own trees show the same rename.
///
/// V1 and upstream are the two sides of the merge, so a rename by one of
/// them must also land where the other holds no other file. Otherwise the
/// expected head would hold two files at `p`; the rename is not followed, and
/// the row at `p` reads all four trees there: both sides added a file.
///
/// A path of H2 that has no base in V2 joins the row that holds the same
/// path in H1: the expected head's file at that path is V1's.
///
/// Claims on a row go in this order, each in path order: own hints, borrowed
/// ones, paths in place, then H2's paths without a base. A second path that
/// names a row already taken in its version is a file of its own with no base.
export function formRows(touched: readonly TouchedPath[], renames: SideHints): FormedRows {
  const renamesFollowed = renames.old.complete && renames.new.complete
  const upstreamRenamesFollowed = renames.upstream.complete
  const ordered = [...touched].sort((x, y) => byText(x.path, y.path))
  const byPath = new Map(ordered.map((t) => [t.path, t]))

  // A source the walk did not read has unknown entries, so its hint shows nothing.
  const shows = (from: CommitRole, to: CommitRole, source: string | undefined, target: TouchedPath): source is string => {
    const s = source === undefined ? undefined : byPath.get(source)
    return s !== undefined && s.slots[from] !== null && s.slots[to] === null && target.slots[to] !== null && target.slots[from] === null
  }

  // Upstream's renames: B1 path <-> B2 path of each file it moved.
  const toB2 = new Map<string, string>()
  const toB1 = new Map<string, string>()
  const inB2 = (base: string) => toB2.get(base) ?? base
  const inB1 = (path: string) => toB1.get(path) ?? path
  if (upstreamRenamesFollowed) {
    for (const t of ordered) {
      const source = renames.upstream.previous.get(t.path)
      if (!shows('b1', 'b2', source, t) || toB2.has(source)) continue
      // H1's file at the target must be this file, moved there by V1 as well.
      if (t.slots.h1 !== null && !shows('b1', 'h1', source, t)) continue
      toB2.set(source, t.path)
      toB1.set(t.path, source)
    }
  }

  const based = new Map<string, Heads>()
  const baseless = new Map<string, Heads>()
  const claim = (version: 0 | 1, base: string, path: string): Heads => {
    let heads = based.get(base)
    if (!heads) based.set(base, (heads = [null, null]))
    if (heads[version] !== null) {
      heads = baseless.get(path)
      if (!heads) baseless.set(path, (heads = [null, null]))
    }
    heads[version] = path
    return heads
  }
  type Origin = { readonly base: string; readonly rank: number }
  const claimInOrder = (version: 0 | 1, origins: readonly (Origin | null)[], claimed: (path: string, heads: Heads) => void) => {
    for (const rank of [OWN, BORROWED, IN_PLACE]) {
      for (const [index, t] of ordered.entries()) {
        const from = origins[index]
        if (from !== null && from.rank === rank) claimed(t.path, claim(version, from.base, t.path))
      }
    }
  }

  const oldHint = (path: string) => (renamesFollowed ? renames.old.previous.get(path) : undefined)
  const newHint = (path: string) => (renamesFollowed ? renames.new.previous.get(path) : undefined)

  const oldOrigin = (t: TouchedPath): Origin | null => {
    if (t.slots.h1 === null) return null
    if (t.slots.b1 === null) {
      const lent = newHint(t.path)
      const hints = [oldHint(t.path), lent === undefined ? undefined : inB1(lent), toB1.get(t.path)]
      for (const [index, source] of hints.entries()) {
        // B2's file at the target, if any, must be this file, moved there by upstream as well.
        const free = t.slots.b2 === null || toB1.get(t.path) === source
        if (free && shows('b1', 'h1', source, t)) return { base: source, rank: index === 0 ? OWN : BORROWED }
      }
    }
    return { base: t.path, rank: IN_PLACE }
  }
  const rowOfOld = new Map<string, Heads>()
  claimInOrder(0, ordered.map(oldOrigin), (path, heads) => rowOfOld.set(path, heads))

  const newOrigin = (t: TouchedPath): Origin | null => {
    if (t.slots.h2 === null) return null
    if (t.slots.b2 !== null) return { base: inB1(t.path), rank: IN_PLACE }
    const lent = oldHint(t.path)
    const hints = [newHint(t.path), lent === undefined ? undefined : inB2(lent)]
    for (const [index, source] of hints.entries()) {
      if (shows('b2', 'h2', source, t)) return { base: inB1(source), rank: index === 0 ? OWN : BORROWED }
    }
    return null
  }
  const newOrigins = ordered.map(newOrigin)
  claimInOrder(1, newOrigins, () => {})
  // What is left of H2 has no base in V2.
  for (const [index, t] of ordered.entries()) {
    if (t.slots.h2 === null || newOrigins[index] !== null) continue
    const heads = rowOfOld.get(t.path)
    if (heads && heads[1] === null) heads[1] = t.path
    else claim(1, t.path, t.path)
  }

  for (const t of ordered) {
    if (t.slots.b1 !== null && !based.has(t.path)) based.set(t.path, [null, null])
    if (t.slots.b2 !== null && !based.has(inB1(t.path))) based.set(inB1(t.path), [null, null])
  }

  const slotAt = (path: string | null, role: CommitRole) => (path === null ? null : (byPath.get(path)?.slots[role] ?? null))
  const row = (key: string, base: string | null, [old, next]: Heads, path: string): RowIdentity => {
    const upstream = base === null ? null : inB2(base)
    // Where the expected head holds the file: V1's path if V1 moved it, else upstream's.
    const expected = old !== null && old !== base ? old : upstream
    const labels: RowLabel[] = []
    if (old !== null && next !== null && next !== expected) labels.push({ kind: 'moved', base, old, new: next })
    else if (base !== null && path !== base) labels.push({ kind: 'renamed', from: base })
    return {
      key,
      path,
      paths: { base, upstream, old, new: next },
      slots: { o: slotAt(base, 'b1'), a: slotAt(old, 'h1'), u: slotAt(upstream, 'b2'), n: slotAt(next, 'h2') },
      labels,
    }
  }
  const rows = [
    ...[...based].map(([base, heads]) => row(base, base, heads, heads[1] ?? heads[0] ?? base)),
    ...[...baseless].map(([path, heads]) => row(`\u0000${path}`, null, heads, path)),
  ]
  rows.sort((x, y) => byText(x.path, y.path) || byText(x.key, y.key))
  return { rows, renamesFollowed, upstreamRenamesFollowed }
}
