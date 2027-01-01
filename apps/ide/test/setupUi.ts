if (typeof window !== 'undefined') {
  await import('../../../packages/ui/test/setup')
  // jsdom never runs animations, and IDE tests assert behavior after an overlay
  // closes, not its exit transition (covered by `packages/ui/src/motion.test.ts`).
  // Reduced motion unmounts closed dialogs and toasts at once.
  document.documentElement.dataset.salpMotion = 'reduce'
  Element.prototype.scrollTo ??= () => {}
  // jsdom has these, but they only print that they do nothing.
  HTMLCanvasElement.prototype.getContext = () => null
  window.scrollBy = () => {}
  // jsdom has no layout. The code editor only creates the lines that fit on the screen, so it gets
  // a size.
  for (const name of ['clientWidth', 'clientHeight'] as const)
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('pegea') ? 400 : 0
      }
    })
  const emptyRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 })
  if (!Range.prototype.getClientRects)
    Range.prototype.getClientRects = () =>
      Object.assign([], { item: () => null }) as unknown as DOMRectList
  if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = emptyRect
}
export {}
