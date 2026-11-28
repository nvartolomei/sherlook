// Prints what Safari reports about the screen, for the cover lab page.
const facts = document.getElementById('facts')
const probe = document.getElementById('probe')
function show() {
  const s = getComputedStyle(probe)
  const vv = window.visualViewport
  facts.textContent = [
    `safe-area insets: top ${s.paddingTop}, right ${s.paddingRight}, bottom ${s.paddingBottom}, left ${s.paddingLeft}`,
    `innerHeight ${innerHeight}, clientHeight ${document.documentElement.clientHeight}`,
    `visualViewport height ${vv ? Math.round(vv.height) : '-'}, offsetTop ${vv ? Math.round(vv.offsetTop) : '-'}`,
    `screen ${screen.width}x${screen.height}, scrollY ${Math.round(scrollY)}`,
  ].join('\n')
}
show()
addEventListener('resize', show)
addEventListener('scroll', show, { passive: true })
