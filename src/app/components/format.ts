/// How values are written on the page: commit ids, file modes, sizes, times
/// and line endings, and the links to GitHub. Pure; nothing here is read from
/// a response except through the typed values passed in.

import type { CommitRole, CommitSha, RowPaths } from '../../core/types.ts'
import type { EpochMs, PullRef, RepoRef } from '../../github/types.ts'
import type { ViewName } from '../types.ts'

/// Ends a `switch` over a union. It compiles only when every member has a
/// case, so a new member without words is a type error. At run time, for a
/// value the types did not foresee (an old cache entry), it gives `fallback`
/// instead of throwing: one odd word, not a blank page.
export function unreachable<T>(_value: never, fallback: T): T {
  return fallback
}

// ---------------------------------------------------------------------------
// Ids, modes, sizes

/// The first seven digits of a commit or object id.
export function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

/// A git file mode as git prints it: six octal digits, for example 100644.
export function octalMode(mode: number): string {
  return mode.toString(8).padStart(6, '0')
}

/// An exact byte count with digits in groups of three: "1,048,576 bytes".
/// Exact, so a size just over a limit never prints the same as the limit.
export function formatBytes(bytes: number): string {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return 'unknown size'
  const grouped = String(bytes).replace(/\B(?=(\d{3})+$)/g, ',')
  return `${grouped} ${bytes === 1 ? 'byte' : 'bytes'}`
}

/// "1 row", "2 rows": the count with the noun in the right number.
export function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

// ---------------------------------------------------------------------------
// Roles

/// One of the two sides of a comparison, as the page names it.
export type SideName = 'old' | 'new'

/// The nouns of a comparison: whole pushes or one commit of each, and
/// both sides or one side's own diff.
export interface Words {
  /// 'push' | 'commit'
  readonly side: string
  /// 'pushes' | 'commits'
  readonly sides: string
  /// 'base' | 'parent'
  readonly base: string
  /// Where the lines under the new side come from: 'the target branch' | 'the new parent'
  readonly third: string
  /// Who else changed the code under the old side, after "changed" or
  /// "made": 'by the target branch' | 'between the two parents'
  readonly thirdBy: string
  /// What two sides on one base do when nothing differs:
  /// 'have the same content' | 'make the same change'
  readonly same: string
  /// The one side the files are of when they are that side's own diff
  /// against its base: 'new' | 'old'. Null when the old side is compared
  /// with the new one. Of the four commits of an own diff, b2 and h2 are the
  /// side's base and head, and b1 and h1 are its base too.
  readonly own: SideName | null
}

/// The words for two whole pushes.
export const WHOLE: Words = {
  side: 'push',
  sides: 'pushes',
  base: 'base',
  third: 'the target branch',
  thirdBy: 'by the target branch',
  same: 'have the same content',
  own: null,
}

/// A branch name inside a sentence, between the isolate marks of Unicode's
/// bidirectional algorithm: a name in a right-to-left script cannot reorder
/// the words around it, and the page finds the name there to set it apart.
export function branchName(name: string): string {
  return `\u2068${name}\u2069`
}

/// The marks `branchName` puts around a name, as a pattern that captures it.
export const BRANCH_NAME = /\u2068([^\u2069]*)\u2069/

const byBranch = new Map<string, Words>()

/// The words for two whole pushes of a pull request that merges into
/// `branch`: the target branch is named. Null keeps `WHOLE`'s words. The
/// same branch gives the same object, so that what is drawn with it is not
/// drawn again.
export function wholeWords(branch: string | null): Words {
  if (branch === null) return WHOLE
  let words = byBranch.get(branch)
  if (words === undefined) {
    words = { ...WHOLE, third: branchName(branch), thirdBy: `on ${branchName(branch)}` }
    byBranch.set(branch, words)
  }
  return words
}

