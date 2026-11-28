import { blobsNeeded, planRow } from './entries.ts'
import type { Plan } from './entries.ts'
import { computeRow } from './row.ts'
import { formRows, sideLabels } from './rows.ts'
import type { RowIdentity } from './rows.ts'
import type {
  BlobAnswer,
  BlobRequest,
  CommitRole,
  CommitSha,
  CompareInput,
  CompareObserver,
  CompareOutcome,
  Limits,
  ObjectId,
  Refusal,
  RenameHints,
  Row,
  RowStatus,
  Sources,
  Summary,
  Version,
} from './types.ts'
import { walkTrees } from './walk.ts'

/// The most distinct blobs one `getBlobs` call asks for, unless a single row needs more.
export const BATCH_BLOBS = 100

/// The empty version at `base`. Comparing against it gives the other version's plain diff.
export function emptyVersion(base: CommitSha): Version {
  return { base, head: base }
}

/// The header's numbers, from the rows alone.
export function summarize(rows: readonly Row[]): Summary {
  const counts: Record<RowStatus, number> = { identical: 0, changed: 0, conflict: 0, 'not-compared': 0 }
  let added = 0
  let addedFromUpstream = 0
  let removed = 0
  for (const row of rows) {
    counts[row.status]++
    if ((row.status === 'changed' || row.status === 'conflict') && row.delta.kind === 'lines') {
      added += row.delta.added
      addedFromUpstream += row.delta.addedFromUpstream
      removed += row.delta.removed
    }
  }
  const verdict = counts.changed + counts.conflict > 0 ? 'differs' : counts['not-compared'] > 0 ? 'equal-where-compared' : 'equal'
  return { rows: rows.length, counts, added, addedFromUpstream, removed, verdict }
}

const NO_RENAMES: ReadonlyMap<string, string> = new Map()

interface Walked {
  readonly commits: Readonly<Record<CommitRole, CommitSha>>
  readonly identities: readonly RowIdentity[]
  readonly renamesFollowed: boolean
  readonly upstreamRenamesFollowed: boolean
}

/// The trees walked and every touched file formed into a row, before any content is read.
async function walkRows(input: CompareInput, sources: Sources, observer?: CompareObserver): Promise<Walked | { readonly refusal: Refusal }> {
  const commits = { b1: input.old.base, h1: input.old.head, b2: input.new.base, h2: input.new.head }
  // Until the walk asks for upstream's hints there is no file they could move.
  let upstream: RenameHints = { complete: true, previous: NO_RENAMES }
  const walk = await walkTrees(commits, sources.trees, (listings) => observer?.walked?.(listings), async () => {
    upstream = await input.renames.upstream()
    return upstream.complete ? upstream.previous : NO_RENAMES
  })
  if ('refusal' in walk) return walk
  const renames = { old: input.renames.old, new: input.renames.new, upstream }
  const formed = formRows(walk.touched, renames)
  // With an empty version, every file would be the other version's alone.
  const sided = input.old.base !== input.old.head && input.new.base !== input.new.head
  const identities = sided ? formed.rows.map((row) => ({ ...row, labels: [...row.labels, ...sideLabels(row)] })) : formed.rows
  return { commits, identities, renamesFollowed: formed.renamesFollowed, upstreamRenamesFollowed: formed.upstreamRenamesFollowed }
}

/// The distinct blobs a row reads, each under the limit unless exempt from it.
function blobRequests(row: RowIdentity, plan: Plan, { maxBlobBytes, exempt }: Limits): BlobRequest[] {
  const oids = new Set(blobsNeeded(row.slots, plan).map(({ entry }) => entry.oid))
  return Array.from(oids, (oid) => ({ oid, maxBytes: exempt.has(oid) ? Infinity : maxBlobBytes }))
}

/// The comparison of two versions from their four trees.
/// It walks the trees, forms one row per file, settles what the entries
/// settle, and reads the rest in batches, reporting each row as soon as it is
/// computed. It resolves with rows or with a refusal, and rejects only with
/// what a source rejected with; rows reported before a rejection stay true.
export async function compare(input: CompareInput, sources: Sources, observer?: CompareObserver): Promise<CompareOutcome> {
  const walked = await walkRows(input, sources, observer)
  if ('refusal' in walked) return { kind: 'refused', refusal: walked.refusal }

  const { commits, identities, renamesFollowed, upstreamRenamesFollowed } = walked
  const plans = identities.map((row) => planRow(row.slots, row.paths))
  const requests = identities.map((row, index) => blobRequests(row, plans[index], input.limits))
  observer?.planned?.(identities.map(({ key, path, paths }) => ({ key, path, paths })))

  // A blob is held only while a row that has not been computed still needs it.
  const waiting = new Map<ObjectId, number>()
  for (const request of requests.flat()) waiting.set(request.oid, (waiting.get(request.oid) ?? 0) + 1)
  const held = new Map<ObjectId, BlobAnswer>()
  const rows: Row[] = []
  const report = (index: number) => {
    const row = computeRow(identities[index], plans[index], input.limits, held)
    rows[index] = row
    for (const { oid } of requests[index]) {
      const left = (waiting.get(oid) ?? 1) - 1
      waiting.set(oid, left)
      if (left === 0) held.delete(oid)
    }
    observer?.row?.(index, row)
  }

  for (const [index, request] of requests.entries()) if (request.length === 0) report(index)

  let batch: number[] = []
  let asking = new Map<ObjectId, BlobRequest>()
  const fetchBatch = async () => {
    if (asking.size > 0) {
      const answers = await sources.blobs.getBlobs([...asking.values()])
      for (const oid of asking.keys()) {
        const answer = answers.get(oid)
        if (answer !== undefined) held.set(oid, answer)
      }
    }
    for (const index of batch) report(index)
    batch = []
    asking = new Map()
  }
  const notYetAsked = (request: readonly BlobRequest[]) => request.filter(({ oid }) => !held.has(oid) && !asking.has(oid))
  for (const [index, request] of requests.entries()) {
    if (request.length === 0) continue
    let wanted = notYetAsked(request)
    if (batch.length > 0 && asking.size + wanted.length > BATCH_BLOBS) {
      await fetchBatch()
      wanted = notYetAsked(request)
    }
    for (const blob of wanted) asking.set(blob.oid, blob)
    batch.push(index)
  }
  await fetchBatch()

  return { kind: 'compared', comparison: { commits, renamesFollowed, upstreamRenamesFollowed, rows, summary: summarize(rows) } }
}

/// One row of the comparison again, each delta of lines in it drawn as one
/// hunk of every line. It walks the trees as `compare` does, to find the row
/// and its entries, and reads only the blobs that row reads.
export async function rowInFull(input: CompareInput, sources: Sources, key: string): Promise<Row | null> {
  const walked = await walkRows(input, sources)
  if ('refusal' in walked) return null
  const row = walked.identities.find((identity) => identity.key === key)
  if (row === undefined) return null
  const plan = planRow(row.slots, row.paths)
  const requests = blobRequests(row, plan, input.limits)
  const blobs = requests.length === 0 ? new Map<ObjectId, BlobAnswer>() : await sources.blobs.getBlobs(requests)
  return computeRow(row, plan, input.limits, blobs, Infinity)
}
