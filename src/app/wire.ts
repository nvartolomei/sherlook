/// The one place where the real modules are joined.

import * as core from '../core/index.ts'
import { createGitHub, createIdbStore } from '../github/index.ts'
import * as history from '../history/index.ts'
import { createBrowserNavigation, createBrowserSettings, createBrowserTimers } from './browser.ts'
import { createSession } from './session.ts'
import type { Session } from './types.ts'

/// The size budget: a row that needs a larger blob is not compared until
/// the reviewer asks for it.
export const MAX_BLOB_BYTES = 4 * 1024 * 1024

/// The session of the real page: real modules, `window`, localStorage, IndexedDB.
export function createBrowserSession(): Session {
  const settings = createBrowserSettings()
  const github = createGitHub({ token: settings.token, store: createIdbStore(), ids: core })
  return createSession({
    core,
    history,
    github,
    navigation: createBrowserNavigation(),
    settings,
    timers: createBrowserTimers(),
    maxBlobBytes: MAX_BLOB_BYTES,
  })
}
