import { describe, expect, it } from 'vitest'
import { pairCommits } from './commits.ts'
import { lineChanges } from './diff.ts'
import type { CommitInfo, CommitPairing, CommitSha, MessageLine, ObjectId } from './types.ts'

let made = 0
/// A commit written on day `day` by one author. Each call gives a new SHA, as a rebase does.
function commit(day: number, overrides: Partial<CommitInfo> = {}): CommitInfo {
  made++
  return {
    sha: made.toString(16).padStart(40, '0') as CommitSha,
    message: `change ${day}`,
    authorName: 'A',
    authorEmail: 'a@example.com',
    authorDate: `2026-01-${String(day).padStart(2, '0')}T00:00:00Z`,
    tree: day.toString(16).padStart(40, '0') as ObjectId,
    parents: [],
    ...overrides,
  }
}

function summary(pairings: CommitPairing[]): string[] {
  return pairings.map((pairing) => {
    if (pairing.kind === 'added') return `added ${pairing.new.message}`
    if (pairing.kind === 'dropped') return `dropped ${pairing.old.message}`
    const marks = [pairing.reworded && 'reworded', pairing.reordered && 'reordered', pairing.sameTree && 'same tree'].filter(Boolean)
    return `paired ${pairing.new.message}${marks.length > 0 ? ` (${marks.join(', ')})` : ''}`
  })
}

