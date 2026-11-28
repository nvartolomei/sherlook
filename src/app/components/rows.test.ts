import { describe, expect, it } from 'vitest'
import type { Row } from '../../core/types.ts'
import type { ViewName } from '../types.ts'
import { rowAt, rowOf, samePaths } from './comparison-test-support.ts'
import { CLOSED, choicesFor, fileIn, flipped, knownSides, locate, openedParts, pathOf, sidesOf, viewOfRow, withOpened } from './rows.ts'
import type { Entry, Lists, Opened } from './rows.ts'

const entry = (row: Row): Entry => ({ planned: row, row })
const changed = (path: string) => rowOf('changed', path)

// One pull request seen in its three views. Under 'new' and 'old' the roles
// b2 and h2 hold the side's base and head, and b1 and h1 its base again.
// - kept.ts: at one path everywhere, changed by both versions.
// - a.ts: renamed by the old version to b.ts and by the new one to c.ts.
// - gone.ts: removed by the new version, untouched by the old one.
// - added.ts: added by the new version alone.
const INTERDIFF = [
  rowAt(changed('kept.ts'), samePaths('kept.ts')),
  rowAt(changed('c.ts'), { base: 'a.ts', upstream: 'a.ts', old: 'b.ts', new: 'c.ts' }),
  rowAt(changed('gone.ts'), { base: 'gone.ts', upstream: 'gone.ts', old: 'gone.ts', new: null }),
  rowAt(changed('added.ts'), { base: null, upstream: null, old: null, new: 'added.ts' }),
].map(entry)
const NEW = [
  rowAt(changed('kept.ts'), samePaths('kept.ts')),
  rowAt(changed('c.ts'), { base: 'a.ts', upstream: 'a.ts', old: 'a.ts', new: 'c.ts' }),
  rowAt(changed('gone.ts'), { base: 'gone.ts', upstream: 'gone.ts', old: 'gone.ts', new: null }),
  rowAt(changed('added.ts'), { base: null, upstream: null, old: null, new: 'added.ts' }),
].map(entry)
const OLD = [
  rowAt(changed('kept.ts'), samePaths('kept.ts')),
  rowAt(changed('b.ts'), { base: 'a.ts', upstream: 'a.ts', old: 'a.ts', new: 'b.ts' }),
].map(entry)
const ALL: Lists = { interdiff: INTERDIFF, new: NEW, old: OLD }

/// The path a lookup lands on, 'absent', 'unknown', or 'waiting for <view>'.
function landing(from: ViewName, at: number, to: ViewName, lists: Lists = ALL): string {
  const source = lists[from]?.[at]
  if (source === undefined) throw new Error(`no row ${at} in ${from}`)
  const found = locate(sidesOf(from, source), to, lists)
  if (found.kind === 'found') return found.entry.planned.path
  return found.kind === 'waiting' ? `waiting for ${found.view}` : found.kind
}

describe('the same file in another view', () => {
  it('finds each row of the interdiff in each own diff by the side they share, a renamed file at its own path there; a match by equal path strings falsifies it', () => {
    expect(INTERDIFF.map((_, index) => landing('interdiff', index, 'new'))).toEqual(['kept.ts', 'c.ts', 'gone.ts', 'added.ts'])
    expect(INTERDIFF.map((_, index) => landing('interdiff', index, 'old'))).toEqual(['kept.ts', 'b.ts', 'absent', 'absent'])
    expect(NEW.map((_, index) => landing('new', index, 'interdiff'))).toEqual(['kept.ts', 'c.ts', 'gone.ts', 'added.ts'])
    expect(OLD.map((_, index) => landing('old', index, 'interdiff'))).toEqual(['kept.ts', 'c.ts'])
  })

  it('finds a file that a side removed by its path at that side\'s base, where its head holds none', () => {
    const gone = sidesOf('interdiff', INTERDIFF[2])
    expect(gone.new).toEqual({ base: 'gone.ts', head: null })
    expect(fileIn(gone, 'new', NEW)).toEqual({ kind: 'found', entry: NEW[2] })
  })

  it('goes from one own diff to the other only through the interdiff, and waits for it when it is not there, even for a file at one path everywhere', () => {
    expect(NEW.map((_, index) => landing('new', index, 'old'))).toEqual(['kept.ts', 'b.ts', 'absent', 'absent'])
    expect(OLD.map((_, index) => landing('old', index, 'new'))).toEqual(['kept.ts', 'c.ts'])
    const without: Lists = { new: NEW, old: OLD }
    expect(landing('new', 0, 'old', without)).toBe('waiting for interdiff')
    expect(landing('old', 1, 'new', without)).toBe('waiting for interdiff')
  })

  it('waits for the list of the view asked for when it is not at hand', () => {
    expect(landing('interdiff', 0, 'old', { interdiff: INTERDIFF })).toBe('waiting for old')
  })

  it('reads a base only where the row holds a file there: a path a row only reads at its base matches nothing', () => {
    // The new version adds x.ts at a path its base has no file at.
    const added = rowAt(changed('x.ts'), { base: null, upstream: null, old: null, new: 'x.ts' })
    const readOnly = { ...rowAt(changed('x.ts'), samePaths('x.ts')), slots: { ...added.slots, o: null, a: null, u: null } }
    expect(sidesOf('new', entry(readOnly)).new).toEqual({ base: null, head: 'x.ts' })
  })

  it('reads no base from a row that is not computed yet, and says "unknown" rather than "absent" while such a row may be the file', () => {
    const planned = rowAt(changed('gone.ts'), { base: 'gone.ts', upstream: 'gone.ts', old: 'gone.ts', new: null })
    const unloaded: Entry = { planned, row: null }
    expect(sidesOf('new', unloaded).new).toEqual({ base: null, head: null })
    expect(fileIn(sidesOf('interdiff', INTERDIFF[2]), 'new', [NEW[0], unloaded])).toEqual({ kind: 'unknown' })
    expect(fileIn(sidesOf('interdiff', INTERDIFF[2]), 'new', [NEW[0]])).toEqual({ kind: 'absent' })
  })

  it('learns every side of a file from the lists at hand, so a file picked in one own diff is found in the other once the interdiff has been seen', () => {
    const picked = sidesOf('new', NEW[1])
    expect(picked.old).toBeUndefined()
    const known = knownSides(picked, { new: NEW, interdiff: INTERDIFF })
    expect(known.old).toEqual({ base: 'a.ts', head: 'b.ts' })
    expect(locate(known, 'old', { old: OLD })).toEqual({ kind: 'found', entry: OLD[1] })
    expect(pathOf(known)).toBe('c.ts')
  })
})

