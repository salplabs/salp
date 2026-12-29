import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'vite-plus/test'

const source = fs.readFileSync(new URL('../src-tauri/src/pinch.js', import.meta.url), 'utf8')

class Element extends EventTarget {
  clientWidth = 400
  clientHeight = 500
  scrollWidth = 400
  scrollHeight = 5000
  scrollLeft = 0
  scrollTop = 0
  constructor(touchAction = 'auto') {
    super()
    this.style = { touchAction, overflowX: 'visible', overflowY: 'auto' }
  }
  scrollBy({ left, top }) {
    this.scrollLeft += left
    this.scrollTop += top
  }
}

function page() {
  const target = new EventTarget()
  const documentElement = { style: {} }
  const frames = []
  new Function(
    'addEventListener',
    'removeEventListener',
    'document',
    'Element',
    'getComputedStyle',
    'PointerEvent',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    source
  )(
    target.addEventListener.bind(target),
    target.removeEventListener.bind(target),
    { documentElement },
    Element,
    element => element.style,
    class extends Event {},
    frame => frames.push(frame),
    () => (frames.length = 0)
  )
  const send = (type, init = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), init)
    target.dispatchEvent(event)
    return event.defaultPrevented
  }
  /** Puts fingers on an element, and returns what moves them. */
  const touch = (element, ...xs) => {
    const init = y => ({
      touches: xs.map(clientX => ({ clientX, clientY: y })),
      composedPath: () => [element]
    })
    xs.forEach((_, pointerId) =>
      send('pointerdown', { pointerId, pointerType: 'touch', composedPath: () => [element] })
    )
    send('touchstart', init(300))
    return (y, spread = 0) => {
      const { touches, ...rest } = init(y)
      touches.forEach((finger, index) => (finger.clientX += index ? spread : -spread))
      send('touchmove', { touches, ...rest })
    }
  }
  return { target, documentElement, send, touch, frames }
}

test('a pinch reaches the page but does not zoom the app', () => {
  const { target, send, documentElement } = page()
  let pinches = 0
  target.addEventListener('wheel', () => pinches++)
  assert.equal(send('wheel', { ctrlKey: true, deltaY: -4 }), true)
  assert.equal(pinches, 1)
  assert.equal(send('wheel', { deltaY: 100 }), false)
  send('DOMContentLoaded')
  assert.equal(documentElement.style.touchAction, 'pan-x pan-y')
})

test('zoom keys do not zoom the app, and shortcuts still get them', () => {
  const { target, send } = page()
  const seen = []
  // Added after the script, as all shortcuts of the app are.
  target.addEventListener('keydown', event => event.defaultPrevented || seen.push(event.key))
  for (const key of ['+', '-', '=', '0']) {
    assert.equal(send('keydown', { key, ctrlKey: true }), true)
    assert.equal(send('keydown', { key }), false)
  }
  assert.deepEqual(seen, ['+', '+', '-', '-', '=', '=', '0', '0'])
  assert.equal(send('keydown', { key: 's', ctrlKey: true }), false)
  // AltGr types a character on many keyboards.
  assert.equal(send('keydown', { key: '0', ctrlKey: true, altKey: true }), false)
})

test('several fingers scroll, and call off what they had begun to drag', () => {
  for (const fingers of [
    [150, 250],
    [100, 200, 300]
  ]) {
    const { touch, send, frames } = page()
    const list = new Element()
    let calledOff = 0
    list.addEventListener('pointercancel', () => calledOff++)
    const move = touch(list, ...fingers)
    for (const y of [285, 270, 255]) move(y)
    assert.equal(list.scrollTop, 30)
    assert.equal(calledOff, fingers.length)
    assert.equal(frames.length, 0)
    send('touchend')
    // It coasts after a flick.
    assert.equal(frames.length, 1)
  }
})

test('one finger, a pinch, and fingers on a canvas are left alone', () => {
  const { touch } = page()
  const list = new Element()
  touch(list, 150)(200)
  assert.equal(list.scrollTop, 0)
  const pinched = new Element()
  const pinch = page().touch(pinched, 150, 250)
  for (const spread of [10, 20, 40]) pinch(300, spread)
  assert.equal(pinched.scrollTop, 0)
  const canvas = new Element('none')
  const move = page().touch(canvas, 150, 250)
  for (const y of [280, 260]) move(y)
  assert.equal(canvas.scrollTop, 0)
})
