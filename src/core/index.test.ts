import { describe, expect, it } from 'vitest'
import * as core from './index.ts'
import type { CommitSha, Core } from './types.ts'

describe('the core module', () => {
  it('exports the functions of the Core interface under its names', () => {
    const module: Core = core
    expect(Object.keys(module).sort()).toEqual(['BATCH_BLOBS', 'CONTEXT_LINES', 'MAX_EDIT_DISTANCE', 'commitSha', 'compare', 'emptyVersion', 'objectId', 'pairCommits', 'rowInFull', 'splitLines'])
  })

  it('states its constants: the edit budget is a count, a hunk has three lines of context, a batch has 100 blobs or 8 MiB', () => {
    expect([core.MAX_EDIT_DISTANCE, core.CONTEXT_LINES, core.BATCH_BLOBS]).toEqual([6000, 3, 100])
  })

  it('makes the empty version at a base: the base as its own head', () => {
    const base = 'a'.repeat(40) as CommitSha
    expect(core.emptyVersion(base)).toEqual({ base, head: base })
  })
})
