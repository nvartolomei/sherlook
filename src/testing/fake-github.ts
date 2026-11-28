/// A stand-in for https://api.github.com over a `RepoReader`, for tests.
///
/// It answers the client's requests the way GitHub does. GraphQL
/// documents are parsed and executed against the stored objects, so a field
/// that a query does not select is not in the answer, and a value that is not
/// passed as an argument is not seen. REST answers carry the links GitHub's
/// carry (`Link`, `html_url`, `diff_url`), none of which this fake serves:
/// a client that follows one gets a 404 or a rejection, on the record.

import type { CommitSha, Entry, ObjectId } from '../core/types.ts'
import type { ActivityEntry, FetchLike, RepoRef, TimelineEvent } from '../github/types.ts'
import type {
  FakeEndpoint,
  FakeFault,
  FakeGitHub,
  PullRequestFixture,
  RecordedRequest,
  RepoReader,
  StoredCommit,
} from './types.ts'

const ORIGIN = 'https://api.github.com'
const TEXT_LIMIT = 512_000
const FILE_LIMIT = 300
const ZERO_ID = '0'.repeat(40)
const SHA = /^[0-9a-f]{40}$/

// ---------------------------------------------------------------------------
// GraphQL: enough of the language to run a query made of fields, aliases,
// arguments, variables and inline fragments.

type Value =
  | { readonly kind: 'variable'; readonly name: string }
  | { readonly kind: 'literal'; readonly value: unknown }
  | { readonly kind: 'list'; readonly items: readonly Value[] }

type Selection =
  | {
      readonly kind: 'field'
      readonly alias: string
      readonly name: string
      readonly args: ReadonlyMap<string, Value>
      readonly selections: readonly Selection[] | null
    }
  | { readonly kind: 'fragment'; readonly on: string; readonly selections: readonly Selection[] }

/// The query is not one GitHub would run: the whole request fails, with no data.
class Invalid extends Error {}

/// A field that resolves to null with an error at its path, as GitHub answers
/// for a repository or pull request it does not have.
class Problem extends Error {
  readonly type: string
  constructor(type: string, message: string) {
    super(message)
    this.type = type
  }
}

const TOKEN = /[\s,]+|#[^\n]*|(\.\.\.|[{}()[\]:!$]|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*"|[A-Za-z_]\w*)/y

function tokenize(text: string): string[] {
  const tokens: string[] = []
  TOKEN.lastIndex = 0
  while (TOKEN.lastIndex < text.length) {
    const match = TOKEN.exec(text)
    if (!match) throw new Invalid(`Syntax error at offset ${TOKEN.lastIndex}`)
    if (match[1] !== undefined) tokens.push(match[1])
  }
  return tokens
}

function parseQuery(text: string): readonly Selection[] {
  const tokens = tokenize(text)
  let at = 0
  const next = () => {
    if (at >= tokens.length) throw new Invalid('Unexpected end of document')
    return tokens[at++]
  }
  const expect = (token: string) => {
    const found = next()
    if (found !== token) throw new Invalid(`Expected ${token}, found ${found}`)
  }
  const name = () => {
    const found = next()
    if (!/^[A-Za-z_]\w*$/.test(found)) throw new Invalid(`Expected a name, found ${found}`)
    return found
  }

  function value(): Value {
    const token = next()
    if (token === '$') return { kind: 'variable', name: name() }
    if (token === '[') {
      const items: Value[] = []
      while (tokens[at] !== ']') items.push(value())
      at++
      return { kind: 'list', items }
    }
    if (token.startsWith('"')) return { kind: 'literal', value: JSON.parse(token) }
    if (/^-?\d/.test(token)) return { kind: 'literal', value: Number(token) }
    if (token === 'true' || token === 'false') return { kind: 'literal', value: token === 'true' }
    if (token === 'null') return { kind: 'literal', value: null }
    if (/^[A-Za-z_]\w*$/.test(token)) return { kind: 'literal', value: token }
    throw new Invalid(`Unexpected ${token}`)
  }

  function selectionSet(): Selection[] {
    expect('{')
    const selections: Selection[] = []
    while (tokens[at] !== '}') {
      if (tokens[at] === '...') {
        at++
        expect('on')
        selections.push({ kind: 'fragment', on: name(), selections: selectionSet() })
        continue
      }
      let alias = name()
      let field = alias
      if (tokens[at] === ':') {
        at++
        field = name()
      } else alias = field
      const args = new Map<string, Value>()
      if (tokens[at] === '(') {
        at++
        while (tokens[at] !== ')') {
          const argument = name()
          expect(':')
          args.set(argument, value())
        }
        at++
      }
      selections.push({
        kind: 'field',
        alias,
        name: field,
        args,
        selections: tokens[at] === '{' ? selectionSet() : null,
      })
    }
    at++
    return selections
  }

  if (tokens[at] === 'query') {
    at++
    if (tokens[at] !== '(' && tokens[at] !== '{') name()
    if (tokens[at] === '(') {
      let token = next()
      while (token !== ')') token = next()
    }
  }
  const root = selectionSet()
  if (at !== tokens.length) throw new Invalid(`Unexpected ${tokens[at]}`)
  return root
}

