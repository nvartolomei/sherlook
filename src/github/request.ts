/// The only caller of `fetch`. Every URL is built here, from the API's origin
/// and encoded parts; no URL read from a response is ever requested. The
/// token goes into the Authorization header and nowhere else.

import { GitHubError, graphqlFailure, noDataFailure, reportsLimit, statusFailure } from './errors.ts'
import type { GraphQLError } from './errors.ts'
import * as need from './shape.ts'
import type { EpochMs, FetchLike } from './types.ts'

export const API = 'https://api.github.com'
const JSON_TYPE = 'application/vnd.github+json'
const RAW_TYPE = 'application/vnd.github.raw'
const API_VERSION = '2022-11-28'

// Anything else cannot be a header value, so it cannot be a token.
const TOKEN = /^[\x21-\x7e]+$/

/// A GET under the API's origin: path segments and query pairs, each encoded here.
export interface RestRequest {
  readonly segments: readonly string[]
  readonly query?: readonly (readonly [name: string, value: string])[]
  readonly signal?: AbortSignal
  /// For an answer that changes while GitHub lets the browser reuse it.
  readonly cache?: 'no-store'
}

/// A GraphQL response that has `data`. Errors that concern single fields are
/// left to the caller; `failure` turns those that concern the whole request
/// into the rejection.
export interface GraphQLAnswer {
  readonly data: Readonly<Record<string, unknown>>
  readonly errors: readonly GraphQLError[]
  failure(errors: readonly GraphQLError[]): GitHubError
}

/// What the rest of the client sends requests through. Every method resolves
/// with a 2xx answer or rejects with a `GitHubError`.
export interface Transport {
  json(request: RestRequest): Promise<{ readonly body: unknown; readonly headers: Headers }>
  /// The body as GitHub stores it, through the raw media type.
  bytes(request: RestRequest): Promise<Uint8Array>
  /// `document` is a constant of `queries.ts`; everything else travels in `variables`.
  graphql(
    document: string,
    variables: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<GraphQLAnswer>
}

export function stopIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new GitHubError({ kind: 'aborted' })
}

function interrupted(signal: AbortSignal | undefined): GitHubError {
  return new GitHubError(signal?.aborted ? { kind: 'aborted' } : { kind: 'network' })
}

/// `https://api.github.com/<segments>?<query>`. A segment that a URL parser
/// would drop or climb out of ('', '.', '..') is refused, and so is text that
/// cannot be encoded.
export function address(segments: readonly string[], query: readonly (readonly [string, string])[]): string {
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) throw need.malformed()
  try {
    const path = segments.map(encodeURIComponent).join('/')
    const search = query.map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join('&')
    return `${API}/${path}${search === '' ? '' : `?${search}`}`
  } catch {
    throw need.malformed()
  }
}

/// The `after` cursor of the rel="next" link, or null when there is no next
/// page. Nothing else of a Link header is read, and its URL is never requested.
export function nextCursor(link: string | null): string | null {
  for (const [, url, parameters] of (link ?? '').matchAll(/<([^>]*)>([^<]*)/g)) {
    const rel = /;\s*rel\s*=\s*"?([^";,]*)/i.exec(parameters)
    if (!rel || !rel[1].trim().split(/\s+/).includes('next')) continue
    const query = url.split('#')[0].split('?').slice(1).join('?')
    const after = new URLSearchParams(query).get('after')
    // A next page that cannot be asked for is not the end of the list.
    if (after === null || after === '') throw need.malformed()
    return after
  }
  return null
}

async function messageOf(response: Response): Promise<string | null> {
  try {
    const body: unknown = JSON.parse(await response.text())
    const message = typeof body === 'object' && body !== null ? (body as { message?: unknown }).message : null
    return typeof message === 'string' ? message : null
  } catch {
    return null
  }
}

function readError(value: unknown): GraphQLError {
  const error = need.record(value)
  return {
    type: typeof error.type === 'string' ? error.type : null,
    path: Array.isArray(error.path)
      ? error.path.filter((part): part is string | number => typeof part === 'string' || typeof part === 'number')
      : null,
    message: typeof error.message === 'string' ? error.message : '',
  }
}

