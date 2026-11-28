/// The page's address:
///
///   ?pull=<pull request URL>&commit=<new head SHA>&base=<old head SHA | none>
///    [&only=<SHA of a commit of the new version>][&onlyold=<SHA of a commit of the old version>]
///    [&view=new|old]
///
/// Text from the address bar or a form field becomes a `PullRef` or a
/// `CommitSha` here or stays text: an `invalid` parameter carries what was
/// typed, for display only.

import type { Core } from '../core/types.ts'
import type { PullRef } from '../github/types.ts'
import type { CommitParam, HeadParam, OldParam, PullParam, UrlState, ViewName } from './types.ts'

// Owner: GitHub's login alphabet, at most 39. Name: at most 100. Number: no
// leading zero and at most nine digits, so it is a safe integer.
const PULL_REQUEST_URL =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,8})(?:\/(?:changes|files|commits(?:\/[0-9A-Fa-f]+)?))?\/?(?:\?[^\s#]*)?(?:#\S*)?$/

/// Accepts a GitHub pull request URL, also with a trailing /changes, /files
/// or /commits/<sha>, a query or a fragment, and with white space around it.
/// Null for anything else.
export function parsePullRequestUrl(text: string): PullRef | null {
  const match = PULL_REQUEST_URL.exec(text.trim())
  if (!match) return null
  const [, owner, name, number] = match
  if (name === '.' || name === '..') return null
  return { repo: { owner, name }, number: Number(number) }
}

/// https://github.com/<owner>/<name>/pull/<number>
export function pullRequestUrl(pr: PullRef): string {
  return `https://github.com/${pr.repo.owner}/${pr.repo.name}/pull/${pr.number}`
}

function pullParam(text: string | null): PullParam {
  if (text === null || text === '') return { kind: 'absent' }
  const pr = parsePullRequestUrl(text)
  return pr ? { kind: 'pull', pr } : { kind: 'invalid', text }
}

const DEFAULT: HeadParam = { kind: 'default' }
const ABSENT: CommitParam = { kind: 'absent' }

/// A parameter that names a commit: `missing` when the URL has none, the
/// SHA when it is one, else the text as it was typed.
function shaParam<Missing>(text: string | null, commitSha: Core['commitSha'], missing: Missing) {
  if (text === null || text === '') return missing
  const sha = commitSha(text)
  return sha ? ({ kind: 'sha', sha } as const) : ({ kind: 'invalid', text } as const)
}

/// The view a `view` parameter names: the interdiff unless it is the name of another.
function viewParam(text: string | null): ViewName {
  return text === 'new' || text === 'old' ? text : 'interdiff'
}

/// The state a search string names. `search` is what `location.search`
/// holds. Parameters other than `pull`, `commit`, `base`, `only`, `onlyold`
/// and `view` are ignored, and of a repeated parameter the first counts.
export function parseLocation(search: string, commitSha: Core['commitSha']): UrlState {
  const params = new URLSearchParams(search)
  const base = params.get('base')
  return {
    pull: pullParam(params.get('pull')),
    commit: shaParam(params.get('commit'), commitSha, DEFAULT),
    base: base === 'none' ? { kind: 'none' } : shaParam(base, commitSha, DEFAULT),
    only: shaParam(params.get('only'), commitSha, ABSENT),
    onlyOld: shaParam(params.get('onlyold'), commitSha, ABSENT),
    view: viewParam(params.get('view')),
  }
}

function pullText(pull: PullParam): string | null {
  if (pull.kind === 'absent') return null
  return pull.kind === 'pull' ? pullRequestUrl(pull.pr) : pull.text
}

/// A parameter as the URL holds it; null for one the URL leaves out.
function paramText(param: OldParam | CommitParam): string | null {
  switch (param.kind) {
    case 'default':
    case 'absent':
      return null
    case 'none':
      return 'none'
    case 'sha':
      return param.sha
    case 'invalid':
      return param.text
  }
}

/// The search string of a state, as `location.search` holds it: '' or '?'
/// and the query. `pull` is written as the canonical URL, then `commit`,
/// `base`, `only`, `onlyold` and `view`; an absent or default parameter
/// and the view 'interdiff' are left out, and an invalid parameter is
/// written back as it was. `parseLocation` of the result is `url` for
/// every state `parseLocation` returns.
export function formatLocation(url: UrlState): string {
  const params = new URLSearchParams()
  const set = (name: string, value: string | null) => {
    if (value !== null) params.set(name, value)
  }
  set('pull', pullText(url.pull))
  set('commit', paramText(url.commit))
  set('base', paramText(url.base))
  set('only', paramText(url.only))
  set('onlyold', paramText(url.onlyOld))
  set('view', url.view === 'interdiff' ? null : url.view)
  const query = params.toString()
  // ':' and '/' need no escape in a query; a pull request URL stays readable.
  return query === '' ? '' : `?${query.replaceAll('%3A', ':').replaceAll('%2F', '/')}`
}
