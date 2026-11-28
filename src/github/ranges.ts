import type { CommitInfo, CommitSha, RenameHints } from '../core/types.ts'
import type { Shelf } from './cache.ts'
import type { Context } from './context.ts'
import { failureOf } from './errors.ts'
import { stopIfAborted } from './request.ts'
import * as need from './shape.ts'
import type { Ids } from './shape.ts'
import type { RangeAnswer, RepoRef, VersionAnswer, VersionMeta } from './types.ts'

type FoundRange = Extract<RangeAnswer, { readonly kind: 'found' }>

const COMMITS_PER_PAGE = 100
/// The most compare pages one version is read with. A version with more
/// commits of its own than these hold stands on a base far from its work;
/// its newest commits are listed and the rest are counted.
const COMMIT_PAGES = 10
/// The compare file list holds at most this many entries and is cut without a flag.
const FILE_LIST_LIMIT = 300

const NOT_FOUND = { kind: 'not-found' } as const

function rangeKey(from: CommitSha, to: CommitSha): string {
  return `${from}...${to}`
}

function rangeShelf(ids: Ids): Shelf<FoundRange> {
  return {
    kind: 'range',
    encode: ({ mergeBase, aheadBy, behindBy }) => ({ mergeBase, aheadBy, behindBy }),
    decode: (stored) => {
      const range = need.record(stored)
      return {
        kind: 'found',
        mergeBase: need.commitSha(ids, range.mergeBase),
        aheadBy: need.count(range.aheadBy),
        behindBy: need.count(range.behindBy),
      }
    },
  }
}

function storedRenames(renames: RenameHints): { readonly complete: boolean; readonly previous: [string, string][] } {
  return { complete: renames.complete, previous: [...renames.previous] }
}

function readRenames(stored: Readonly<Record<string, unknown>>): RenameHints {
  const previous = new Map<string, string>()
  for (const pair of need.list(stored.previous)) {
    const [to, from] = need.list(pair)
    previous.set(need.string(to), need.string(from))
  }
  return { complete: need.flag(stored.complete), previous }
}

const RENAMES: Shelf<RenameHints> = {
  kind: 'renames',
  encode: storedRenames,
  decode: (stored) => readRenames(need.record(stored)),
}

function metaShelf(ids: Ids): Shelf<VersionMeta> {
  return {
    kind: 'meta',
    encode: (meta) => ({
      ...storedRenames(meta.renames),
      paths: meta.paths,
      commits: meta.commits,
      olderCommits: meta.olderCommits,
    }),
    decode: (stored) => {
      const meta = need.record(stored)
      return {
        olderCommits: need.count(meta.olderCommits),
        renames: readRenames(meta),
        paths: need.list(meta.paths).map(need.string),
        commits: need.list(meta.commits).map((value): CommitInfo => {
          const commit = need.record(value)
          return {
            sha: need.commitSha(ids, commit.sha),
            message: need.string(commit.message),
            authorName: need.nullable(commit.authorName, need.string),
            authorEmail: need.nullable(commit.authorEmail, need.string),
            authorDate: need.nullable(commit.authorDate, need.string),
            tree: need.objectId(ids, commit.tree),
            parents: need.list(commit.parents).map((parent) => need.commitSha(ids, parent)),
          }
        }),
      }
    },
  }
}

function readRange(ids: Ids, body: Readonly<Record<string, unknown>>): FoundRange {
  return {
    kind: 'found',
    mergeBase: need.commitSha(ids, need.record(body.merge_base_commit).sha),
    aheadBy: need.count(body.ahead_by),
    behindBy: need.count(body.behind_by),
  }
}

function readCommits(ids: Ids, body: Readonly<Record<string, unknown>>): CommitInfo[] {
  return need.list(body.commits).map((value) => {
    const item = need.record(value)
    const commit = need.record(item.commit)
    const author = need.optional(commit.author, need.record)
    return {
      sha: need.commitSha(ids, item.sha),
      message: need.string(commit.message),
      authorName: need.optional(author?.name, need.string),
      authorEmail: need.optional(author?.email, need.string),
      authorDate: need.optional(author?.date, need.string),
      tree: need.objectId(ids, need.record(commit.tree).sha),
      parents: need.list(item.parents).map((parent) => need.commitSha(ids, need.record(parent).sha)),
    }
  })
}