interface GraphQLErrorEntry {
  readonly type: string
  readonly path: readonly (string | number)[]
  readonly message: string
}

type Node = { readonly [field: string]: unknown }

function execute(
  selections: readonly Selection[],
  source: Node,
  variables: Readonly<Record<string, unknown>>,
  path: readonly (string | number)[],
  errors: GraphQLErrorEntry[],
): Record<string, unknown> {
  const resolve = (item: Value): unknown =>
    item.kind === 'variable'
      ? (variables[item.name] ?? null)
      : item.kind === 'list'
        ? item.items.map(resolve)
        : item.value

  const complete = (
    result: unknown,
    below: readonly Selection[] | null,
    at: readonly (string | number)[],
  ): unknown => {
    if (result === null || result === undefined) return null
    if (Array.isArray(result)) return result.map((item, index) => complete(item, below, [...at, index]))
    if (typeof result === 'object') {
      if (below === null) throw new Invalid(`Field at ${at.join('.')} must have a selection of subfields`)
      return execute(below, result as Node, variables, at, errors)
    }
    if (below !== null) throw new Invalid(`Field at ${at.join('.')} has no subfields`)
    return result
  }

  const out: Record<string, unknown> = {}
  for (const selection of selections) {
    if (selection.kind === 'fragment') {
      if (source.__typename === selection.on) {
        Object.assign(out, execute(selection.selections, source, variables, path, errors))
      }
      continue
    }
    if (!Object.hasOwn(source, selection.name)) {
      throw new Invalid(`Field '${selection.name}' doesn't exist on type '${String(source.__typename)}'`)
    }
    const at = [...path, selection.alias]
    let result = source[selection.name]
    if (typeof result === 'function') {
      const args: Record<string, unknown> = {}
      for (const [argument, item] of selection.args) args[argument] = resolve(item)
      try {
        result = (result as (args: Record<string, unknown>) => unknown)(args)
      } catch (error) {
        if (!(error instanceof Problem)) throw error
        errors.push({ type: error.type, path: at, message: error.message })
        result = null
      }
    }
    out[selection.alias] = complete(result, selection.selections, at)
  }
  return out
}

/// Which of the client's requests a document is, from the fields it selects under `repository`.
function classifyQuery(root: readonly Selection[]): FakeEndpoint | 'other' {
  for (const selection of root) {
    if (selection.kind !== 'field' || selection.name !== 'repository') continue
    for (const below of selection.selections ?? []) {
      if (below.kind !== 'field') continue
      if (below.name === 'pullRequest') return 'pull-request'
      if (below.name === 'ref') return 'refs'
      if (below.name === 'object') return below.args.has('expression') ? 'trees' : 'blobs'
    }
  }
  return 'other'
}

/// Whether a document asks a tree for the size of each of its entries.
function asksEntrySizes(selections: readonly Selection[]): boolean {
  return selections.some((selection) => {
    const below = selection.selections ?? []
    const sized = selection.kind === 'field' && selection.name === 'entries' && below.some((field) => field.kind === 'field' && field.name === 'size')
    return sized || asksEntrySizes(below)
  })
}

// ---------------------------------------------------------------------------
// Responses

function json(status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // GitHub sends these with every answer, so a client must not read them as "rate limited".
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '4999',
      'x-ratelimit-reset': '4102444800',
      ...headers,
    },
  })
}