/// The fields of `repository` in an answer made of independent lookups, one
/// per alias, and the aliases whose lookup failed alone. Any error that is not
/// about one of the aliases fails the request.
export function lookupsOf(
  answer: GraphQLAnswer,
  aliases: readonly string[],
): { readonly repository: Readonly<Record<string, unknown>>; readonly failed: ReadonlySet<string> } {
  const known = new Set(aliases)
  const failed = new Set<string>()
  const whole: GraphQLError[] = []
  for (const error of answer.errors) {
    const [root, alias] = error.path ?? []
    if (root === 'repository' && typeof alias === 'string' && known.has(alias)) failed.add(alias)
    else whole.push(error)
  }
  if (whole.length > 0) throw answer.failure(whole)
  return { repository: need.record(answer.data.repository), failed }
}

/// The transport over `fetch`. `token` is read at each request; `now` only turns Retry-After into a time.
export function createTransport(options: {
  readonly token: () => string | null
  readonly fetch?: FetchLike
  readonly now: () => EpochMs
}): Transport {
  const fetchLike: FetchLike = options.fetch ?? ((url, init) => fetch(url, init))

  async function send(
    method: 'GET' | 'POST',
    segments: readonly string[],
    query: readonly (readonly [string, string])[],
    accept: string,
    body: unknown,
    signal: AbortSignal | undefined,
    cache?: 'no-store',
  ): Promise<Response> {
    stopIfAborted(signal)
    const token = options.token()
    if (token === null || !TOKEN.test(token)) throw new GitHubError({ kind: 'unauthorized' })
    const url = address(segments, query)
    const headers: Record<string, string> = {
      Accept: accept,
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': API_VERSION,
    }
    let response: Response
    try {
      response =
        body === undefined
          ? await fetchLike(url, { method, headers, signal, ...(cache === undefined ? {} : { cache }) })
          : await fetchLike(url, {
              method,
              headers: { ...headers, 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
              signal,
            })
    } catch {
      throw interrupted(signal)
    }
    // `fetch` follows redirects; an answer that came from elsewhere is not the API's.
    if (response.url !== '' && !response.url.startsWith(`${API}/`)) throw need.malformed()
    if (!response.ok) {
      const message = await messageOf(response)
      stopIfAborted(signal)
      throw new GitHubError(statusFailure(response.status, response.headers, message, options.now))
    }
    return response
  }

  async function readJson(response: Response, signal: AbortSignal | undefined): Promise<unknown> {
    let text: string
    try {
      text = await response.text()
    } catch {
      throw interrupted(signal)
    }
    try {
      return JSON.parse(text)
    } catch {
      throw need.malformed()
    }
  }

  return {
    async json(request) {
      const response = await send('GET', request.segments, request.query ?? [], JSON_TYPE, undefined, request.signal, request.cache)
      return { body: await readJson(response, request.signal), headers: response.headers }
    },

    async bytes(request) {
      const response = await send('GET', request.segments, request.query ?? [], RAW_TYPE, undefined, request.signal)
      try {
        return new Uint8Array(await response.arrayBuffer())
      } catch {
        throw interrupted(request.signal)
      }
    },

    async graphql(document, variables, signal) {
      const response = await send('POST', ['graphql'], [], JSON_TYPE, { query: document, variables }, signal)
      const body = need.record(await readJson(response, signal))
      const errors = need.optional(body.errors, (value) => need.list(value).map(readError)) ?? []
      const failure = (concerned: readonly GraphQLError[]) =>
        new GitHubError(graphqlFailure(concerned, response.headers, options.now))
      // A rate limit is never about one field, wherever GitHub attaches it.
      if (errors.some(reportsLimit)) throw failure(errors)
      if (body.data === null || body.data === undefined) {
        const message = typeof body.message === 'string' ? body.message : null
        throw new GitHubError(noDataFailure(errors, message, response.headers, options.now))
      }
      return { data: need.record(body.data), errors, failure }
    },
  }
}