/// Rename hints and paths from the file list of a compare's first page. A
/// response without a list says nothing about renames, so its hints are
/// incomplete, as those of a list that reached the limit are.
function readFiles(files: unknown): Pick<VersionMeta, 'renames' | 'paths'> {
  const previous = new Map<string, string>()
  const paths = new Set<string>()
  if (!Array.isArray(files)) return { renames: { complete: false, previous }, paths: [] }
  for (const value of files) {
    const file = need.record(value)
    const name = need.string(file.filename)
    const from = need.optional(file.previous_filename, need.string)
    paths.add(name)
    if (from !== null && from !== name) {
      paths.add(from)
      previous.set(name, from)
    }
  }
  return { renames: { complete: files.length < FILE_LIST_LIMIT, previous }, paths: [...paths] }
}

/// One page of compare/{tip}...{head}, or null for 404: GitHub does not
/// serve one of the commits, or they share no history.
async function comparePage(
  context: Context,
  repo: RepoRef,
  range: string,
  perPage: number,
  page: number,
  signal: AbortSignal | undefined,
): Promise<Readonly<Record<string, unknown>> | null> {
  try {
    const { body } = await context.transport.json({
      segments: ['repos', repo.owner, repo.name, 'compare', range],
      query: [
        ['per_page', String(perPage)],
        ['page', String(page)],
      ],
      signal,
    })
    return need.record(body)
  } catch (error) {
    if (failureOf(error)?.kind === 'not-found') return null
    throw error
  }
}

/// The merge base of a tip and a head, and how far each is from it.
/// `per_page=1&page=2` leaves the file list out of the response.
export async function mergeBase(
  context: Context,
  repo: RepoRef,
  tip: CommitSha,
  head: CommitSha,
  signal?: AbortSignal,
): Promise<RangeAnswer> {
  stopIfAborted(signal)
  const ranges = rangeShelf(context.ids)
  const key = rangeKey(tip, head)
  const [cached] = await context.cache.read(ranges, [key])
  if (cached !== undefined) return cached
  const body = await comparePage(context, repo, key, 1, 2, signal)
  if (body === null) return NOT_FOUND
  const range = readRange(context.ids, body)
  context.cache.write(ranges, [[key, range]])
  return range
}

/// The range's numbers with the version's file list and commits. The file
/// list comes with the first page only. Commits are paged oldest first, and
/// GitHub lists the newest 10,000 at most: a list within the page limit is
/// read whole, and of a longer one the last pages, which hold the newest
/// commits. What is not listed is counted, from `ahead_by`. A page that
/// brings fewer commits than its place in the list holds is refused, so the
/// list is never short without saying so.
export async function version(
  context: Context,
  repo: RepoRef,
  tip: CommitSha,
  head: CommitSha,
  signal?: AbortSignal,
): Promise<VersionAnswer> {
  stopIfAborted(signal)
  const ranges = rangeShelf(context.ids)
  const metas = metaShelf(context.ids)
  const key = rangeKey(tip, head)
  const [cached] = await context.cache.read(ranges, [key])
  if (cached !== undefined) {
    const [meta] = await context.cache.read(metas, [rangeKey(cached.mergeBase, head)])
    if (meta !== undefined) return { ...cached, meta }
  }

  const first = await comparePage(context, repo, key, COMMITS_PER_PAGE, 1, signal)
  if (first === null) return NOT_FOUND
  const range = readRange(context.ids, first)
  const total = need.count(first.total_commits)
  const pages = Math.ceil(total / COMMITS_PER_PAGE)
  // The first page is read for the file list whatever it holds of the commits.
  const skipped = pages > COMMIT_PAGES ? pages - COMMIT_PAGES + 1 : 0
  const commits = skipped === 0 ? readCommits(context.ids, first) : []
  for (let page = Math.max(2, skipped + 1); page <= pages; page++) {
    const next = await comparePage(context, repo, key, COMMITS_PER_PAGE, page, signal)
    if (next === null) return NOT_FOUND
    commits.push(...readCommits(context.ids, next))
    const listed = Math.min(page * COMMITS_PER_PAGE, total) - skipped * COMMITS_PER_PAGE
    if (commits.length < listed) throw need.malformed()
  }
  if (commits.length < total - skipped * COMMITS_PER_PAGE) throw need.malformed()
  const olderCommits = Math.max(0, range.aheadBy - commits.length)

  const meta: VersionMeta = { ...readFiles(first.files), commits, olderCommits }
  context.cache.write(ranges, [[key, range]])
  context.cache.write(metas, [[rangeKey(range.mergeBase, head), meta]])
  return { ...range, meta }
}

