/**
 * An editor that opens takes the focus only if nobody has moved it since the opening began.
 *
 * Between a click and the editor, a file is read and code is loaded. Whoever opens the palette or
 * goes to a field in the meantime wants to type there. If the editor took the focus then, the rest
 * of the words would end up in the file.
 */

/** They give the focus back when they close, which does not count as moving it. */
const LAYER = '[aria-modal="true"], [role="dialog"], [role="menu"]'
const FIELD = 'input, textarea, [contenteditable]'
const EDITOR = '[data-salp-editor-pane]'

/** What has the focus. Null if nothing does, also because it has left the page. */
function focused(): Element | null {
  if (typeof document === 'undefined') return null
  const { activeElement, body } = document
  return activeElement === body ? null : activeElement
}

/** Call it when an opening begins. The answer says later whether its editor may take the focus. */
export function claimFocus(): () => boolean {
  const before = focused()
  const beganInLayer = !!before?.closest(LAYER)
  return () => {
    const now = focused()
    if (!now || now === before) return true
    if (!beganInLayer || now.closest(LAYER)) return false
    return !now.matches(FIELD) || !!now.closest(EDITOR)
  }
}
