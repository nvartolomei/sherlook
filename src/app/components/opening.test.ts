import { describe, expect, it } from 'vitest'
import type { Delta, DiffLine, Hunk } from '../../core/types.ts'
import { added, context, random, removed } from './comparison-test-support.ts'
import { cutOf } from './opening.ts'
import type { Cut, Fold } from './opening.ts'
import { CLOSED } from './rows.ts'
import type { Opened } from './rows.ts'

/// A file's every line, as a row in full gives them: mostly unchanged, the
/// left side numbered now in H1 and now in B2, as an interdiff numbers it.
function fileOf(next: () => number, length: number): DiffLine[] {
  const lines: DiffLine[] = []
  let [left, right] = [0, 0]
  for (let at = 0; at < length; at++) {
    const roll = next()
    if (roll < 0.08) lines.push(removed(`r${at}\n`, ++left))
    else if (roll < 0.16) lines.push(added(`a${at}\n`, ++right))
    else lines.push(context(`c${at}\n`, 100 + ++left, ++right, roll < 0.5 ? 'b2' : 'h1'))
  }
  return lines
}

/// The hunks a diff gives of `file`: its changed lines with three unchanged lines on each side.
function hunksOf(file: readonly DiffLine[]): Hunk[] {
  const near = (at: number) => file.some((line, other) => line.op !== 'context' && Math.abs(other - at) <= 3)
  const hunks: Hunk[] = []
  let run: DiffLine[] = []
  for (const [at, line] of file.entries()) {
    if (near(at)) {
      run.push(line)
    } else if (run.length > 0) {
      hunks.push({ lines: run })
      run = []
    }
  }
  if (run.length > 0) hunks.push({ lines: run })
  return hunks
}

/// The diff of `file` as a comparison gives it: its hunks, and the number of the right file's last line.
function deltaOf(file: readonly DiffLine[], hunks: readonly Hunk[]): Extract<Delta, { kind: 'lines' }> {
  const rightEnd = file.filter((line) => line.op !== 'removed').length
  return { kind: 'lines', hunks, added: 0, addedFromUpstream: 0, removed: 0, rightEnd }
}

function drawn(cut: Cut, hunks: readonly Hunk[]): DiffLine[] {
  return cut.segments.flatMap((segment) =>
    segment.kind === 'hunk' ? hunks[segment.index].lines : segment.kind === 'lines' ? segment.lines : [],
  )
}

function folds(cut: Cut): Fold[] {
  return cut.segments.flatMap((segment) => (segment.kind === 'fold' ? [segment.fold] : []))
}

function files(): { file: DiffLine[]; hunks: Hunk[]; delta: Extract<Delta, { kind: 'lines' }> }[] {
  const next = random(7)
  const made = Array.from({ length: 300 }, () => fileOf(next, 1 + Math.floor(next() * 160)))
  return made
    .map((file) => ({ file, hunks: hunksOf(file) }))
    .filter(({ hunks }) => hunks.length > 0)
    .map(({ file, hunks }) => ({ file, hunks, delta: deltaOf(file, hunks) }))
}

/// Opens every place of `delta`'s diff of `file` by pressing, at each fold in turn, what `choose` picks, and counts the presses.
function openAll(file: readonly DiffLine[], delta: Extract<Delta, { kind: 'lines' }>, choose: (fold: Fold) => Opened | null) {
  let open: Opened = CLOSED
  let presses = 0
  for (let fold = folds(cutOf(delta, open, file))[0]; fold !== undefined; fold = folds(cutOf(delta, open, file))[0]) {
    const next = choose(fold)
    expect(next).not.toBeNull()
    open = next ?? open
    presses++
  }
  return { open, presses }
}

describe('the lines a diff leaves out', () => {
  it('opens every line of the file in its order and as the row in full gives it: 20 at a time at the ends, or all at once', () => {
    for (const { file, hunks, delta } of files()) {
      const ends = folds(cutOf(delta, CLOSED, file)).filter((fold) => fold.place !== 'gap')
      const gaps = hunks.length - 1
      const stepping = openAll(file, delta, (fold) => fold.more ?? fold.all)
      expect(drawn(cutOf(delta, stepping.open, file), hunks)).toEqual(file)
      expect(stepping.presses).toBe(gaps + ends.reduce((sum, fold) => sum + Math.ceil((fold.left ?? 0) / 20), 0))
      const whole = openAll(file, delta, (fold) => fold.all)
      expect(drawn(cutOf(delta, whole.open, file), hunks)).toEqual(file)
      expect(whole.presses).toBe(gaps + ends.length)
    }
  })

  it('counts every place from the diff alone, before the row in full is there: nothing above line 1 or below the last, and "20 more" only where more than 20 are left', () => {
    for (const { file, hunks, delta } of files()) {
      const first = file.indexOf(hunks[0].lines[0])
      const last = hunks[hunks.length - 1].lines
      const after = file.length - file.indexOf(last[last.length - 1]) - 1
      const closed = folds(cutOf(delta, CLOSED, null))
      const at = (place: Fold['place']) => closed.filter((fold) => fold.place === place)
      expect(at('above').map((fold) => fold.left)).toEqual(first === 0 ? [] : [first])
      expect(at('below').map((fold) => fold.left)).toEqual(after === 0 ? [] : [after])
      const gaps = hunks.slice(1).map((hunk, index) => {
        const before = hunks[index].lines
        return file.indexOf(hunk.lines[0]) - file.indexOf(before[before.length - 1]) - 1
      })
      expect(at('gap').map((fold) => fold.left)).toEqual(gaps)
      for (const fold of closed) expect(fold.more !== null, `${fold.place} ${fold.left}`).toBe(fold.place !== 'gap' && (fold.left ?? 0) > 20)
      expect(folds(cutOf(delta, CLOSED, file))).toEqual(closed)
    }
  })
})