/// The words for one commit of each push, compared alone. What changed
/// under the old commit is everything between the two parents: the target
/// branch's change and the pull request's earlier commits. No one side made
/// it, so it is named by where it lies; its lines are the new parent's.
export const FOCUSED: Words = {
  side: 'commit',
  sides: 'commits',
  base: 'parent',
  third: 'the new parent',
  thirdBy: 'between the two parents',
  same: 'make the same change',
  own: null,
}

/// The words for one side's own diff against its base, in the nouns of `words`.
export function ownDiff(words: Words, side: SideName): Words {
  return { ...words, own: side }
}

/// The words of the files of `view`, in the nouns of `sides` (`WHOLE` or `FOCUSED`).
export function viewWords(sides: Words, view: ViewName): Words {
  return view === 'interdiff' ? sides : ownDiff(sides, view)
}

/// The side a commit of the four belongs to, and whether it is that side's
/// head; a commit that is not a head is its side's base. Null for a role
/// the types did not foresee.
export function roleSide(role: CommitRole, words: Words): { readonly side: SideName; readonly head: boolean } | null {
  switch (role) {
    case 'b1':
      return { side: words.own ?? 'old', head: false }
    case 'h1':
      return { side: words.own ?? 'old', head: words.own === null }
    case 'b2':
      return { side: words.own ?? 'new', head: false }
    case 'h2':
      return { side: words.own ?? 'new', head: true }
    default:
      return unreachable(role, null)
  }
}

/// The short name of each of the four commits, as the column headings and
/// the line number marks print it: "old" and "new" are the two heads, "old
/// base" and "new base" their bases.
export function roleLabel(role: CommitRole, words: Words): string {
  const at = roleSide(role, words)
  if (at === null) return 'an unknown commit'
  return at.head ? at.side : `${at.side} ${words.base}`
}

/// The path of a row's file at one of the four commits, which is where a
/// `LineRef` at that commit counts its lines. Null when that commit's side
/// of the row has no path.
export function pathAt(paths: RowPaths, at: CommitRole): string | null {
  switch (at) {
    case 'b1':
      return paths.base
    case 'b2':
      return paths.upstream
    case 'h1':
      return paths.old
    case 'h2':
      return paths.new
    default:
      return unreachable(at, null)
  }
}

// ---------------------------------------------------------------------------
// Lines

/// The sign that opens a line of a diff, of a file or of a commit message.
export const SIGN: Readonly<Record<'context' | 'removed' | 'added', string>> = { context: ' ', removed: '-', added: '+' }

/// Stands for unchanged lines left out of a diff.
export const GAP = '⋯'

/// How a line ends. "\r" alone is content, as in the core's line splitting.
export type LineEnding = 'crlf' | 'lf' | 'none'

/// A line as the core gives it, cut into the text to draw and its ending.
/// `body + ending's characters` is the line again.
export function splitEnding(line: string): { readonly body: string; readonly ending: LineEnding } {
  if (line.endsWith('\r\n')) return { body: line.slice(0, -2), ending: 'crlf' }
  if (line.endsWith('\n')) return { body: line.slice(0, -1), ending: 'lf' }
  return { body: line, ending: 'none' }
}

// ---------------------------------------------------------------------------
// Times

type TimeParts = Readonly<Record<'year' | 'month' | 'day' | 'hour' | 'minute' | 'second', string>>

/// The calendar fields of a moment in a time zone; null for a number that is
/// not a time, or a zone the browser does not know.
function timeParts(at: EpochMs, timeZone: string | undefined): TimeParts | null {
  // The range of the Date type; outside it Intl throws.
  if (!Number.isFinite(at) || Math.abs(at) > 8.64e15) return null
  try {
    const format = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    const found = new Map(format.formatToParts(at).map((part) => [part.type, part.value]))
    const field = (type: keyof TimeParts): string => found.get(type) ?? '??'
    return {
      year: field('year'),
      month: field('month'),
      day: field('day'),
      hour: field('hour'),
      minute: field('minute'),
      second: field('second'),
    }
  } catch {
    return null
  }
}

