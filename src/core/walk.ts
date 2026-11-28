import { sameSlot } from './entries.ts'
import type { CommitRole, CommitSha, Entry, Refusal, Slot, TreeAnswer, TreeLookup, TreeSource } from './types.ts'

const ROLES = ['b1', 'h1', 'b2', 'h2'] as const

/// A path at which the file entry may differ between a base and its head,
/// with what each of the four trees holds there as a file. A directory at
/// the path counts as no file.
export interface TouchedPath {
  readonly path: string
  readonly slots: Readonly<Record<CommitRole, Slot>>
}

/// Why a walk has no list of paths, or the list.
export type Walk = { readonly touched: TouchedPath[] } | { readonly refusal: Refusal }

const isTree = (slot: Slot): slot is Entry => slot !== null && slot.type === 'tree'

/// What a walk does at a name: record its four entries, and list the
/// directories under it.
type Visit = (path: string, entries: readonly Slot[]) => { readonly record: boolean; readonly descend: boolean }

/// One pass over the four trees, top down, one `listTrees` call per level.
/// The first listing that is unknown ends it with a refusal.
async function pass(
  commits: Readonly<Record<CommitRole, CommitSha>>,
  trees: TreeSource,
  visit: Visit,
  onLevel: (listings: number) => void,
): Promise<TouchedPath[] | Refusal> {
  const touched: TouchedPath[] = []
  let level: { dir: string; lookups: (TreeLookup | null)[] }[] = [
    { dir: '', lookups: ROLES.map((role) => ({ commit: commits[role], dir: '' })) },
  ]

  while (level.length > 0) {
    const asked = level.flatMap(({ lookups }, directory) =>
      lookups.flatMap((lookup, role) => (lookup === null ? [] : [{ directory, role, lookup }])),
    )
    const answers = await trees.listTrees(asked.map(({ lookup }) => lookup))
    const listed: (ReadonlyMap<string, Entry> | null)[][] = level.map(() => [null, null, null, null])
    for (const [index, { directory, role, lookup }] of asked.entries()) {
      // A source that answers fewer lookups than it was asked has not answered the rest.
      const answer: TreeAnswer = answers[index] ?? { kind: 'unknown', why: 'failed' }
      if (answer.kind === 'unknown') {
        return { kind: 'tree-unknown', at: ROLES[role], commit: lookup.commit, dir: lookup.dir, why: answer.why }
      }
      listed[directory][role] = answer.entries
    }
    onLevel(asked.length)

    const next: typeof level = []
    for (const [directory, { dir }] of level.entries()) {
      const names = new Set<string>()
      for (const listing of listed[directory]) for (const name of listing?.keys() ?? []) names.add(name)
      for (const name of [...names].sort()) {
        const entries = listed[directory].map((listing) => listing?.get(name) ?? null)
        const path = dir === '' ? name : `${dir}/${name}`
        const { record, descend } = visit(path, entries)
        if (descend && entries.some(isTree)) {
          next.push({
            dir: path,
            lookups: entries.map((entry, role) => (isTree(entry) ? { commit: commits[ROLES[role]], dir: path, oid: entry.oid } : null)),
          })
        }
        const [o, a, u, n] = entries.map((entry) => (isTree(entry) ? null : entry))
        if (record && (o !== null || a !== null || u !== null || n !== null)) touched.push({ path, slots: { b1: o, h1: a, b2: u, h2: n } })
      }
    }
    level = next
  }
  return touched
}

/// Walks the four trees together. A name is skipped when neither version
/// changed it, so a directory that only upstream changed is never listed.
/// Nothing unknown is read as absent: an unknown listing ends the walk with
/// a refusal. `onLevel` receives the number of listings read so far.
///
/// `moved` gives upstream's rename hints, B2 path -> B1 path. It is asked
/// once, and only when the walk found a file in B1 that B2 lacks at its
/// path: only such a file can have been moved. Where the walk found the B1
/// path of a hint and not its B2 path, neither version touched the file at
/// its new path, and a second pass reads the four entries there: they are
/// the same file's.
export async function walkTrees(
  commits: Readonly<Record<CommitRole, CommitSha>>,
  trees: TreeSource,
  onLevel?: (listings: number) => void,
  moved: () => Promise<ReadonlyMap<string, string>> = async () => new Map(),
): Promise<Walk> {
  let listings = 0
  const count = (asked: number) => onLevel?.((listings += asked))

  const changed = await pass(commits, trees, (_path, [b1, h1, b2, h2]) => {
    const visit = !(sameSlot(b1, h1) && sameSlot(b2, h2))
    return { record: visit, descend: visit }
  }, count)
  if (!Array.isArray(changed)) return { refusal: changed }

  const found = new Set(changed.map(({ path }) => path))
  const targets = new Set<string>()
  const above = new Set<string>()
  const gone = changed.some(({ slots }) => slots.b1 !== null && slots.b2 === null)
  for (const [target, source] of gone ? await moved() : []) {
    if (!found.has(source) || found.has(target)) continue
    targets.add(target)
    for (let slash = target.indexOf('/'); slash >= 0; slash = target.indexOf('/', slash + 1)) above.add(target.slice(0, slash))
  }

  const touched = changed
  if (targets.size > 0) {
    const followed = await pass(commits, trees, (path) => ({ record: targets.has(path), descend: above.has(path) }), count)
    if (!Array.isArray(followed)) return { refusal: followed }
    touched.push(...followed)
  }
  touched.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))
  return { touched }
}