describe('the choices among the files', () => {
  const choices = choicesFor(null, 'pair', 'interdiff')

  it('starts with no choice, and keeps none under other sides', () => {
    expect(choices).toEqual({ sides: 'pair', view: 'interdiff', overrides: {}, opened: {}, picked: null })
    const made = { ...flipped(choices, 'kept.ts', 'new', 'interdiff'), picked: sidesOf('interdiff', INTERDIFF[0]) }
    expect(choicesFor(made, 'other pair', 'interdiff')).toEqual({ sides: 'other pair', view: 'interdiff', overrides: {}, opened: {}, picked: null })
  })

  it('sets a row to a view with the view it drew at the press, and back to the default by a press on the default', () => {
    const once = flipped(choices, 'kept.ts', 'old', 'interdiff')
    expect(viewOfRow(once, 'kept.ts')).toBe('old')
    expect(viewOfRow(once, 'c.ts')).toBe('interdiff')
    expect(flipped(once, 'kept.ts', 'new', 'old').overrides).toEqual({ 'kept.ts': { view: 'new', prior: 'old' } })
    expect(flipped(once, 'kept.ts', 'interdiff', 'old').overrides).toEqual({})
  })

  it('ends every override and everything opened under another default, and keeps the picked file', () => {
    const picked = sidesOf('interdiff', INTERDIFF[1])
    const made = { ...withOpened(flipped(choices, 'kept.ts', 'old', 'interdiff'), 'c.ts', 'interdiff', 'delta', OPEN), picked }
    expect(choicesFor(made, 'pair', 'new')).toEqual({ sides: 'pair', view: 'new', overrides: {}, opened: {}, picked })
    expect(choicesFor(made, 'pair', 'interdiff')).toBe(made)
  })

  it('keys a row by its key in the default list, so two rows that share a path are set apart', () => {
    const twice = flipped(flipped(choices, 'k1', 'new', 'interdiff'), 'k2', 'old', 'interdiff')
    expect([viewOfRow(twice, 'k1'), viewOfRow(twice, 'k2')]).toEqual(['new', 'old'])
  })

  it('keeps what a row opened for the view it drew and the diff it opened in, until the row is flipped', () => {
    const open = withOpened(choices, 'kept.ts', 'interdiff', 'delta', OPEN)
    expect(openedParts(open, 'kept.ts', 'interdiff')).toEqual({ delta: OPEN })
    expect(openedParts(withOpened(open, 'kept.ts', 'interdiff', 'b2', CLOSED), 'kept.ts', 'interdiff')).toEqual({ delta: OPEN, b2: CLOSED })
    expect(openedParts(open, 'kept.ts', 'old')).toEqual({})
    expect(openedParts(open, 'c.ts', 'interdiff')).toEqual({})
    expect(openedParts(withOpened(open, 'kept.ts', 'old', 'b2', OPEN), 'kept.ts', 'interdiff')).toEqual({})
    expect(openedParts(flipped(open, 'kept.ts', 'interdiff', 'interdiff'), 'kept.ts', 'interdiff')).toEqual({})
  })
})

const OPEN: Opened = { above: 20, below: 0, gaps: [2] }
