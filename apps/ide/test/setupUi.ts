if (typeof window !== 'undefined') {
  await import('../../../packages/ui/test/setup')
  // jsdom never runs animations, and IDE tests assert behavior after an overlay
  // closes, not its exit transition (covered by `packages/ui/src/motion.test.ts`).
  // Reduced motion unmounts closed dialogs and toasts at once.
  document.documentElement.dataset.salpMotion = 'reduce'
  Element.prototype.scrollTo ??= () => {}
  // jsdom has no layout. CodeMirror measures text ranges whenever its measure
  // frame runs, which on a loaded machine can land inside a test.
  const emptyRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 })
  if (!Range.prototype.getClientRects)
    Range.prototype.getClientRects = () =>
      Object.assign([], { item: () => null }) as unknown as DOMRectList
  if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = emptyRect
}
export {}
