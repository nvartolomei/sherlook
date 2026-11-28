// Picks the demo from ?v=, and in demo 3 decides when Safari may fill its status bar.
const v = ['1', '2', '3'].includes(new URLSearchParams(location.search).get('v')) ? new URLSearchParams(location.search).get('v') : '1'
document.documentElement.dataset.v = v

const ABOUT = {
  1: 'Top: Safari fills the status bar from a stuck header, whenever it next checks, and lets go after. Bottom: header copies, so headers look whole behind the address bar.',
  2: 'Top: as in 1. Bottom: a page-colour strip, so Safari fills the address bar area and nothing shows behind it.',
  3: 'As in 1, but Safari may fill the status bar only once the header copy has slid under it, and must let go as soon as the header is pushed off.',
}

addEventListener('DOMContentLoaded', () => {
  document.getElementById('d' + v).setAttribute('aria-current', 'page')
  document.getElementById('title').textContent = 'Safari bars demo ' + v
  document.getElementById('about').textContent = ABOUT[v]
  if (v === '3') gate()
})

// The top box sits where Safari probes, so while it is shown Safari finds no
// header there. Showing or hiding it, a fixed element, makes Safari check again.
function gate() {
  const box = document.getElementById('top-decoy')
  const rows = [...document.querySelectorAll('.row')]
  let frame = 0
  let open = false
  const update = () => {
    frame = 0
    const allow = rows.some((row) => {
      const rect = row.getBoundingClientRect()
      const head = row.querySelector('.head').offsetHeight
      // The copy has slid up past the top, and the header is not yet being pushed off.
      return rect.top <= -head && rect.bottom > head
    })
    if (allow !== open) {
      open = allow
      box.hidden = allow
    }
  }
  addEventListener('scroll', () => { if (!frame) frame = requestAnimationFrame(update) }, { passive: true })
  addEventListener('resize', update)
  update()
}
