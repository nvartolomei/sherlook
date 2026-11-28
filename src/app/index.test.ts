import { afterEach, expect, it, vi } from 'vitest'
import { createFakeGitHub } from '../testing/fake-github.ts'
import { createMemoryRepo, lines } from '../testing/repo.ts'
import * as app from './index.ts'
import type { AppModule } from './types.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('exports the app module under the contract’s names, and the size budget', () => {
  const module: AppModule = app
  expect(Object.keys(module).sort()).toEqual([
    'MAX_BLOB_BYTES',
    'createBrowserSession',
    'createSession',
    'parsePullRequestUrl',
    'pullRequestUrl',
  ])
  expect(app.MAX_BLOB_BYTES).toBe(4 * 1024 * 1024)
})

it('joins the real modules to the browser: a page opened on a link shows its comparison and names its heads', async () => {
  const repo = createMemoryRepo()
  const base = repo.add({ 'notes.txt': lines(5) })
  const head = repo.add({ 'notes.txt': lines(6) }, { parents: [base] })
  const pr = { repo: { owner: 'example', name: 'repo' }, number: 7 }
  const fake = createFakeGitHub(pr.repo, repo)
  fake.addPullRequest({
    pr,
    title: 'One push',
    author: 'ada',
    state: 'OPEN',
    createdAt: 2_000,
    closedAt: null,
    mergedAt: null,
    baseRefName: 'main',
    baseRefOid: base,
    headRefName: 'feature',
    headRefOid: head,
    headRepository: pr.repo,
    commitCount: 1,
    events: [],
    activity: [{ kind: 'created', before: null, after: head, at: 1_000, actor: 'ada' }],
  })

  const stored = new Map([['gh_token', 'a-token']])
  const location = { pathname: '/sherlook/', search: `?pull=${app.pullRequestUrl(pr)}` }
  const replaced: string[] = []
  vi.stubGlobal('fetch', fake.fetch)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  })
  vi.stubGlobal('window', {
    location,
    history: {
      pushState: () => {
        throw new Error('a default must not add an entry')
      },
      replaceState: (_data: unknown, _unused: string, url: string) => {
        replaced.push(url)
        location.search = url.slice(url.indexOf('?'))
      },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  })

  const session = app.createBrowserSession()
  const result = async () => {
    for (let turn = 0; turn < 2000; turn++) {
      const { pull } = session.getView()
      const shown = pull.kind === 'pull' ? pull.comparison : null
      if (shown?.kind === 'named' && shown.result.state !== 'pending' && shown.result.state !== 'loading') {
        return shown.result
      }
      await new Promise((resume) => setTimeout(resume, 0))
    }
    throw new Error('the page showed no result')
  }
  const shown = await result()
  session.dispose()

  expect(shown.state === 'ready' && shown.comparison.commits).toEqual({ b1: base, h1: base, b2: base, h2: head })
  expect(replaced).toEqual([`/sherlook/?pull=${app.pullRequestUrl(pr)}&commit=${head}&base=none`])
  expect(JSON.parse(stored.get('recent_prs') ?? '[]')).toEqual([{ url: app.pullRequestUrl(pr), title: 'One push' }])
  expect(fake.requests.every((request) => request.url.startsWith('https://api.github.com/'))).toBe(true)
})
