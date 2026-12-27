import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import {
  compilerProfile,
  PROFILE_VARIABLE,
  stripCustomSections
} from '../scripts/build-compiler.mjs'

test('development builds share fast-release while verification and releases embed release', () => {
  assert.equal(compilerProfile({ env: {} }), 'fast-release')
  assert.equal(compilerProfile({ release: true, env: {} }), 'release')
  assert.equal(compilerProfile({ env: { [PROFILE_VARIABLE]: 'release' } }), 'release')
  assert.equal(
    compilerProfile({ release: true, env: { [PROFILE_VARIABLE]: 'fast-release' } }),
    'release'
  )
  assert.throws(() => compilerProfile({ env: { [PROFILE_VARIABLE]: 'dev' } }), /release or/)
})

test('custom sections are dropped without changing the module', () => {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  // Type section: one `() -> ()` function type.
  const types = [0x01, 0x04, 0x01, 0x60, 0x00, 0x00]
  const custom = name => [0x00, 1 + name.length + 2, name.length, ...Buffer.from(name), 0xde, 0xad]
  const module = Buffer.from([...header, ...custom('name'), ...types, ...custom('.debug_line')])
  const stripped = stripCustomSections(module)
  assert.deepEqual([...stripped], [...header, ...types])
  assert.doesNotThrow(() => new WebAssembly.Module(stripped))
  assert.throws(() => stripCustomSections(module.subarray(0, module.length - 1)), /Truncated/)
})
