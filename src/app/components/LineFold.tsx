import { useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

/// A fold inside a wrapping flex line of facts: the control `title` stands
/// in the line, and `children` open on a line of their own below it, so a
/// press leaves the control under the pointer. A `<details>` in the line
/// cannot do this: open, it needs the full width for its content and wraps
/// whole onto the next line, its summary with it. `className` styles both parts.
///
/// Folded, the content is `hidden="until-found"`, which React cannot write:
/// find in page still reaches it and opens the fold, as it opens a `<details>`.
export function LineFold({ title, className, children }: { title: ReactNode; className: string; children: ReactNode }): ReactNode {
  const [open, setOpen] = useState(false)
  const content = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = content.current
    if (element === null) return
    if (!open) element.setAttribute('hidden', 'until-found')
    const found = (): void => setOpen(true)
    element.addEventListener('beforematch', found)
    return () => element.removeEventListener('beforematch', found)
  }, [open])
  return (
    <>
      <button type="button" className={`line-fold ${className}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        {title}
      </button>
      <div ref={content} className={`line-fold-content ${className}`} hidden={!open}>
        {children}
      </div>
    </>
  )
}
