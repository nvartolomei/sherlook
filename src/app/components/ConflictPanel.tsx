import { memo, useState } from 'react'
import type { ReactNode } from 'react'
import type { ConflictItem, RowPaths } from '../../core/types.ts'
import type { PullRef } from '../../github/types.ts'
import { Hunks } from './Hunks.tsx'
import type { Four } from './Hunks.tsx'
import type { Words } from './format.ts'
import { conflictLinesText, conflictName, conflictPartTitle, conflictTitle, resolutionText } from './text.ts'
import { Prose } from './Prose.tsx'

/// One place where the old version and the target branch changed the same
/// lines or the same file. It is drawn whatever the new version did with it:
/// its title and the sentence that says how it was resolved, with its lines
/// folded behind one control. The file's diff under the panels already shows
/// the old version's lines against the new version's there, tagged with the
/// conflict's mark; the panel's lines are the evidence for checking the
/// resolution, not the result.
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
  const [open, setOpen] = useState(false)
  return (
    <section className="conflict-panel" data-resolution={item.resolution}>
      <h4 className="conflict-title">
        <span className="conflict-name">{conflictName(index)}</span> <Prose text={conflictTitle(item, words)} />
      </h4>
      <div className="conflict-resolution">
        <p>
          <Prose text={resolutionText(item, words)} />
        </p>
        <button type="button" className="conflict-lines" aria-expanded={open} onClick={() => setOpen(!open)}>
          {conflictLinesText(open)}
        </button>
      </div>
      {open ? <ConflictLines pr={pr} four={four} paths={paths} item={item} words={words} /> : null}
    </section>
  )
})

/// The lines of a conflict panel: first the target branch's change, which
/// nothing else on the page shows; then each push's diff there, side by side.
/// The old push's lines against the new push's are the file's diff below.
export interface ConflictLinesProps {
  readonly pr: PullRef
  readonly four: Four
  readonly paths: RowPaths
  readonly item: ConflictItem
  readonly words: Words
}

export const ConflictLines = memo(function ConflictLines({ pr, four, paths, item, words }: ConflictLinesProps): ReactNode {
  return (
    <>
      <h5 className="conflict-part-title">
        <Prose text={conflictPartTitle('upstream', words)} />
      </h5>
      <div className="conflict-part" data-part="upstream">
        <Hunks pr={pr} four={four} paths={paths} delta={item.upstreamChange} words={words} />
      </div>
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
    </>
  )
})
