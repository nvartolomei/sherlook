import { memo, useState } from 'react'
import type { ReactNode } from 'react'
import type { ConflictItem, RowPaths } from '../../core/types.ts'
import type { PullRef } from '../../github/types.ts'
import { Hunks, RegionPair } from './Hunks.tsx'
import type { Four } from './Hunks.tsx'
import type { Words } from './format.ts'
import { bothChangesText, conflictLinesText, conflictName, conflictPartTitle, conflictTitle, resolutionText } from './text.ts'

/// One place where the old version and the target branch changed the same
/// lines or the same file. It is drawn whatever the new version did with it:
/// its title, the sentence that says how it was resolved, and its lines
/// behind one control. The lines are open from the start only when the new
/// version wrote lines of its own there ('other'): those are the ones to
/// check. A new version that kept one side's text, or both, rewrote nothing.
export interface ConflictPanelProps {
  readonly pr: PullRef
  readonly four: Four
  readonly paths: RowPaths
  readonly item: ConflictItem
  /// 0-based place in the row's `conflicts`; lines of the row's delta carry the same number.
  readonly index: number
  readonly words: Words
}

export const ConflictPanel = memo(function ConflictPanel({ pr, four, paths, item, index, words }: ConflictPanelProps): ReactNode {
  const [open, setOpen] = useState(item.resolution === 'other')
  return (
    <section className="conflict-panel" data-resolution={item.resolution}>
      <h4 className="conflict-title">
        <span className="conflict-name">{conflictName(index)}</span> {conflictTitle(item, words)}
      </h4>
      <div className="conflict-resolution">
        <p>{resolutionText(item, words)}</p>
        <button type="button" className="conflict-lines" aria-expanded={open} onClick={() => setOpen(!open)}>
          {conflictLinesText(open)}
        </button>
      </div>
      {open ? <ConflictLines pr={pr} four={four} paths={paths} item={item} words={words} /> : null}
    </section>
  )
})

/// The lines of a conflict panel: its text before and after the rebase, the
/// target branch's change, and, when asked, each version's own change.
export interface ConflictLinesProps {
  readonly pr: PullRef
  readonly four: Four
  readonly paths: RowPaths
  readonly item: ConflictItem
  readonly words: Words
}

export const ConflictLines = memo(function ConflictLines({ pr, four, paths, item, words }: ConflictLinesProps): ReactNode {
  const [both, setBoth] = useState(false)
  return (
    <>
      <RegionPair pr={pr} four={four} paths={paths} v1={item.v1} v2={item.v2} title={conflictPartTitle('sides', words)} words={words} />

      <h5 className="conflict-part-title">{conflictPartTitle('upstream', words)}</h5>
      <div className="conflict-part" data-part="upstream">
        <Hunks pr={pr} four={four} paths={paths} delta={item.upstreamChange} words={words} />
      </div>

      <button type="button" className="conflict-more" aria-expanded={both} onClick={() => setBoth(!both)}>
        {bothChangesText(both, words)}
      </button>
      {both ? (
        <div className="conflict-sides">
          <div className="conflict-side" data-part="v1">
            <h5 className="conflict-part-title">{conflictPartTitle('v1', words)}</h5>
            <Hunks pr={pr} four={four} paths={paths} delta={item.v1Change} words={words} />
          </div>
          <div className="conflict-side" data-part="v2">
            <h5 className="conflict-part-title">{conflictPartTitle('v2', words)}</h5>
            <Hunks pr={pr} four={four} paths={paths} delta={item.v2Change} words={words} />
          </div>
        </div>
      ) : null}
    </>
  )
})
