for (const list of document.querySelectorAll('.tabs')) {
  const tabs = [...list.querySelectorAll('button')]
  const panels = tabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')))
  function select(index) {
    tabs.forEach((tab, i) => {
      tab.setAttribute('aria-selected', i === index)
      tab.tabIndex = i === index ? 0 : -1
      panels[i].hidden = i !== index
    })
  }

  tabs.forEach((tab, index) => {
    tab.setAttribute('role', 'tab')
    panels[index].setAttribute('role', 'tabpanel')
    panels[index].setAttribute('aria-labelledby', tab.id)
    panels[index].tabIndex = 0
    tab.onclick = () => select(index)
    tab.onkeydown = event => {
      const vertical = list.getAttribute('aria-orientation') === 'vertical'
      const next = {
        Home: 0, End: tabs.length - 1,
        [vertical ? 'ArrowDown' : 'ArrowRight']: (index + 1) % tabs.length,
        [vertical ? 'ArrowUp' : 'ArrowLeft']: (index + tabs.length - 1) % tabs.length
      }[event.key]
      if (next === undefined) return
      event.preventDefault()
      select(next)
      tabs[next].focus()
    }
  })
  select(0)
  list.hidden = false
}

const rail = document.querySelector('.rail .tabs')
const narrow = matchMedia('(max-width: 700px)')
function orient() {
  rail.setAttribute('aria-orientation', narrow.matches ? 'horizontal' : 'vertical')
}
orient()
narrow.addEventListener('change', orient)

const receipt = document.querySelector('.receipt')
const mark = receipt.querySelector('button')
mark.hidden = false
mark.onclick = () => {
  const read = document.getElementById('updates').classList.toggle('read')
  receipt.querySelector('h4').textContent = read ? 'Needs you · 2 open' : 'Catch up · 3 unread'
  mark.textContent = read ? 'Reset demo' : 'Mark all as read'
}

const copy = document.querySelector('.copy')
const label = copy.querySelector('span')
let reset
copy.hidden = false
document.querySelector('.toolbar .tabs').addEventListener('focusin', () => label.textContent = 'Copy')
copy.onclick = async () => {
  const code = document.querySelector('.terminal [role=tabpanel]:not([hidden]) code')
  try {
    await navigator.clipboard.writeText(code.textContent)
    label.textContent = 'Copied'
  } catch {
    window.getSelection().selectAllChildren(code)
    label.textContent = 'Selected'
  }
  clearTimeout(reset)
  reset = setTimeout(() => label.textContent = 'Copy', 2200)
}
