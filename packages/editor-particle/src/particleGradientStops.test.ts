import { describe, expect, it } from 'vite-plus/test'
import { gradientKey, gradientStopsToObject, parseGradientStops } from './particleGradientStops'

describe('particle gradient stops', () => {
  it('reads object gradients with range-normalized positions', () => {
    expect(parseGradientStops({ gradient: { 0: '#fff', 2: '#000' }, range: 2 }, 2)).toEqual([
      { time: '0', position: 0, color: '#fff' },
      { time: '2', position: 1, color: '#000' }
    ])
  })

  it('reads evenly spaced array gradients and writes object form', () => {
    const stops = parseGradientStops({ gradient: ['#FF0000', '#00FF00', '#0000FF'] }, 1)
    expect(stops).toEqual([
      { time: '0', position: 0, color: '#FF0000' },
      { time: '0.5', position: 0.5, color: '#00FF00' },
      { time: '1', position: 1, color: '#0000FF' }
    ])
    expect(gradientStopsToObject(stops)).toEqual({
      0: '#FF0000',
      0.5: '#00FF00',
      1: '#0000FF'
    })
    expect(gradientKey(0.25, 1)).toBe('0.25')
  })

  it('skips non-finite object keys and keeps the first stop on time collisions', () => {
    expect(
      parseGradientStops(
        {
          gradient: {
            '0': '#fff',
            nan: '#f00',
            '1': '#000',
            '1.0': '#111'
          }
        },
        1
      )
    ).toEqual([
      { time: '0', position: 0, color: '#fff' },
      { time: '1', position: 1, color: '#000' },
      { time: '1.0', position: 1, color: '#111' }
    ])
    expect(
      gradientStopsToObject([
        { time: '0.5', position: 0.5, color: '#aaa' },
        { time: '0.5', position: 0.5, color: '#bbb' }
      ])
    ).toEqual({ 0.5: '#aaa' })
  })
})
