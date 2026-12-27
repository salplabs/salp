// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import { createTexturePreviewCard, textureCardMarkdown, textureReferenceAt } from './texturePreview'

describe('textureReferenceAt', () => {
  const line = '  "textures": "textures/blocks/stone_brick", "name": "stone"'
  it('finds texture paths inside a JSON string', () => {
    const column = line.indexOf('blocks')
    expect(textureReferenceAt(line, column)).toEqual({
      value: 'textures/blocks/stone_brick',
      from: line.indexOf('textures/'),
      to: line.indexOf('textures/') + 'textures/blocks/stone_brick'.length
    })
  })

  it('ignores keys, other strings and positions outside strings', () => {
    expect(textureReferenceAt(line, line.indexOf('textures"') + 2)).toBeNull()
    expect(textureReferenceAt(line, line.indexOf('stone"'))).toBeNull()
    expect(textureReferenceAt('no quotes textures/a', 12)).toBeNull()
  })
})

describe('createTexturePreviewCard', () => {
  it('lays the preview out as a reference card', () => {
    const card = createTexturePreviewCard('textures/blocks/stone_brick', 'blob:preview')
    expect(card.classList.contains('cm-lsp-card')).toBe(true)
    expect(card.firstElementChild?.tagName).toBe('H3')
    expect(card.querySelector('img')?.getAttribute('alt')).toBe('textures/blocks/stone_brick')
    expect(card.querySelector('p > strong > code')?.textContent).toBe('stone_brick')
    expect(card.querySelector('blockquote.cm-lsp-location code')?.textContent).toBe(
      'textures/blocks/stone_brick'
    )
    expect(card.querySelector('[style]')).toBeNull()
    expect(card.querySelector('h3')?.className).toContain('salp-badge')
  })

  it('reports the image size once it loads', () => {
    const card = createTexturePreviewCard('textures/a', 'blob:preview')
    const image = card.querySelector('img')!
    Object.defineProperty(image, 'naturalWidth', { value: 16 })
    Object.defineProperty(image, 'naturalHeight', { value: 32 })
    image.dispatchEvent(new Event('load'))
    expect(card.querySelector('em')?.textContent).toBe('16 × 32 px')
  })
})

describe('textureCardMarkdown', () => {
  it('matches the language-server card shape', () => {
    expect(textureCardMarkdown('textures/blocks/stone_brick', '16 × 16 px')).toBe(
      '### Texture\n\n**`stone_brick`**\n\n> `textures/blocks/stone_brick`\n\n*16 × 16 px*'
    )
    expect(textureCardMarkdown('textures/a', null)).toBe('### Texture\n\n**`a`**\n\n> `textures/a`')
  })
})
