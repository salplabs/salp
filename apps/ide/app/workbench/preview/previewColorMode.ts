export type PreviewColorMode = 'dark' | 'light'

/** The mode of the theme that is shown, for scenes that no style sheet reaches. */
export function resolvePreviewColorMode(): PreviewColorMode {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

/** Runs `changed` after each theme switch. The returned function stops that. */
export function watchPreviewColorMode(changed: () => void): () => void {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return () => {}
  const observer = new MutationObserver(changed)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  return () => observer.disconnect()
}
