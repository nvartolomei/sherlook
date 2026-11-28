import { describe, expect, test } from 'vitest'
import { GitHubError } from './errors.ts'
import { API, address, createTransport, lookupsOf, nextCursor } from './request.ts'
import type { FetchLike, GitHubFailure } from './types.ts'

const TOKEN = 'ghp_ThisTokenMustNotLeak0123456789'
const NOW = 1_000_000

interface Call {
  readonly url: string
  readonly init: Parameters<FetchLike>[1]
}

/// A transport over a `fetch` that answers every request with `respond()` and records the calls.
function transport(respond: () => Response | Promise<Response>, token: string | null = TOKEN) {
  const calls: Call[] = []
  const made = createTransport({
    token: () => token,
    now: () => NOW,
    fetch: async (url, init) => {
      calls.push({ url, init })
      return respond()
    },
  })
  return { calls, transport: made }
}

function answer(status: number, body: unknown = {}, headers: Record<string, string> = {}): () => Response {
  return () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
}

async function failure(run: Promise<unknown>): Promise<GitHubFailure> {
  const error = await run.then(
    () => {
      throw new Error('expected a rejection')
    },
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(GitHubError)
  expect((error as Error).name).toBe('GitHubError')
  return (error as GitHubError).failure
}

const REST = { segments: ['repos', 'example', 'repo', 'compare', 'a...b'] }

describe('the address of a request', () => {
  test('for any text, each segment and query value comes back out of the URL unchanged and the origin stays api.github.com; fails if a slash, a dot, an @ or an escape moves the request', () => {
    const alphabet = ['/', '..', '.', '?', '#', '&', '=', '%', '%2e', '%2F', '@', ':', '\\', ' ', '+', '"', "'", '<', '>', '\n', 'é', '日', '\u{1f600}', 'a', 'Z', '0', '-', '_', '~', ';']
    let seed = 3
    const random = (bound: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % bound
    }
    const piece = () => Array.from({ length: 1 + random(6) }, () => alphabet[random(alphabet.length)]).join('')
    for (let round = 0; round < 500; round++) {
      const segments = Array.from({ length: 1 + random(5) }, piece).filter((segment) => segment !== '.' && segment !== '..')
      const query = Array.from({ length: random(4) }, () => [piece(), piece()] as const)
      if (segments.length === 0) continue
      const url = address(segments, query)
      expect(url.startsWith(`${API}/`)).toBe(true)
      const parsed = new URL(url)
      expect(parsed.origin).toBe('https://api.github.com')
      expect(parsed.username + parsed.password + parsed.hash).toBe('')
      expect(parsed.pathname.split('/').slice(1).map(decodeURIComponent)).toEqual(segments)
      expect([...parsed.searchParams]).toEqual(query.map(([name, value]) => [name, value]))
    }
  })

  test('a segment that a URL parser would drop or climb out of, and text that cannot be encoded, are refused as malformed', () => {
    for (const segments of [['repos', '..', 'x'], ['repos', '.', 'x'], ['repos', '', 'x'], ['repos', '\ud800']]) {
      expect(() => address(segments, [])).toThrow(GitHubError)
    }
    expect(() => address(['repos'], [['ref', '\udfff']])).toThrow(GitHubError)
  })

  test('from a Link header only the after cursor of rel="next" is read, whatever origin the link names', () => {
    const elsewhere = '<https://evil.example/steal?after=AB%2Bc%2F%3D&per_page=100>; rel="next", <https://api.github.com/repositories/1/activity?per_page=100>; rel="first"'
    expect(nextCursor(elsewhere)).toBe('AB+c/=')
    expect(nextCursor('<https://api.github.com/x?page=1>; rel="prev", <https://api.github.com/x?ref=a%2Cb&after=Y3Vyc29y>; rel="next"')).toBe('Y3Vyc29y')
    expect(nextCursor('<https://api.github.com/x?after=one>; rel="last"')).toBeNull()
    expect(nextCursor(null)).toBeNull()
    expect(nextCursor('')).toBeNull()
    // A next page without a cursor is not the end of the list.
    expect(() => nextCursor('<https://api.github.com/x?page=2>; rel="next"')).toThrow(GitHubError)
  })
})

describe('the token', () => {
  test('goes into the Authorization header of a request to api.github.com and nowhere else: not the URL, the body, another header or an error', async () => {
    const { calls, transport: sender } = transport(answer(200, { data: { repository: {} } }))
    await sender.graphql('query($owner:String!){repository(owner:$owner){id}}', { owner: 'example' })
    await sender.json({ segments: ['repos', 'example', 'repo', 'activity'], query: [['ref', 'refs/heads/x']] })
    await sender.bytes({ segments: ['repos', 'example', 'repo', 'git', 'blobs', 'a'.repeat(40)] })
    expect(calls).toHaveLength(3)
    for (const { url, init } of calls) {
      expect(url.startsWith('https://api.github.com/')).toBe(true)
      expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`)
      expect(url).not.toContain(TOKEN)
      expect(init.body ?? '').not.toContain(TOKEN)
      for (const [name, value] of Object.entries(init.headers)) if (name !== 'Authorization') expect(value).not.toContain(TOKEN)
    }
    expect(calls.map(({ init }) => [init.method, init.headers.Accept])).toEqual([
      ['POST', 'application/vnd.github+json'],
      ['GET', 'application/vnd.github+json'],
      ['GET', 'application/vnd.github.raw'],
    ])
    expect(JSON.parse(calls[0].init.body ?? '')).toEqual({
      query: 'query($owner:String!){repository(owner:$owner){id}}',
      variables: { owner: 'example' },
    })

    for (const respond of [answer(401), answer(403), answer(500), answer(200, 'not json')]) {
      const error = await transport(respond).transport.json(REST).catch((reason: unknown) => reason)
      expect(`${String(error)} ${JSON.stringify(error)} ${(error as Error).stack}`).not.toContain(TOKEN)
    }
  })

  test('no token, or text that cannot be a header value, is unauthorized and no request is sent', async () => {
    for (const token of [null, '', 'two words', 'line\nbreak', 'tøken']) {
      const { calls, transport: sender } = transport(answer(200), token)
      expect(await failure(sender.json(REST))).toEqual({ kind: 'unauthorized' })
      expect(await failure(sender.graphql('{viewer{login}}', {}))).toEqual({ kind: 'unauthorized' })
      expect(calls).toHaveLength(0)
    }
  })

  test('is read at each request, so a new token takes effect at once', async () => {
    let token: string | null = null
    const seen: string[] = []
    const sender = createTransport({
      token: () => token,
      now: () => NOW,
      fetch: async (_url, init) => {
        seen.push(init.headers.Authorization)
        return new Response('{}')
      },
    })
    expect(await failure(sender.json(REST))).toEqual({ kind: 'unauthorized' })
    token = 'first'
    await sender.json(REST)
    token = 'second'
    await sender.json(REST)
    expect(seen).toEqual(['Bearer first', 'Bearer second'])
  })
})

describe('every response maps to one failure', () => {
  const rest = (respond: () => Response) => failure(transport(respond).transport.json(REST))
  const graphql = (respond: () => Response) => failure(transport(respond).transport.graphql('{x}', {}))
  /// The failure of an answer that has data: the one its errors amount to for the request as a whole.
  const withData = async (respond: () => Response) => {
    const response = await transport(respond).transport.graphql('{x}', {})
    expect(() => lookupsOf(response, ['t0'])).toThrow(GitHubError)
    return response.failure(response.errors).failure
  }
  const quota = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '1700003600' }

  test('401 is unauthorized', async () => {
    expect(await rest(answer(401, { message: 'Bad credentials' }))).toEqual({ kind: 'unauthorized' })
    expect(await graphql(answer(401, { message: 'Bad credentials' }))).toEqual({ kind: 'unauthorized' })
  })

  test('403 with X-GitHub-SSO, and a GraphQL FORBIDDEN error with it, are sso, even when the quota is used up', async () => {
    const sso = { 'x-github-sso': 'required; url=https://github.com/orgs/example/sso?authorization_request=abc' }
    expect(await rest(answer(403, { message: 'Resource protected by organization SAML enforcement.' }, sso))).toEqual({ kind: 'sso' })
    expect(await rest(answer(403, {}, { ...sso, 'x-ratelimit-remaining': '0' }))).toEqual({ kind: 'sso' })
    const forbidden = { data: { repository: null }, errors: [{ type: 'FORBIDDEN', path: ['repository'], message: 'Resource protected by organization SAML enforcement.' }] }
    expect(await withData(answer(200, forbidden, sso))).toEqual({ kind: 'sso' })
    expect(await graphql(answer(200, { errors: forbidden.errors }, sso))).toEqual({ kind: 'sso' })
  })

  test('403 or 429 with a used-up quota is rate-limited until x-ratelimit-reset', async () => {
    const used = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' }
    expect(await rest(answer(403, { message: 'API rate limit exceeded' }, used))).toEqual({ kind: 'rate-limited', resetAt: 1_700_000_000_000 })
    expect(await rest(answer(429, {}, used))).toEqual({ kind: 'rate-limited', resetAt: 1_700_000_000_000 })
  })

  test('retry-after is counted from the injected now, and a reset that belongs to an unused quota is not the reset time', async () => {
    expect(await rest(answer(429, {}, { 'retry-after': '30' }))).toEqual({ kind: 'rate-limited', resetAt: NOW + 30_000 })
    expect(await rest(answer(403, {}, { 'retry-after': '60', ...quota }))).toEqual({ kind: 'rate-limited', resetAt: NOW + 60_000 })
    // Both apply: the later one is when a request can succeed.
    const both = { 'retry-after': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' }
    expect(await rest(answer(403, {}, both))).toEqual({ kind: 'rate-limited', resetAt: 1_700_000_000_000 })
    expect(await rest(answer(403, {}, { ...both, 'x-ratelimit-reset': '1' }))).toEqual({ kind: 'rate-limited', resetAt: NOW + 60_000 })
  })

  test('a rate limit that gives no time has a null reset: a bare 429, and a 403 that only its message tells from a refusal', async () => {
    expect(await rest(answer(429, {}, quota))).toEqual({ kind: 'rate-limited', resetAt: null })
    const secondary = { message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }
    expect(await rest(answer(403, secondary, quota))).toEqual({ kind: 'rate-limited', resetAt: null })
    expect(await rest(answer(403, {}, { 'retry-after': 'soon' }))).toEqual({ kind: 'rate-limited', resetAt: null })
  })

  test('a GraphQL RATE_LIMITED error is rate-limited with the reset time, with or without data, wherever the error is attached', async () => {
    const used = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' }
    const error = { type: 'RATE_LIMITED', message: 'API rate limit exceeded for user ID 1.' }
    expect(await graphql(answer(200, { errors: [error] }, used))).toEqual({ kind: 'rate-limited', resetAt: 1_700_000_000_000 })
    const onAlias = { data: { repository: { t0: null } }, errors: [{ ...error, path: ['repository', 't0'] }] }
    expect(await graphql(answer(200, onAlias, { 'x-ratelimit-reset': '1700000000' }))).toEqual({ kind: 'rate-limited', resetAt: 1_700_000_000_000 })
    expect(await graphql(answer(200, { errors: [error] }))).toEqual({ kind: 'rate-limited', resetAt: null })
  })

  test('a GraphQL limit answered 200 without the RATE_LIMITED type is still rate-limited: an untyped error or a REST message that names a limit, or any answer without data that comes with a wait or a used-up quota', async () => {
    const used = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' }
    const wait = { ...quota, 'retry-after': '60' }
    const primary = { errors: [{ message: 'API rate limit exceeded for user ID 1.' }] }
    const secondary = { errors: [{ message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }] }
    expect(await graphql(answer(200, primary, used))).toEqual({ kind: 'rate-limited', resetAt: 1_700_000_000_000 })
    expect(await graphql(answer(200, secondary, wait))).toEqual({ kind: 'rate-limited', resetAt: NOW + 60_000 })
    expect(await graphql(answer(200, { data: null, ...secondary }, quota))).toEqual({ kind: 'rate-limited', resetAt: null })
    const restShaped = { documentation_url: 'https://docs.github.com/', message: 'You have exceeded a secondary rate limit.' }
    expect(await graphql(answer(200, restShaped, wait))).toEqual({ kind: 'rate-limited', resetAt: NOW + 60_000 })
    expect(await graphql(answer(200, { errors: [{ message: 'Something went wrong' }] }, wait))).toEqual({ kind: 'rate-limited', resetAt: NOW + 60_000 })
    expect(await graphql(answer(200, {}, used))).toEqual({ kind: 'rate-limited', resetAt: 1_700_000_000_000 })
  })

  test('a secondary limit of the RATE_LIMITED type ends with the wait GitHub asks for, not with the reset of a quota that is not used up', async () => {
    const error = { type: 'RATE_LIMITED', message: 'You have exceeded a secondary rate limit.' }
    expect(await graphql(answer(200, { errors: [error] }, { ...quota, 'retry-after': '60' }))).toEqual({ kind: 'rate-limited', resetAt: NOW + 60_000 })
  })

  test('the headers alone make no limit of an answer that has data, nor does a message turn a typed refusal into one', async () => {
    const used = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' }
    const lookup = { data: { repository: { t0: null } }, errors: [{ type: 'NOT_FOUND', path: ['repository', 't0'], message: 'Could not resolve' }] }
    const response = await transport(answer(200, lookup, used)).transport.graphql('{x}', {})
    expect(lookupsOf(response, ['t0']).failed).toEqual(new Set(['t0']))
    const forbidden = { errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }] }
    expect(await graphql(answer(200, forbidden, used))).toEqual({ kind: 'forbidden' })
    expect(await graphql(answer(200, { errors: [{ message: 'Something went wrong' }] }, quota))).toEqual({ kind: 'graphql', messages: ['Something went wrong'] })
    expect(await graphql(answer(200, { message: 'unexpected' }, quota))).toEqual({ kind: 'malformed' })
  })

  test('any other 403, and a GraphQL FORBIDDEN error without the SSO header, are forbidden', async () => {
    expect(await rest(answer(403, { message: 'Resource not accessible by personal access token' }, quota))).toEqual({ kind: 'forbidden' })
    const errors = [{ type: 'FORBIDDEN', path: ['repository'], message: 'Resource not accessible by integration' }]
    expect(await withData(answer(200, { data: { repository: null }, errors }, quota))).toEqual({ kind: 'forbidden' })
    expect(await graphql(answer(200, { errors }, quota))).toEqual({ kind: 'forbidden' })
  })

  test('404, and a GraphQL NOT_FOUND error on the repository or the pull request, are not-found', async () => {
    expect(await rest(answer(404, { message: 'Not Found' }, quota))).toEqual({ kind: 'not-found' })
    const repository = { data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: ['repository'], message: 'Could not resolve to a Repository' }] }
    const pull = { data: { repository: { pullRequest: null } }, errors: [{ type: 'NOT_FOUND', path: ['repository', 'pullRequest'], message: 'Could not resolve to a PullRequest' }] }
    for (const body of [repository, pull]) expect(await withData(answer(200, body, quota))).toEqual({ kind: 'not-found' })
  })

  test('a fetch that rejects is network; with the signal aborted it is aborted, and an aborted signal sends nothing', async () => {
    const failing = createTransport({ token: () => TOKEN, now: () => NOW, fetch: () => Promise.reject(new TypeError('fetch failed')) })
    expect(await failure(failing.json(REST))).toEqual({ kind: 'network' })

    const controller = new AbortController()
    const during = createTransport({
      token: () => TOKEN,
      now: () => NOW,
      fetch: () => {
        controller.abort()
        return Promise.reject(new DOMException('aborted', 'AbortError'))
      },
    })
    expect(await failure(during.json({ ...REST, signal: controller.signal }))).toEqual({ kind: 'aborted' })

    const { calls, transport: sender } = transport(answer(200))
    expect(await failure(sender.json({ ...REST, signal: controller.signal }))).toEqual({ kind: 'aborted' })
    expect(await failure(sender.graphql('{x}', {}, controller.signal))).toEqual({ kind: 'aborted' })
    expect(calls).toHaveLength(0)
  })

  test('a body that breaks off is network, or aborted when the signal aborted', async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError('terminated'))
          },
        }),
      )
    expect(await failure(transport(broken).transport.json(REST))).toEqual({ kind: 'network' })
    expect(await failure(transport(broken).transport.bytes(REST))).toEqual({ kind: 'network' })
    const controller = new AbortController()
    const { transport: sender } = transport(() => {
      controller.abort()
      return broken()
    })
    expect(await failure(sender.bytes({ ...REST, signal: controller.signal }))).toEqual({ kind: 'aborted' })
  })

  test('any other status is http with that status', async () => {
    for (const status of [400, 409, 422, 451, 500, 502, 504]) {
      expect(await rest(answer(status, 'oops', quota))).toEqual({ kind: 'http', status })
    }
  })

  test('GraphQL errors with no data are graphql, with their messages', async () => {
    const errors = [{ message: 'Variable $o0 of type GitObjectID! was provided invalid value' }, { message: 'second' }]
    expect(await graphql(answer(200, { errors }))).toEqual({ kind: 'graphql', messages: [errors[0].message, 'second'] })
    expect(await graphql(answer(200, { data: null, errors }))).toEqual({ kind: 'graphql', messages: [errors[0].message, 'second'] })
  })

  test('a body that does not parse, or lacks what the endpoint returns, is malformed', async () => {
    expect(await rest(answer(200, '<html>'))).toEqual({ kind: 'malformed' })
    for (const body of ['<html>', '[]', 'null', '{}', '{"data":null}', '{"data":[]}', '{"data":{},"errors":{}}']) {
      expect(await graphql(answer(200, body))).toEqual({ kind: 'malformed' })
    }
  })

  test('an answer that fetch followed to another origin is refused, not read', async () => {
    const moved = () => {
      const response = new Response('{"data":{"repository":{}}}')
      Object.defineProperty(response, 'url', { value: 'https://elsewhere.example/graphql' })
      return response
    }
    expect(await failure(transport(moved).transport.json(REST))).toEqual({ kind: 'malformed' })
    const within = () => {
      const response = new Response('{"ok":true}')
      Object.defineProperty(response, 'url', { value: 'https://api.github.com/repositories/1/compare/a...b' })
      return response
    }
    expect((await transport(within).transport.json(REST)).body).toEqual({ ok: true })
    const lookalike = () => {
      const response = new Response('{}')
      Object.defineProperty(response, 'url', { value: 'https://api.github.com.evil.example/x' })
      return response
    }
    expect(await failure(transport(lookalike).transport.json(REST))).toEqual({ kind: 'malformed' })
  })
})

describe('errors about single lookups', () => {
  test('an error whose path names an alias fails that alias alone; any other error fails the request', async () => {
    const body = {
      data: { repository: { t0: null, t1: { oid: 'x' }, t2: null } },
      errors: [
        { type: 'SERVICE_UNAVAILABLE', path: ['repository', 't0'], message: 'a' },
        { type: 'NOT_FOUND', path: ['repository', 't2', 'entries', 3, 'size'], message: 'b' },
      ],
    }
    const response = await transport(answer(200, body)).transport.graphql('{x}', {})
    const { repository, failed } = lookupsOf(response, ['t0', 't1', 't2'])
    expect([...failed].sort()).toEqual(['t0', 't2'])
    expect(repository.t1).toEqual({ oid: 'x' })

    for (const path of [undefined, [], ['repository'], ['repository', 'other'], ['viewer', 't0'], ['repository', 0]]) {
      const whole = await transport(answer(200, { ...body, errors: [{ path, message: 'whole' }] })).transport.graphql('{x}', {})
      expect(() => lookupsOf(whole, ['t0', 't1', 't2'])).toThrow(GitHubError)
    }
    const noRepository = await transport(answer(200, { data: { repository: null } })).transport.graphql('{x}', {})
    expect(() => lookupsOf(noRepository, ['t0'])).toThrow(GitHubError)
  })
})

describe('the cache mode', () => {
  test("a request that asks for 'no-store' is fetched with it, and a request that does not names no cache mode; fails if the browser may answer the first from its cache", async () => {
    const { calls, transport: sender } = transport(answer(200, []))
    await sender.json({ segments: ['repos', 'example', 'repo', 'activity'], cache: 'no-store' })
    await sender.json({ segments: ['repos', 'example', 'repo', 'compare', 'a...b'] })
    await sender.bytes({ segments: ['repos', 'example', 'repo', 'git', 'blobs', 'a'.repeat(40)] })
    expect(calls.map(({ init }) => ('cache' in init ? init.cache : 'unset'))).toEqual(['no-store', 'unset', 'unset'])
  })
})
