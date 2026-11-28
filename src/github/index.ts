import { createBlobSource } from './blobs.ts'
import { createCache } from './cache.ts'
import type { Context } from './context.ts'
import { cachedPullRequest, loadPullRequest } from './pull-request.ts'
import { mergeBase, renamesBetween, version } from './ranges.ts'
import { createTransport } from './request.ts'
import { createTreeSource } from './trees.ts'
import type { GitHub, GitHubOptions } from './types.ts'

export { createIdbStore, createMemoryStore } from './store.ts'

/// The client for https://api.github.com. Every request it makes goes through
/// one transport, and every stored answer through one guarded cache. Each
/// call, and each source, writes to the cache only while the user it started
/// for is still signed in.
export function createGitHub(options: GitHubOptions): GitHub {
  const now = options.now ?? Date.now
  const transport = createTransport({ token: options.token, fetch: options.fetch, now })
  const cache = createCache(options.store, options.token)
  const context = (): Context => ({ transport, cache: cache.begin(), ids: options.ids, now })
  return {
    cachedPullRequest: (pr) => cachedPullRequest(context(), pr),
    pullRequest: (pr, signal) => loadPullRequest(context(), pr, signal),
    mergeBase: (repo, tip, head, signal) => mergeBase(context(), repo, tip, head, signal),
    version: (repo, tip, head, signal) => version(context(), repo, tip, head, signal),
    renamesBetween: (repo, from, to, signal) => renamesBetween(context(), repo, from, to, signal),
    trees: (repo, signal, ahead) => createTreeSource(context(), repo, signal, ahead),
    blobs: (repo, signal) => createBlobSource(context(), repo, signal),
    forget: () => cache.clear(),
  }
}
