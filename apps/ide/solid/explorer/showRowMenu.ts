/** Opens the context menu of the row that a button is in, below the button. */
export function showRowMenu(event: MouseEvent) {
  event.preventDefault()
  event.stopPropagation()
  const target = event.currentTarget as HTMLElement
  const bounds = target.getBoundingClientRect()
  const row = target.closest<HTMLElement>('[data-sidebar-row]') ?? target
  row.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: bounds.left,
      clientY: bounds.bottom
    })
  )
}
