import assert from 'node:assert/strict'
import { it } from 'vite-plus/test'
import { detectSystem } from './detectSystem.ts'

it('recognizes the systems that Salp can be installed on', () => {
  const detect = (system: string, maxTouchPoints = 0) =>
    detectSystem({ userAgent: `Mozilla/5.0 (${system}) AppleWebKit/537.36`, maxTouchPoints })
  assert.equal(detect('Macintosh; Intel Mac OS X 10_15_7'), 'mac')
  assert.equal(detect('Windows NT 10.0; Win64; x64', 10), 'windows')
  assert.equal(detect('X11; Linux x86_64'), 'linux')
  assert.equal(detect('FreeBSD'), 'unknown')
})

it('sends phones, tablets and Chromebooks to the web app', () => {
  const detect = (system: string, maxTouchPoints = 5) =>
    detectSystem({ userAgent: `Mozilla/5.0 (${system}) AppleWebKit/537.36`, maxTouchPoints })
  assert.equal(detect('Linux; Android 16; Pixel 10'), 'web')
  assert.equal(detect('X11; Linux x86_64'), 'web')
  assert.equal(detect('iPhone; CPU iPhone OS 26_0 like Mac OS X'), 'web')
  assert.equal(detect('Macintosh; Intel Mac OS X 10_15_7'), 'web')
  assert.equal(detect('X11; CrOS x86_64 14541.0.0'), 'web')
  assert.equal(detect('X11; Linux aarch64', 0), 'web')
})