/// A moment as "2026-03-09 14:05", in `timeZone` (an IANA name) or, without
/// one, in the reader's own zone. The same text for the same moment and zone
/// in every locale. "time unknown" for a number that is not a time.
export function formatTime(at: EpochMs, timeZone?: string): string {
  const parts = timeParts(at, timeZone)
  if (parts === null) return 'time unknown'
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}

/// A moment's time of day as "14:05:09", for a time within the hour (a rate
/// limit's reset). Zone as in `formatTime`.
export function formatClock(at: EpochMs, timeZone?: string): string {
  const parts = timeParts(at, timeZone)
  if (parts === null) return 'time unknown'
  return `${parts.hour}:${parts.minute}:${parts.second}`
}

/// The moment in ISO 8601 (UTC), for a `<time dateTime>` attribute. Null for
/// a number that is not a time.
export function isoTime(at: EpochMs): string | null {
  if (!Number.isFinite(at) || Math.abs(at) > 8.64e15) return null
  return new Date(at).toISOString()
}

// ---------------------------------------------------------------------------
// Links to GitHub
//
// Every link is built here from parts that are checked again, so a value that
// came from a response or from the address bar cannot choose where a link
// goes. A function returns null when a part fails its check; the caller then
// prints the text without a link.

const GITHUB = 'https://github.com'

/// Where a reader authorizes a token for an organization or makes a new one.
export const TOKEN_SETTINGS_URL = `${GITHUB}/settings/tokens`

const OWNER = /^[A-Za-z0-9-]{1,39}$/
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/
const FULL_SHA = /^[0-9a-f]{40}$/

function repoPath(repo: RepoRef): string | null {
  if (!OWNER.test(repo.owner) || !REPO_NAME.test(repo.name)) return null
  if (repo.name === '.' || repo.name === '..') return null
  return `/${repo.owner}/${repo.name}`
}

/// A file path with each segment percent-encoded. Null for a path a URL
/// parser would rewrite (an empty, "." or ".." segment) or that cannot be
/// encoded (a lone surrogate).
function encodedPath(path: string): string | null {
  const segments = path.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null
  try {
    return segments.map((segment) => encodeURIComponent(segment)).join('/')
  } catch {
    return null
  }
}

/// https://github.com/<owner>/<name>/pull/<number>
export function pullUrl(pr: PullRef): string | null {
  const path = repoPath(pr.repo)
  if (path === null || !Number.isSafeInteger(pr.number) || pr.number < 1) return null
  return `${GITHUB}${path}/pull/${pr.number}`
}

/// One file in the pull request's latest diff on GitHub, the place to
/// comment on it. GitHub names a file's place in that diff `diff-` and the
/// SHA-256 of its path, in hex. Null where `pullUrl` is; rejects where the
/// browser has no `crypto.subtle` (a page not served over https or from
/// localhost).
export async function pullFileUrl(pr: PullRef, path: string): Promise<string | null> {
  const page = pullUrl(pr)
  if (page === null) return null
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(path)))
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${page}/changes#diff-${hex}`
}

/// https://github.com/<owner>/<name>/commit/<sha>
export function commitUrl(repo: RepoRef, sha: CommitSha): string | null {
  const path = repoPath(repo)
  if (path === null || !FULL_SHA.test(sha)) return null
  return `${GITHUB}${path}/commit/${sha}`
}

/// The file at `path` as it is at commit `sha`: .../blob/<sha>/<path>
export function fileUrl(repo: RepoRef, sha: CommitSha, path: string): string | null {
  const repoPart = repoPath(repo)
  const filePart = encodedPath(path)
  if (repoPart === null || filePart === null || !FULL_SHA.test(sha)) return null
  return `${GITHUB}${repoPart}/blob/${sha}/${filePart}`
}