describe('pairCommits', () => {
  it('pairs rebased commits on author email and date, whatever their SHAs', () => {
    const pairings = pairCommits([commit(1), commit(2)], [commit(1), commit(2)])
    expect(summary(pairings)).toEqual(['paired change 1 (same tree)', 'paired change 2 (same tree)'])
    expect(pairings.every((pairing) => pairing.kind === 'paired' && pairing.old.sha !== pairing.new.sha)).toBe(true)
  })

  it('marks a commit whose message changed as reworded, and one whose tree changed as not the same tree', () => {
    const pairings = pairCommits([commit(1), commit(2)], [commit(1, { message: 'change 1, said better' }), commit(2, { tree: 'e'.repeat(40) as ObjectId })])
    expect(summary(pairings)).toEqual(['paired change 1, said better (reworded, same tree)', 'paired change 2'])
  })

  it('reports a squash as one reworded pair and the commits folded into it as dropped', () => {
    const squashed = commit(1, { message: 'change 1 and 2', tree: 'f'.repeat(40) as ObjectId })
    expect(summary(pairCommits([commit(1), commit(2), commit(3)], [squashed, commit(3)]))).toEqual([
      'paired change 1 and 2 (reworded)',
      'paired change 3 (same tree)',
      'dropped change 2',
    ])
  })

  it('pairs the first commit of a split with the commit it came from and reports the rest as added', () => {
    const parts = [commit(1, { message: 'part one' }), commit(1, { message: 'part two' })]
    expect(summary(pairCommits([commit(1), commit(2)], [...parts, commit(2)]))).toEqual([
      'paired part one (reworded, same tree)',
      'added part two',
      'paired change 2 (same tree)',
    ])
  })

  it('takes old commits with one key in their order, each once', () => {
    const old = [commit(1, { message: 'first' }), commit(1, { message: 'second' })]
    const next = [commit(1, { message: 'x' }), commit(1, { message: 'y' }), commit(1, { message: 'z' })]
    const pairings = pairCommits(old, next)
    expect(pairings.map((pairing) => (pairing.kind === 'paired' ? pairing.old.message : pairing.kind))).toEqual(['first', 'second', 'added'])
  })

  describe('among commits that share author email and date', () => {
    const one = commit(1, { message: 'part one', tree: 'a'.repeat(40) as ObjectId })
    const two = commit(1, { message: 'part two', tree: 'b'.repeat(40) as ObjectId })
    const rebased = (old: CommitInfo, overrides: Partial<CommitInfo> = {}) => commit(1, { message: old.message, tree: old.tree, ...overrides })

    it('pairs a commit with itself: the same SHA; falsified by the kept commit paired with the dropped one', () => {
      expect(summary(pairCommits([one, two], [two]))).toEqual(['paired part two (same tree)', 'dropped part one'])
    })

    it('pairs on the message before the place in the list; falsified by "reworded" on a commit that was only rebased', () => {
      const moved = rebased(two, { tree: 'c'.repeat(40) as ObjectId })
      expect(summary(pairCommits([one, two], [moved]))).toEqual(['paired part two', 'dropped part one'])
      expect(summary(pairCommits([one, two], [rebased(two), rebased(one)]))).toEqual(['paired part two (reordered, same tree)', 'paired part one (same tree)'])
    })

    it('pairs on the tree where the message changed too', () => {
      const reworded = rebased(two, { message: 'the second part' })
      expect(summary(pairCommits([one, two], [reworded]))).toEqual(['paired the second part (reworded, same tree)', 'dropped part one'])
    })

    it('lets every commit claim its own SHA before another takes it by message or place; falsified by a reworded commit taking the old commit that is still in the list', () => {
      const reworded = rebased(two, { message: 'the second part', tree: 'c'.repeat(40) as ObjectId })
      expect(summary(pairCommits([one, two], [reworded, one]))).toEqual(['paired the second part (reworded, reordered)', 'paired part one (same tree)'])
    })
  })

  it('marks one commit of a swap as reordered; falsified by two marks or none', () => {
    const pairings = pairCommits([commit(1), commit(2), commit(3)], [commit(2), commit(1), commit(3)])
    expect(pairings.filter((pairing) => pairing.kind === 'paired' && pairing.reordered)).toHaveLength(1)
    expect(summary(pairings)).toEqual(['paired change 2 (reordered, same tree)', 'paired change 1 (same tree)', 'paired change 3 (same tree)'])
  })

  it('marks only the commit that moved when one is carried past many', () => {
    const old = [1, 2, 3, 4, 5].map((day) => commit(day))
    const next = [2, 3, 4, 5, 1].map((day) => commit(day))
    expect(summary(pairCommits(old, next)).filter((line) => line.includes('reordered'))).toEqual(['paired change 1 (reordered, same tree)'])
  })

  it('lists the new commits in their order, then the dropped ones in the old order', () => {
    const old = [commit(1), commit(2), commit(3), commit(4)]
    const next = [commit(9), commit(3), commit(8), commit(1)]
    expect(summary(pairCommits(old, next))).toEqual([
      'added change 9',
      'paired change 3 (reordered, same tree)',
      'added change 8',
      'paired change 1 (same tree)',
      'dropped change 2',
      'dropped change 4',
    ])
  })

  it('treats a null email or date as a value: null pairs with null and not with the text "null"', () => {
    const anonymous = { authorEmail: null, authorDate: null }
    expect(summary(pairCommits([commit(1, anonymous)], [commit(1, anonymous)]))).toEqual(['paired change 1 (same tree)'])
    expect(summary(pairCommits([commit(1, anonymous)], [commit(1, { authorEmail: 'null', authorDate: 'null' })]))).toEqual(['added change 1', 'dropped change 1'])
    expect(summary(pairCommits([commit(1, { authorEmail: 'a', authorDate: 'b,c' })], [commit(1, { authorEmail: 'a,b', authorDate: 'c' })]))).toEqual(['added change 1', 'dropped change 1'])
  })

  it('pairs nothing with nothing: every commit of one list is added or dropped', () => {
    expect(pairCommits([], [])).toEqual([])
    expect(summary(pairCommits([], [commit(1)]))).toEqual(['added change 1'])
    expect(summary(pairCommits([commit(1)], []))).toEqual(['dropped change 1'])
  })

  it('accounts for every commit once; falsified by a commit that is listed twice or not at all', () => {
    let state = 21
    const next = (below: number) => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
      return state % below
    }
    for (let round = 0; round < 200; round++) {
      const old = Array.from({ length: next(8) }, () => commit(1 + next(5)))
      const fresh = Array.from({ length: next(8) }, () => commit(1 + next(5)))
      const pairings = pairCommits(old, fresh)
      const listedNew = pairings.flatMap((pairing) => (pairing.kind === 'dropped' ? [] : [pairing.new]))
      const listedOld = pairings.flatMap((pairing) => (pairing.kind === 'added' ? [] : [pairing.old.sha]))
      expect(listedNew).toEqual(fresh)
      expect([...listedOld].sort()).toEqual(old.map((c) => c.sha).sort())
      const inOrder = pairings.flatMap((pairing) => (pairing.kind === 'paired' && !pairing.reordered ? [old.indexOf(pairing.old)] : []))
      expect(inOrder).toEqual([...inOrder].sort((x, y) => x - y))
    }
  })
})

