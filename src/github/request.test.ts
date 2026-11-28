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
  /// The failure of an answer that has data: the one its errors amount to for the request as a whole.
  const withData = async (respond: () => Response) => {
    const response = await transport(respond).transport.graphql('{x}', {})
    expect(() => lookupsOf(response, ['t0'])).toThrow(GitHubError)
    return response.failure(response.errors).failure
  }
  const via = {
    rest: (respond: () => Response) => failure(transport(respond).transport.json(REST)),
    graphql: (respond: () => Response) => failure(transport(respond).transport.graphql('{x}', {})),
    withData,
  }
  type Row = readonly [keyof typeof via, () => Response, GitHubFailure]
  const check = async (rows: readonly Row[]) => {
    for (const [index, [how, respond, expected]] of rows.entries()) expect(await via[how](respond), `row ${index}`).toEqual(expected)
  }
  const quota = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '1700003600' }
  const used = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' }
  const wait = { ...quota, 'retry-after': '60' }
  const limited = (resetAt: number | null): GitHubFailure => ({ kind: 'rate-limited', resetAt })
  const RESET = 1_700_000_000_000

  test('a status, or a typed GraphQL error, gives its failure; SSO wins over a used-up quota', async () => {
    const sso = { 'x-github-sso': 'required; url=https://github.com/orgs/example/sso?authorization_request=abc' }
    const ssoErrors = [{ type: 'FORBIDDEN', path: ['repository'], message: 'Resource protected by organization SAML enforcement.' }]
    const forbidden = [{ type: 'FORBIDDEN', path: ['repository'], message: 'Resource not accessible by integration' }]
    const repository = { data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: ['repository'], message: 'Could not resolve to a Repository' }] }
    const pull = { data: { repository: { pullRequest: null } }, errors: [{ type: 'NOT_FOUND', path: ['repository', 'pullRequest'], message: 'Could not resolve to a PullRequest' }] }
    const errors = [{ message: 'Variable $o0 of type GitObjectID! was provided invalid value' }, { message: 'second' }]
    const messages = { kind: 'graphql', messages: [errors[0].message, 'second'] } as const
    await check([
      ['rest', answer(401, { message: 'Bad credentials' }), { kind: 'unauthorized' }],
      ['graphql', answer(401, { message: 'Bad credentials' }), { kind: 'unauthorized' }],
      ['rest', answer(403, { message: 'Resource protected by organization SAML enforcement.' }, sso), { kind: 'sso' }],
      ['rest', answer(403, {}, { ...sso, 'x-ratelimit-remaining': '0' }), { kind: 'sso' }],
      ['withData', answer(200, { data: { repository: null }, errors: ssoErrors }, sso), { kind: 'sso' }],
      ['graphql', answer(200, { errors: ssoErrors }, sso), { kind: 'sso' }],
      ['rest', answer(403, { message: 'Resource not accessible by personal access token' }, quota), { kind: 'forbidden' }],
      ['withData', answer(200, { data: { repository: null }, errors: forbidden }, quota), { kind: 'forbidden' }],
      ['graphql', answer(200, { errors: forbidden }, quota), { kind: 'forbidden' }],
      ['rest', answer(404, { message: 'Not Found' }, quota), { kind: 'not-found' }],
      ['withData', answer(200, repository, quota), { kind: 'not-found' }],
      ['withData', answer(200, pull, quota), { kind: 'not-found' }],
      ...[400, 409, 422, 451, 500, 502, 504].map((status): Row => ['rest', answer(status, 'oops', quota), { kind: 'http', status }]),
      ['graphql', answer(200, { errors }), messages],
      ['graphql', answer(200, { data: null, errors }), messages],
      ['rest', answer(200, '<html>'), { kind: 'malformed' }],
      ...['<html>', '[]', 'null', '{}', '{"data":null}', '{"data":[]}', '{"data":{},"errors":{}}'].map((body): Row => ['graphql', answer(200, body), { kind: 'malformed' }]),
    ])
  })

  test('every rate limit is rate-limited, until the later of the used-up quota’s reset and the wait asked for, or null when neither is given', async () => {
    const rateLimited = { type: 'RATE_LIMITED', message: 'API rate limit exceeded for user ID 1.' }
    const secondaryMessage = 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.'
    const secondary = { errors: [{ message: secondaryMessage }] }
    const both = { 'retry-after': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' }
    await check([
      ['rest', answer(403, { message: 'API rate limit exceeded' }, used), limited(RESET)],
      ['rest', answer(429, {}, used), limited(RESET)],
      ['rest', answer(429, {}, { 'retry-after': '30' }), limited(NOW + 30_000)],
      // The reset of a quota that is not used up is not when a request can succeed.
      ['rest', answer(403, {}, { 'retry-after': '60', ...quota }), limited(NOW + 60_000)],
      ['rest', answer(403, {}, both), limited(RESET)],
      // A reset in the past: the wait decides.
      ['rest', answer(403, {}, { ...both, 'x-ratelimit-reset': '1' }), limited(NOW + 60_000)],
      ['rest', answer(429, {}, quota), limited(null)],
      ['rest', answer(403, { message: secondaryMessage }, quota), limited(null)],
      ['rest', answer(403, {}, { 'retry-after': 'soon' }), limited(null)],
      ['graphql', answer(200, { errors: [rateLimited] }, used), limited(RESET)],
      ['graphql', answer(200, { data: { repository: { t0: null } }, errors: [{ ...rateLimited, path: ['repository', 't0'] }] }, { 'x-ratelimit-reset': '1700000000' }), limited(RESET)],
      ['graphql', answer(200, { errors: [rateLimited] }), limited(null)],
      ['graphql', answer(200, { errors: [{ type: 'RATE_LIMITED', message: 'You have exceeded a secondary rate limit.' }] }, wait), limited(NOW + 60_000)],
      // Answered 200 without the RATE_LIMITED type.
      ['graphql', answer(200, { errors: [{ message: 'API rate limit exceeded for user ID 1.' }] }, used), limited(RESET)],
      ['graphql', answer(200, secondary, wait), limited(NOW + 60_000)],
      ['graphql', answer(200, { data: null, ...secondary }, quota), limited(null)],
      ['graphql', answer(200, { documentation_url: 'https://docs.github.com/', message: 'You have exceeded a secondary rate limit.' }, wait), limited(NOW + 60_000)],
      ['graphql', answer(200, { errors: [{ message: 'Something went wrong' }] }, wait), limited(NOW + 60_000)],
      ['graphql', answer(200, {}, used), limited(RESET)],
    ])
  })

  test('the headers alone make no limit of an answer that has data, nor does a message turn a typed refusal into one', async () => {
    const lookup = { data: { repository: { t0: null } }, errors: [{ type: 'NOT_FOUND', path: ['repository', 't0'], message: 'Could not resolve' }] }
    const response = await transport(answer(200, lookup, used)).transport.graphql('{x}', {})
    expect(lookupsOf(response, ['t0']).failed).toEqual(new Set(['t0']))
    await check([
      ['graphql', answer(200, { errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }] }, used), { kind: 'forbidden' }],
      ['graphql', answer(200, { errors: [{ message: 'Something went wrong' }] }, quota), { kind: 'graphql', messages: ['Something went wrong'] }],
      ['graphql', answer(200, { message: 'unexpected' }, quota), { kind: 'malformed' }],
    ])
  })

  test('a fetch that rejects, or a body that breaks off, is network; with the signal aborted it is aborted, and an aborted signal sends nothing', async () => {
    const failing = createTransport({ token: () => TOKEN, now: () => NOW, fetch: () => Promise.reject(new TypeError('fetch failed')) })
    expect(await failure(failing.json(REST))).toEqual({ kind: 'network' })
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
    const during = createTransport({
      token: () => TOKEN,
      now: () => NOW,
      fetch: () => {
        controller.abort()
        return Promise.reject(new DOMException('aborted', 'AbortError'))
      },
    })
    expect(await failure(during.json({ ...REST, signal: controller.signal }))).toEqual({ kind: 'aborted' })
    const breaking = new AbortController()
    const { transport: reading } = transport(() => {
      breaking.abort()
      return broken()
    })
    expect(await failure(reading.bytes({ ...REST, signal: breaking.signal }))).toEqual({ kind: 'aborted' })

    const { calls, transport: sender } = transport(answer(200))
    expect(await failure(sender.json({ ...REST, signal: controller.signal }))).toEqual({ kind: 'aborted' })
    expect(await failure(sender.graphql('{x}', {}, controller.signal))).toEqual({ kind: 'aborted' })
    expect(calls).toHaveLength(0)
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
