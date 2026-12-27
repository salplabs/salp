import { describe, expect, it } from 'vite-plus/test'
import { alphaToPercentage, alphaPercentageToHex, parseHexColorInput } from './color'

describe('Texture Studio color conversion', () => {
  it('converts sampled RGBA channels back to editor color state', () => {
    expect(alphaToPercentage(128)).toBe(50)
    expect(alphaToPercentage(0)).toBe(0)
    expect(alphaToPercentage(255)).toBe(100)
    expect(alphaPercentageToHex(50)).toBe('80')
  })
})

describe('parseHexColorInput', () => {
  it('accepts pasted hex colors in common notations', () => {
    expect(parseHexColorInput('#FF8800')).toEqual({ color: '#ff8800', opacity: null })
    expect(parseHexColorInput(' ff8800 ')).toEqual({ color: '#ff8800', opacity: null })
    expect(parseHexColorInput('"#f80"')).toEqual({ color: '#ff8800', opacity: null })
    expect(parseHexColorInput('#ff880080')).toEqual({ color: '#ff8800', opacity: 50 })
    expect(parseHexColorInput('#f808')).toEqual({ color: '#ff8800', opacity: 53 })
  })

  it('rejects anything that is not a complete hex color', () => {
    expect(parseHexColorInput('#ff880')).toBeNull()
    expect(parseHexColorInput('red')).toBeNull()
    expect(parseHexColorInput('')).toBeNull()
  })
})
