import { expect, it } from 'vitest'
import {
  commandRows,
  retainCommands,
  reconcileScenes,
  sceneRows,
  editRows,
  positions
} from './dialogueRows'

const first = {
  scene_tag: 'a',
  buttons: [{ commands: ['/say a', '/say a'] }],
  on_close_commands: ['/say hi']
}
const second = { scene_tag: 'b' }

it('moves and removes exact rows without changing history and gives copies fresh descendants', () => {
  const original = [sceneRows(first), sceneRows(second)]
  const moved = editRows(original, 0, 1)
  const copied = editRows(moved, null, 2, sceneRows(first))
  const removed = editRows(copied, 1)
  expect(moved[1]).toBe(original[0])
  expect(removed).toEqual([original[1], copied[2]])
  expect(removed[1]!.id).not.toBe(original[0]!.id)
  expect(removed[1]!.buttons[0]!.commands[0]).not.toBe(original[0]!.buttons[0]!.commands[0])
  expect(original).toHaveLength(2)
  const commands = original[0]!.buttons[0]!.commands
  expect(positions(commands, [commands[1]!, {}])).toEqual([1, null])
})
it('keeps uniquely matched scenes and retires ambiguous external replacements', () => {
  const ids = [sceneRows(first), sceneRows(second)]
  const next = reconcileScenes([first, second], ids, [second, first, first])
  expect(next[0]).toBe(ids[1])
  expect(next[1]).not.toBe(ids[0])
  expect(next[1]).not.toBe(next[2])
  expect(reconcileScenes([second, first, first], next, [first])[0]).not.toBe(next[1])
})

it('resolves a submitted command against surviving IDs and retains a renamed target', () => {
  const keys = [{}, {}, {}]
  const old = { ...sceneRows(first), open: keys }
  const scene = { ...first, on_open_commands: ['renamed', 'before'] }
  const current = retainCommands(old, scene, new Map([[scene.on_open_commands, [1, 2]]]))
  const next = commandRows(scene.on_open_commands, current.open, ['gone', 'old', 'new'], {
    previous: ['gone', 'old', 'before'],
    ids: keys
  })
  expect(next.values).toEqual(['renamed', 'new'])
  expect(next.keys[0]).toBe(keys[1])
  expect(next.keys[1]).toBe(keys[2])
})
