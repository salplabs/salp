import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'vite-plus/test'

const source = fs.readFileSync(new URL('../src-tauri/src/pinch.js', import.meta.url), 'utf8')

function page() {
  const target = new EventTarget()
  const documentElement = { style: {} }
  new Function('addEventListener', 'removeEventListener', 'document', source)(
    target.addEventListener.bind(target),
    target.removeEventListener.bind(target),
    { documentElement }
  )
  const send = (type, init = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), init)
    target.dispatchEvent(event)
    return event.defaultPrevented
  }
  return { target, documentElement, send }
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
