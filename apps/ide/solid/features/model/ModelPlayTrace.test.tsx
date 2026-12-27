import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it } from 'vitest'
import { ModelPlayTrace } from './ModelPlayTrace'

it('draws state lanes and reads out the latest recorded frame', () => {
  const frames = [0, 0.5, 1].map(time => ({
    time,
    states: { 'controller.animation.move': time < 1 ? 'default' : 'walking' },
    variables: { speed: time * 2 },
    clips: {}
  }))
  const view = render(() => <ModelPlayTrace frames={frames} />)
  expect(view.container.querySelectorAll('rect')).toHaveLength(2)
  expect(view.container.querySelectorAll('polyline')).toHaveLength(1)
  expect(screen.getByLabelText('Recorded frame').textContent).toContain('walking')
  expect(screen.getByLabelText('Recorded frame').textContent).toContain('2.00')
  const name = view.getByRole('img', { name: 'controller.animation.move' })
  const svg = view.container.querySelector('svg')!
  svg.getBoundingClientRect = () => ({ left: 0, width: 100 }) as DOMRect
  fireEvent.pointerMove(svg, { clientX: 25 })
  flush()
  expect(screen.getByLabelText('Recorded frame').textContent).toContain('default')
  expect(view.getByRole('img', { name: 'controller.animation.move' })).toBe(name)
})

it('rewinds the entity while the trace is pressed and plays on when released', () => {
  const frames = [0, 0.5, 1].map(time => ({
    time,
    states: { c: 'default' },
    variables: {},
    clips: {}
  }))
  const rewinds: (number | null)[] = []
  const view = render(() => (
    <ModelPlayTrace frames={frames} onRewind={time => rewinds.push(time)} />
  ))
  const svg = view.container.querySelector('svg')!
  svg.getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 20 }) as DOMRect
  // jsdom only captures active pointers, and synthetic events have none.
  svg.setPointerCapture = () => {}
  fireEvent.pointerDown(svg, { button: 0, clientX: 25 })
  fireEvent.pointerMove(svg, { clientX: 50 })
  fireEvent.pointerUp(svg)
  expect(rewinds).toEqual([0.25, 0.5, null])
  // Hovering alone does not rewind.
  fireEvent.pointerMove(svg, { clientX: 75 })
  expect(rewinds).toHaveLength(3)
})
