import { createRoot, flush } from '@solidjs/signals'
import { expect, it } from 'vitest'
import { packRgba } from '@salplabs/editor-texture/sprite'
import { recentColors } from './studioRecentColors'

it('shares the newest sixteen distinct colors after the first tab closes', () => {
  const palette = Array.from({ length: 17 }, (_, i) => packRgba(i, 0, 0))
  const close = createRoot(dispose => {
    const first = recentColors()
    palette.forEach(first.remember)
    return dispose
  })
  const second = recentColors()
  flush()
  expect(second.colors()).toEqual(palette.slice(1).reverse())
  close()
  second.remember(palette[1]!)
  flush()
  expect(second.colors()).toEqual([palette[1], ...palette.slice(2).reverse()])
})