/// The rename hints of compare/{tip}...{head}, which are those of the change
/// from the two commits' merge base to `head`, with that merge base. One
/// request: the first page carries the whole file list, and `per_page=1`
/// leaves one commit beside it. Null for 404.
async function renamesTo(
  context: Context,
  repo: RepoRef,
  tip: CommitSha,
  head: CommitSha,
  signal: AbortSignal | undefined,
): Promise<{ readonly mergeBase: CommitSha; readonly renames: RenameHints } | null> {
  const ranges = rangeShelf(context.ids)
  const key = rangeKey(tip, head)
  const [cached] = await context.cache.read(ranges, [key])
  if (cached !== undefined) {
    const [renames] = await context.cache.read(RENAMES, [rangeKey(cached.mergeBase, head)])
    if (renames !== undefined) return { mergeBase: cached.mergeBase, renames }
  }
  const body = await comparePage(context, repo, key, 1, 1, signal)
  if (body === null) return null
  const range = readRange(context.ids, body)
  const { renames } = readFiles(body.files)
  context.cache.write(ranges, [[key, range]])
  context.cache.write(RENAMES, [[rangeKey(range.mergeBase, head), renames]])
  return { mergeBase: range.mergeBase, renames }
}

const UNKNOWN_RENAMES: RenameHints = { complete: false, previous: new Map() }

/// The hints of `from` to `to` out of the hints of their merge base to each
/// (`ofFrom`, `ofTo`). A file is followed from its path in `to` back to the
/// merge base and on to its path in `from`. The core checks every hint
/// against the trees, so a pair that names two files is dropped there.
function joined(ofFrom: RenameHints, ofTo: RenameHints): RenameHints {
  const inFrom = new Map<string, string>()
  for (const [path, origin] of ofFrom.previous) if (!inFrom.has(origin)) inFrom.set(origin, path)
  const previous = new Map<string, string>()
  for (const [path, origin] of ofTo.previous) {
    const source = inFrom.get(origin) ?? origin
    if (source !== path) previous.set(path, source)
  }
  // A file only `from` moved is where the merge base had it, unless `to` moved it as well.
  const movedByTo = new Set(ofTo.previous.values())
  for (const [origin, path] of inFrom) {
    if (!movedByTo.has(origin) && !previous.has(origin)) previous.set(origin, path)
  }
  return { complete: true, previous }
}

/// Where the files of `to` were in `from`. See `GitHub.renamesBetween`.
export async function renamesBetween(
  context: Context,
  repo: RepoRef,
  from: CommitSha,
  to: CommitSha,
  signal?: AbortSignal,
): Promise<RenameHints> {
  stopIfAborted(signal)
  const forward = await renamesTo(context, repo, from, to, signal)
  if (forward === null) return UNKNOWN_RENAMES
  if (forward.mergeBase === from) return forward.renames
  // A cut list leaves the answer incomplete whatever the other list says.
  if (!forward.renames.complete) return UNKNOWN_RENAMES
  const back = await renamesTo(context, repo, to, from, signal)
  // Two commits can have several merge bases, and GitHub picks one per request.
  if (back === null || back.mergeBase !== forward.mergeBase || !back.renames.complete) return UNKNOWN_RENAMES
  return joined(back.renames, forward.renames)
}