describe('pairCommits: the message diff of a pair', () => {
  function messageDiff(old: string, next: string): readonly MessageLine[] {
    const [pairing] = pairCommits([commit(1, { message: old })], [commit(1, { message: next })])
    if (pairing.kind !== 'paired') throw new Error('expected a pair')
    expect(pairing.reworded).toBe(pairing.messageDiff.length > 0)
    return pairing.messageDiff
  }
  const shown = (lines: readonly MessageLine[]) => lines.map(({ op, text }) => `${{ context: ' ', removed: '-', added: '+' }[op]}${text}`)

  it('is empty for one message on both sides', () => {
    expect(messageDiff('subject\n\nbody', 'subject\n\nbody')).toEqual([])
    expect(messageDiff('', '')).toEqual([])
  })

  it('lists every line of both messages in order: a changed line as removed then added, the rest as context', () => {
    expect(shown(messageDiff('subject\n\nbody one\nbody two', 'subject, said better\n\nbody one\nbody 2\nbody three'))).toEqual([
      '-subject',
      '+subject, said better',
      ' ',
      ' body one',
      '-body two',
      '+body 2',
      '+body three',
    ])
    expect(shown(messageDiff('subject', 'subject\n\nwith a body'))).toEqual([' subject', '+', '+with a body'])
    expect(shown(messageDiff('subject\n\nwith a body', ''))).toEqual(['-subject', '-', '-with a body'])
  })

  it('is empty, and the pair is not reworded, when no line is added or removed: line terminators and a final newline are not wording', () => {
    expect(messageDiff('one\r\ntwo\r\n', 'one\ntwo')).toEqual([])
    expect(messageDiff('subject\n', 'subject')).toEqual([])
    expect(shown(messageDiff('one\n', 'one\n\n'))).toEqual([' one', '+'])
    expect(shown(messageDiff('one\r\ntwo\r\n', 'one\n2'))).toEqual([' one', '-two', '+2'])
  })

  it('gives back both messages and is the core line diff; falsified by a lost line, a line out of order, or a common line the diff keeps that is not context', () => {
    let state = 7
    const below = (bound: number) => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
      return state % bound
    }
    const words = ['fix the parser', 'add a test', '', 'Signed-off-by: A', '  indented', 'fix the parser ']
    const endings = ['\n', '\r\n']
    /// A message built from known lines, so the lines are known without splitting it.
    const message = () => {
      const lines = Array.from({ length: below(7) }, () => words[below(words.length)])
      const text = lines.map((line, index) => {
        const last = index === lines.length - 1
        return line + (last && line !== '' && below(2) === 0 ? '' : endings[below(endings.length)])
      })
      return { lines, text: text.join('') }
    }
    let reworded = 0
    for (let round = 0; round < 500; round++) {
      const old = message()
      const next = message()
      const diff = messageDiff(old.text, next.text)
      if (old.lines.join('\n') === next.lines.join('\n') && old.lines.length === next.lines.length) {
        expect(diff).toEqual([])
        continue
      }
      reworded++
      expect(diff.some((line) => line.op !== 'context')).toBe(true)
      expect(diff.filter((line) => line.op !== 'added').map((line) => line.text)).toEqual(old.lines)
      expect(diff.filter((line) => line.op !== 'removed').map((line) => line.text)).toEqual(next.lines)
      const changed = lineChanges(old.lines, next.lines).changes
      expect(diff.filter((line) => line.op === 'removed')).toHaveLength(changed.reduce((sum, { o0, o1 }) => sum + o1 - o0, 0))
      expect(diff.filter((line) => line.op === 'added')).toHaveLength(changed.reduce((sum, { x0, x1 }) => sum + x1 - x0, 0))
    }
    expect(reworded).toBeGreaterThan(400)
  })
})
