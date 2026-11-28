import { memo, useEffect, useState } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import type { SectionName } from './sections.ts'

/// A section is being read once its top has come this close to the top of the screen.
const READING_LINE = 64

/// The section being read: the last one whose top has reached the reading line, or the first.
function reading(names: readonly SectionName[]): SectionName | null {
  let found = names[0] ?? null
  for (const name of names) {
    const top = document.getElementById(name)?.getBoundingClientRect().top
    if (top !== undefined && top <= READING_LINE) found = name
  }
  return found
}

/// Links to the page's sections, with the one being read marked. Beside the
/// page when the screen has room for both; on a narrow screen a button at
/// the bottom right opens them.
export const PageNav = memo(function PageNav({ sections }: { sections: readonly SectionName[] }): ReactNode {
  const [current, setCurrent] = useState<SectionName | null>(null)
  const [open, setOpen] = useState(false)
  const names = sections.join(' ')

  useEffect(() => {
    const list = names.split(' ') as SectionName[]
    let frame = 0
    const measure = () => {
      frame = 0
      setCurrent(reading(list))
    }
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(measure)
    }
    measure()
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [names])

  // The address bar is left alone: a fragment there fires popstate, which the session reads as a new address.
  function jump(event: MouseEvent<HTMLAnchorElement>, name: SectionName): void {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    document.getElementById(name)?.scrollIntoView()
    setOpen(false)
  }

  return (
    <nav
      className="page-nav"
      aria-label="sections"
      data-open={open ? '' : undefined}
      // While the list is open on a narrow screen, the nav covers the page: a click outside the list lands on it.
      onClick={(event) => {
        if (event.target === event.currentTarget) setOpen(false)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') setOpen(false)
      }}
    >
      <button
        type="button"
        className="page-nav-button"
        aria-label="sections"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      />
      <ol className="page-nav-list">
        {sections.map((name) => (
          <li key={name}>
            <a
              href={`#${name}`}
              className="page-nav-link"
              aria-current={name === current ? 'true' : undefined}
              onClick={(event) => jump(event, name)}
            >
              {name}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  )
})
