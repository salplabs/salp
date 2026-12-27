import { expect, it } from 'vite-plus/test'
import { validateVisualCommands } from './modelCommands'

it('requires a string operation even when an array would coerce to a valid model command', () => {
  const command = { op: 'remove_cube', bone: 'body', cube: 0 }
  expect(validateVisualCommands('model', [command])).toBeNull()
  expect(validateVisualCommands('model', [{ ...command, op: [command.op] }])).not.toBeNull()
})