function overloaded(): Response {
  return json(502, { data: null, errors: [{ message: 'Something went wrong while executing your query. This may be the result of a timeout, or it could be a GitHub bug.' }] })
}

function notFound(): Response {
  return json(404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest', status: '404' })
}

function iso(at: number): string {
  return new Date(at).toISOString().replace('.000Z', 'Z')
}

function sameRepo(a: RepoRef, b: RepoRef): boolean {
  return a.owner === b.owner && a.name === b.name
}

function isBinary(bytes: Uint8Array): boolean {
  if (bytes.subarray(0, 8000).includes(0)) return true
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return false
  } catch {
    return true
  }
}

const ACTIVITY_TYPES: Readonly<Record<ActivityEntry['kind'], string>> = {
  created: 'branch_creation',
  push: 'push',
  'force-push': 'force_push',
  merge: 'pr_merge',
  deleted: 'branch_deletion',
}

/// A compare lists the newest commits of its range, this many at most; `ahead_by` still counts them all.
const COMPARE_COMMITS = 10_000

const ITEM_TYPES: Readonly<Record<string, (event: TimelineEvent) => boolean>> = {
  HEAD_REF_FORCE_PUSHED_EVENT: (event) => event.kind === 'head-force-pushed',
  BASE_REF_FORCE_PUSHED_EVENT: (event) => event.kind === 'base-force-pushed',
  BASE_REF_CHANGED_EVENT: (event) => event.kind === 'base-changed' && !event.automatic,
  AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT: (event) => event.kind === 'base-changed' && event.automatic,
  CLOSED_EVENT: (event) => event.kind === 'closed',
  REOPENED_EVENT: (event) => event.kind === 'reopened',
}

// ---------------------------------------------------------------------------
// The fake

