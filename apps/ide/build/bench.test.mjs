import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { measureStudios } from '../bench/studios.mjs'

test('studio setup discards editor changes before the first measured action', async () => {
  let tabs = 2
  let dirty = true
  const actions = []
  await measureStudios({
    isWanted: name => name === 'open a texture studio',
    tabCount: () => tabs,
    closeTab: () => {
      if (!dirty) tabs--
    },
    visible: () => 'tabs',
    centers: (_, text) => text,
    wait: expression => {
      if (!dirty) return true
      assert.match(expression, /Don't save/)
      return [10, 20]
    },
    click: point => {
      if (point[0] === 10) {
        dirty = false
        tabs--
      }
    },
    openFile: () => {
      assert.equal(tabs, 0)
      tabs++
    },
    centerOf: () => [30, 40],
    insertText: () => {},
    run: name => {
      actions.push(name)
    }
  })
  assert.equal(dirty, false)
  assert.ok(actions.includes('open a texture studio'))
})
