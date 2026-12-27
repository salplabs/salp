/** Closes the header's menus on Escape, on a click or focus elsewhere, and once a link is followed. */
for (const menu of document.querySelectorAll<HTMLDetailsElement>('[data-menu]')) {
  document.addEventListener('click', event => {
    if (!menu.open) return
    const target = event.target as Element
    if (!menu.contains(target) || target.closest('a')) menu.open = false
  })
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !menu.open) return
    menu.open = false
    menu.querySelector('summary')?.focus()
  })
  menu.addEventListener('focusout', event => {
    const next = event.relatedTarget as Node | null
    if (next && !menu.contains(next)) menu.open = false
  })
  // A long list opens at the current page.
  menu.addEventListener('toggle', () => {
    const list = menu.querySelector<HTMLElement>('[data-menu-list]')
    const current = list?.querySelector('[aria-current]')
    if (!menu.open || !list || !current) return
    const offset = current.getBoundingClientRect().top - list.getBoundingClientRect().top
    list.scrollTop += offset - list.clientHeight / 2
  })
}