/// See `FakeGitHub`. `repo` is the repository the pull requests belong to;
/// REST requests for any other repository answer 404, except the activity
/// log of a fixture's head repository.
export function createFakeGitHub(repo: RepoRef, objects: RepoReader): FakeGitHub {
  const requests: RecordedRequest[] = []
  const pulls = new Map<number, PullRequestFixture>()
  const renames = new Map<string, Map<string, string>>()
  const collected = new Set<string>()
  const damaged = new Set<string>()
  const faults: { readonly fault: FakeFault; skipped: number; used: number }[] = []

  const commitAt = (sha: unknown): StoredCommit | null =>
    typeof sha === 'string' && SHA.test(sha) && !collected.has(sha) ? objects.commit(sha as CommitSha) : null

  const servedBlob = (oid: string): Uint8Array | null => {
    const bytes = SHA.test(oid) ? objects.blob(oid as ObjectId) : null
    if (bytes === null || !damaged.has(oid)) return bytes
    const altered = new Uint8Array(bytes.length + 1)
    altered.set(bytes)
    altered[bytes.length] = 0x21
    return altered
  }

  // -- GraphQL nodes

  const treeNode = (oid: ObjectId, entries: ReadonlyMap<string, Entry>): Node => ({
    __typename: 'Tree',
    oid,
    entries: Array.from(entries, ([name, entry]) => ({
      __typename: 'TreeEntry',
      name,
      type: entry.type,
      mode: entry.mode,
      oid: entry.oid,
    })),
  })

  const blobNode = (oid: string, bytes: Uint8Array): Node => {
    const binary = isBinary(bytes)
    return {
      __typename: 'Blob',
      oid,
      byteSize: bytes.length,
      isBinary: binary,
      isTruncated: !binary && bytes.length > TEXT_LIMIT,
      // GitHub keeps a byte-order mark in `text`.
      text: binary ? null : new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, TEXT_LIMIT)),
    }
  }

  const objectById = (oid: unknown): Node | null => {
    if (typeof oid !== 'string' || !SHA.test(oid)) throw new Invalid('Variable of type GitObjectID! was provided invalid value')
    const bytes = servedBlob(oid)
    if (bytes !== null) return blobNode(oid, bytes)
    const entries = objects.tree(oid as ObjectId)
    if (entries !== null) return treeNode(oid as ObjectId, entries)
    return commitAt(oid) === null ? null : { __typename: 'Commit', oid }
  }

  /// "<sha>:<path>", as git reads it. Only a full commit id resolves: a
  /// branch name is never followed.
  const objectByExpression = (expression: unknown): Node | null => {
    if (typeof expression !== 'string') return null
    const colon = expression.indexOf(':')
    const commit = commitAt(colon < 0 ? expression : expression.slice(0, colon))
    if (commit === null) return null
    if (colon < 0) return { __typename: 'Commit', oid: commit.sha }
    let oid = commit.tree
    const path = expression.slice(colon + 1)
    const segments = path === '' ? [] : path.split('/')
    for (const [index, segment] of segments.entries()) {
      const entry = objects.tree(oid)?.get(segment)
      if (!entry) return null
      if (entry.type !== 'tree') return index === segments.length - 1 ? objectById(entry.oid) : null
      oid = entry.oid
    }
    const entries = objects.tree(oid)
    return entries === null ? null : treeNode(oid, entries)
  }

  const commitNode = (sha: CommitSha | null): Node | null => (sha !== null && commitAt(sha) ? { oid: sha } : null)

  const eventNode = (event: TimelineEvent): Node => {
    const common = { createdAt: iso(event.at), actor: event.actor === null ? null : { login: event.actor } }
    if (event.kind === 'closed' || event.kind === 'reopened') {
      return { __typename: event.kind === 'closed' ? 'ClosedEvent' : 'ReopenedEvent', ...common }
    }
    if (event.kind === 'base-changed') {
      return event.automatic
        ? { __typename: 'AutomaticBaseChangeSucceededEvent', ...common, oldBase: event.from, newBase: event.to }
        : { __typename: 'BaseRefChangedEvent', ...common, previousRefName: event.from, currentRefName: event.to }
    }
    return {
      __typename: event.kind === 'head-force-pushed' ? 'HeadRefForcePushedEvent' : 'BaseRefForcePushedEvent',
      ...common,
      beforeCommit: commitNode(event.before),
      afterCommit: commitNode(event.after),
    }
  }

  const pullRequestNode = (fixture: PullRequestFixture): Node => ({
    __typename: 'PullRequest',
    number: fixture.pr.number,
    title: fixture.title,
    author: fixture.author === null ? null : { login: fixture.author },
    state: fixture.state,
    createdAt: iso(fixture.createdAt),
    closedAt: fixture.closedAt === null ? null : iso(fixture.closedAt),
    mergedAt: fixture.mergedAt === null ? null : iso(fixture.mergedAt),
    baseRefName: fixture.baseRefName,
    baseRefOid: fixture.baseRefOid,
    headRefName: fixture.headRefName,
    headRefOid: fixture.headRefOid,
    headRepository:
      fixture.headRepository === null
        ? null
        : {
            name: fixture.headRepository.name,
            owner: { login: fixture.headRepository.owner },
            nameWithOwner: `${fixture.headRepository.owner}/${fixture.headRepository.name}`,
          },
    commits: { totalCount: fixture.commitCount },
    timelineItems: (args: Record<string, unknown>) => {
      const types = Array.isArray(args.itemTypes) ? args.itemTypes : Object.keys(ITEM_TYPES)
      const events = fixture.events.filter((event) => types.some((type) => ITEM_TYPES[String(type)]?.(event)))
      const first = typeof args.first === 'number' ? args.first : events.length
      const start = typeof args.after === 'string' ? Number(args.after.replace('timeline:', '')) : 0
      if (!Number.isInteger(start) || start < 0) throw new Invalid('Invalid cursor')
      const end = Math.min(start + first, events.length)
      return {
        totalCount: fixture.events.length,
        pageInfo: { hasNextPage: end < events.length, endCursor: end === 0 ? null : `timeline:${end}` },
        nodes: events.slice(start, end).map(eventNode),
      }
    },
  })

  const repositoryNode: Node = {
    __typename: 'Repository',
    nameWithOwner: `${repo.owner}/${repo.name}`,
    pullRequest: (args: Record<string, unknown>) => {
      const fixture = pulls.get(Number(args.number))
      if (!fixture) throw new Problem('NOT_FOUND', `Could not resolve to a PullRequest with the number of ${String(args.number)}.`)
      return pullRequestNode(fixture)
    },
    object: (args: Record<string, unknown>) =>
      'oid' in args ? objectById(args.oid) : objectByExpression(args.expression),
    ref: (args: Record<string, unknown>) => {
      const name = String(args.qualifiedName)
      for (const fixture of pulls.values()) {
        for (const [branch, log] of Object.entries(fixture.branches ?? {})) {
          const tip = [...log].sort((a, b) => b.at - a.at)[0]?.after ?? null
          if (`refs/heads/${branch}` === name && tip !== null) return { name: branch, target: { oid: tip } }
        }
      }
      return null
    },
  }

  const queryNode: Node = {
    __typename: 'Query',
    repository: (args: Record<string, unknown>) => {
      if (args.owner !== repo.owner || args.name !== repo.name) {
        throw new Problem(
          'NOT_FOUND',
          `Could not resolve to a Repository with the name '${String(args.owner)}/${String(args.name)}'.`,
        )
      }
      return repositoryNode
    },
  }

  function graphql(root: readonly Selection[], variables: Readonly<Record<string, unknown>>): Response {
    const errors: GraphQLErrorEntry[] = []
    try {
      const data = execute(root, queryNode, variables, [], errors)
      return json(200, errors.length > 0 ? { data, errors } : { data })
    } catch (error) {
      if (!(error instanceof Invalid)) throw error
      return json(200, { errors: [{ message: error.message }] })
    }
  }

  // -- REST: compare

  function ancestors(sha: CommitSha): Set<CommitSha> {
    const seen = new Set<CommitSha>([sha])
    for (const commit of seen) {
      for (const parent of commitAt(commit)?.parents ?? []) if (commitAt(parent)) seen.add(parent)
    }
    return seen
  }

  function changedFiles(base: ObjectId, head: ObjectId, headCommit: CommitSha): Record<string, unknown>[] {
    const changed = new Map<string, { status: string; oid: string; from?: string }>()
    const walk = (before: ObjectId | null, after: ObjectId | null, prefix: string) => {
      const was = (before && objects.tree(before)) || new Map<string, Entry>()
      const is = (after && objects.tree(after)) || new Map<string, Entry>()
      for (const name of new Set([...was.keys(), ...is.keys()])) {
        const a = was.get(name)
        const b = is.get(name)
        if (a && b && a.type === b.type && a.mode === b.mode && a.oid === b.oid) continue
        const path = prefix + name
        if (a?.type === 'tree' || b?.type === 'tree') {
          walk(a?.type === 'tree' ? a.oid : null, b?.type === 'tree' ? b.oid : null, `${path}/`)
        }
        const fileBefore = a && a.type !== 'tree' ? a : null
        const fileAfter = b && b.type !== 'tree' ? b : null
        if (fileAfter) changed.set(path, { status: fileBefore ? 'modified' : 'added', oid: fileAfter.oid })
        else if (fileBefore) changed.set(path, { status: 'removed', oid: fileBefore.oid })
      }
    }
    walk(base, head, '')
    for (const [to, from] of renames.get(headCommit) ?? []) {
      const target = changed.get(to)
      if (!target || target.status === 'removed') continue
      changed.set(to, { ...target, status: 'renamed', from })
      if (changed.get(from)?.status === 'removed') changed.delete(from)
    }
    return [...changed]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, FILE_LIMIT)
      .map(([filename, file]) => ({
        sha: file.oid,
        filename,
        status: file.status,
        additions: 0,
        deletions: 0,
        changes: 0,
        blob_url: `https://github.com/${repo.owner}/${repo.name}/blob/${headCommit}/${encodeURI(filename)}`,
        raw_url: `https://github.com/${repo.owner}/${repo.name}/raw/${headCommit}/${encodeURI(filename)}`,
        ...(file.from === undefined ? {} : { previous_filename: file.from }),
      }))
  }

  function compare(range: string, query: URLSearchParams): Response {
    const [tipSha, headSha, ...rest] = range.split('...')
    const tip = commitAt(tipSha)
    const head = commitAt(headSha)
    if (!tip || !head || rest.length > 0) return notFound()
    const fromTip = ancestors(tip.sha)
    const fromHead = ancestors(head.sha)
    const common = [...fromHead].filter((sha) => fromTip.has(sha))
    const base = common.find((sha) => !common.some((other) => other !== sha && ancestors(other).has(sha)))
    const baseCommit = base && commitAt(base)
    if (!baseCommit) return notFound()

    const own: StoredCommit[] = []
    const seen = new Set(fromTip)
    const visit = (sha: CommitSha) => {
      const commit = commitAt(sha)
      if (seen.has(sha) || !commit) return
      seen.add(sha)
      for (const parent of commit.parents) visit(parent)
      own.push(commit)
    }
    visit(head.sha)
    const behind = [...fromTip].filter((sha) => !fromHead.has(sha)).length
    const listed = own.slice(-COMPARE_COMMITS)

    const perPage = Math.max(1, Number(query.get('per_page') ?? 250))
    const page = Math.max(1, Number(query.get('page') ?? 1))
    const address = `${ORIGIN}/repositories/1/compare/${range}?per_page=${perPage}&page=`
    const links = [`<${address}1>; rel="first"`]
    if (page * perPage < listed.length) links.push(`<${address}${page + 1}>; rel="next"`)
    const web = `https://github.com/${repo.owner}/${repo.name}/compare/${range}`
    const person = (commit: StoredCommit) => ({
      name: commit.authorName,
      email: commit.authorEmail,
      date: commit.authorDate,
    })
    const brief = (commit: StoredCommit) => ({
      sha: commit.sha,
      commit: {
        author: person(commit),
        committer: person(commit),
        message: commit.message,
        tree: { sha: commit.tree },
      },
      html_url: `https://github.com/${repo.owner}/${repo.name}/commit/${commit.sha}`,
      parents: commit.parents.map((sha) => ({ sha })),
    })
    return json(
      200,
      {
        url: `${ORIGIN}/repos/${repo.owner}/${repo.name}/compare/${range}`,
        html_url: web,
        permalink_url: web,
        diff_url: `${web}.diff`,
        patch_url: `${web}.patch`,
        base_commit: brief(tip),
        merge_base_commit: brief(baseCommit),
        status: own.length === 0 ? (behind === 0 ? 'identical' : 'behind') : behind === 0 ? 'ahead' : 'diverged',
        ahead_by: own.length,
        behind_by: behind,
        total_commits: listed.length,
        commits: listed.slice((page - 1) * perPage, page * perPage).map(brief),
        ...(page === 1 ? { files: changedFiles(baseCommit.tree, head.tree, head.sha) } : {}),
      },
      { link: links.join(', ') },
    )
  }

  // -- REST: activity and raw blobs

  function activity(owner: string, name: string, query: URLSearchParams): Response {
    const ref = query.get('ref') ?? ''
    const fixtures = [...pulls.values()].filter(
      (fixture) =>
        fixture.headRepository !== null &&
        sameRepo(fixture.headRepository, { owner, name }) &&
        `refs/heads/${fixture.headRefName}` === ref,
    )
    const own = sameRepo(repo, { owner, name })
    if (fixtures.length === 0 && !own) return notFound()
    if (fixtures.some((fixture) => fixture.activity === 'unavailable')) return notFound()
    const others = [...pulls.values()].flatMap((fixture) =>
      Object.entries(fixture.branches ?? {}).flatMap(([branch, log]) => (own && `refs/heads/${branch}` === ref ? log : [])),
    )
    const entries = fixtures
      .flatMap((fixture) => (fixture.activity === 'unavailable' ? [] : fixture.activity))
      .concat(others)
      .sort((a, b) => b.at - a.at)
    const perPage = Math.max(1, Number(query.get('per_page') ?? 30))
    const after = query.get('after')
    const start = after === null ? 0 : Number(/^activity\+(\d+)\/=$/.exec(after)?.[1] ?? NaN)
    if (!Number.isInteger(start)) return json(422, { message: 'Invalid cursor' })
    const end = start + perPage
    // The cursor holds characters that a query string must escape, as GitHub's base64 cursors do.
    const next = `${ORIGIN}/repositories/1/activity?ref=${encodeURIComponent(ref)}&per_page=${perPage}&after=${encodeURIComponent(`activity+${end}/=`)}`
    return json(
      200,
      entries.slice(start, end).map((entry, index) => ({
        id: start + index,
        before: entry.before ?? ZERO_ID,
        after: entry.after ?? ZERO_ID,
        ref,
        timestamp: iso(entry.at),
        activity_type: ACTIVITY_TYPES[entry.kind],
        actor: entry.actor === null ? null : { login: entry.actor },
      })),
      { 'cache-control': 'private, max-age=60, s-maxage=60', ...(end < entries.length ? { link: `<${next}>; rel="next"` } : {}) },
    )
  }

  function rawBlob(oid: string, accept: string): Response {
    if (!accept.includes('raw')) return json(415, { message: 'The fake serves blobs only through the raw media type' })
    const bytes = servedBlob(oid)
    if (bytes === null) return notFound()
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'x-ratelimit-remaining': '4999' },
    })
  }

  // -- Routing

  interface Route {
    readonly endpoint: FakeEndpoint | 'other'
    readonly respond: () => Response
  }

  function route(method: string, url: URL, headers: Readonly<Record<string, string>>, body: string | null): Route {
    const segments = url.pathname.split('/').slice(1).map(decodeURIComponent)
    if (method === 'POST' && segments.length === 1 && segments[0] === 'graphql') {
      let root: readonly Selection[]
      let variables: Readonly<Record<string, unknown>>
      try {
        const request = JSON.parse(body ?? '') as { query?: unknown; variables?: Record<string, unknown> }
        root = parseQuery(String(request.query))
        variables = request.variables ?? {}
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Bad request'
        return { endpoint: 'other', respond: () => json(200, { errors: [{ message }] }) }
      }
      return { endpoint: classifyQuery(root), respond: () => (asksEntrySizes(root) ? overloaded() : graphql(root, variables)) }
    }
    const [repos, owner, name, ...rest] = segments
    if (method === 'GET' && repos === 'repos' && owner !== undefined && name !== undefined) {
      const own = sameRepo(repo, { owner, name })
      if (rest.length === 1 && rest[0] === 'activity') {
        return { endpoint: 'activity', respond: () => activity(owner, name, url.searchParams) }
      }
      if (rest.length === 2 && rest[0] === 'compare') {
        return { endpoint: 'compare', respond: () => (own ? compare(rest[1], url.searchParams) : notFound()) }
      }
      if (rest.length === 3 && rest[0] === 'git' && rest[1] === 'blobs') {
        return { endpoint: 'blob-raw', respond: () => (own ? rawBlob(rest[2], headers.accept ?? '') : notFound()) }
      }
    }
    return { endpoint: 'other', respond: notFound }
  }

  function faultFor(endpoint: FakeEndpoint | 'other'): FakeFault | null {
    for (const state of faults) {
      if (state.fault.on !== endpoint || state.used >= (state.fault.times ?? 1)) continue
      if (state.skipped < (state.fault.after ?? 0)) {
        state.skipped++
        continue
      }
      state.used++
      return state.fault
    }
    return null
  }

  const fetchFake: FetchLike = async (url, init) => {
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(init.headers)) headers[name.toLowerCase()] = value
    const body = init.body ?? null
    const outside = !url.startsWith(`${ORIGIN}/`)
    const found = outside ? null : route(init.method, new URL(url), headers, body)
    requests.push({ endpoint: found?.endpoint ?? 'other', method: init.method, url, headers: init.headers, body, cache: init.cache ?? null })
    if (found === null) throw new TypeError(`The fake GitHub serves only ${ORIGIN}`)
    if (init.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')

    const fault = faultFor(found.endpoint)
    if (fault?.respond === 'network-error') throw new TypeError('fetch failed')
    if (fault) {
      return new Response(fault.respond.body ?? '', {
        status: fault.respond.status,
        headers: { 'content-type': 'application/json; charset=utf-8', ...fault.respond.headers },
      })
    }
    if (!/^Bearer \S+$/.test(headers.authorization ?? '')) {
      return json(401, { message: 'Bad credentials', documentation_url: 'https://docs.github.com/rest', status: '401' })
    }
    return found.respond()
  }

  return {
    fetch: fetchFake,
    requests,
    addPullRequest(fixture) {
      pulls.set(fixture.pr.number, fixture)
    },
    addRename(head, from, to) {
      let ofHead = renames.get(head)
      if (!ofHead) renames.set(head, (ofHead = new Map()))
      ofHead.set(to, from)
    },
    collect(commit) {
      collected.add(commit)
    },
    damage(oid) {
      damaged.add(oid)
    },
    inject(fault) {
      faults.push({ fault, skipped: 0, used: 0 })
    },
  }
}
