import type { EpochMs, GitHubError as GitHubErrorShape, GitHubFailure } from './types.ts'

/// The one kind of rejection this group produces. Other groups recognise it
/// by `name` and read `failure`; the message is for a console only.
export class GitHubError extends Error implements GitHubErrorShape {
  override readonly name = 'GitHubError'
  readonly failure: GitHubFailure

  constructor(failure: GitHubFailure) {
    super(describe(failure))
    this.failure = failure
  }
}

function describe(failure: GitHubFailure): string {
  switch (failure.kind) {
    case 'http':
      return `GitHub request failed: http ${failure.status}`
    case 'graphql':
      return `GitHub request failed: ${failure.messages.join('; ')}`
    default:
      return `GitHub request failed: ${failure.kind}`
  }
}

/// The failure a rejection carries, or null when it is not one of this group's.
export function failureOf(error: unknown): GitHubFailure | null {
  return error instanceof GitHubError ? error.failure : null
}

/// One entry of a GraphQL response's `errors`.
export interface GraphQLError {
  readonly type: string | null
  readonly path: readonly (string | number)[] | null
  readonly message: string
}

function wholeSeconds(text: string | null): number | null {
  return text !== null && /^\d+$/.test(text.trim()) ? Number(text) : null
}

/// When a rate limit ends: the later of the reset of an exhausted quota and
/// the wait GitHub asked for. `x-ratelimit-reset` is sent with every response,
/// so it counts only when the quota it belongs to is used up.
export function resetTime(headers: Headers, now: () => EpochMs, exhausted: boolean): EpochMs | null {
  const times: EpochMs[] = []
  const reset = wholeSeconds(headers.get('x-ratelimit-reset'))
  if (exhausted && reset !== null) times.push(reset * 1000)
  const wait = wholeSeconds(headers.get('retry-after'))
  if (wait !== null) times.push(now() + wait * 1000)
  return times.length === 0 ? null : Math.max(...times)
}

function quotaUsedUp(headers: Headers): boolean {
  return headers.get('x-ratelimit-remaining')?.trim() === '0'
}

/// What tells a limit from another refusal when the status and the error
/// type do not: a used-up quota, a wait GitHub asks for, or its message. A
/// secondary limit may carry nothing but the message.
function saysLimit(headers: Headers, message: string | null): boolean {
  return quotaUsedUp(headers) || headers.has('retry-after') || (message !== null && /rate limit/i.test(message))
}

/// The failure of a response whose status is not 2xx. `message` is the
/// `message` of its JSON body, when it has one.
export function statusFailure(
  status: number,
  headers: Headers,
  message: string | null,
  now: () => EpochMs,
): GitHubFailure {
  if (status === 401) return { kind: 'unauthorized' }
  if (status === 403 && headers.has('x-github-sso')) return { kind: 'sso' }
  if (status === 403 || status === 429) {
    const limited = status === 429 || saysLimit(headers, message)
    return limited ? { kind: 'rate-limited', resetAt: resetTime(headers, now, quotaUsedUp(headers)) } : { kind: 'forbidden' }
  }
  if (status === 404) return { kind: 'not-found' }
  return { kind: 'http', status }
}

/// A GraphQL error that reports a rate limit: by its type, or by its message
/// when it has no type.
export function reportsLimit(error: GraphQLError): boolean {
  return error.type === 'RATE_LIMITED' || (error.type === null && /rate limit/i.test(error.message))
}

/// A limit GraphQL answered with status 200. `typed`: an error of the
/// RATE_LIMITED type reports it. That is how the primary limit comes, so the
/// reset is its end even where the response does not carry the count;
/// unless GitHub asks for a wait of its own while the quota is not used up,
/// which is a secondary limit and ends with the wait.
function graphqlLimit(headers: Headers, now: () => EpochMs, typed: boolean): GitHubFailure {
  const exhausted = quotaUsedUp(headers) || (typed && !headers.has('retry-after'))
  return { kind: 'rate-limited', resetAt: resetTime(headers, now, exhausted) }
}

/// The failure that GraphQL errors amount to when they concern the request as a whole.
export function graphqlFailure(errors: readonly GraphQLError[], headers: Headers, now: () => EpochMs): GitHubFailure {
  const types = new Set(errors.map((error) => error.type))
  if (types.has('FORBIDDEN') && headers.has('x-github-sso')) return { kind: 'sso' }
  if (errors.some(reportsLimit)) return graphqlLimit(headers, now, types.has('RATE_LIMITED'))
  if (types.has('FORBIDDEN')) return { kind: 'forbidden' }
  if (types.has('NOT_FOUND')) return { kind: 'not-found' }
  return { kind: 'graphql', messages: errors.map((error) => error.message) }
}

/// The failure of a GraphQL answer with status 200 and no data. GitHub
/// documents that a limit may be answered so, and does not say with what
/// body: errors of no known type, or the `message` of a REST error. Either
/// is a limit when the headers or the message say so.
export function noDataFailure(
  errors: readonly GraphQLError[],
  message: string | null,
  headers: Headers,
  now: () => EpochMs,
): GitHubFailure {
  const named: GitHubFailure = errors.length > 0 ? graphqlFailure(errors, headers, now) : { kind: 'malformed' }
  const unnamed = named.kind === 'graphql' || named.kind === 'malformed'
  return unnamed && saysLimit(headers, message) ? graphqlLimit(headers, now, false) : named
}
