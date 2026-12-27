export function rangeGeometry() {
  const range = Range.prototype
  const rangeRect = Object.getOwnPropertyDescriptor(range, 'getBoundingClientRect')
  const rangeRects = Object.getOwnPropertyDescriptor(range, 'getClientRects')
  return {
    install() {
      Object.defineProperties(range, {
        getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
        getClientRects: { configurable: true, value: () => [] }
      })
    },
    restore() {
      if (rangeRect) Object.defineProperty(range, 'getBoundingClientRect', rangeRect)
      else Reflect.deleteProperty(range, 'getBoundingClientRect')
      if (rangeRects) Object.defineProperty(range, 'getClientRects', rangeRects)
      else Reflect.deleteProperty(range, 'getClientRects')
    }
  }
}
