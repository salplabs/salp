import { rowCommands } from '../jsonFormCommands'
import type { FormCommand } from '@salplabs/editor-json-form/view'
import type { ActionKeybind } from '~/shell/actions/actions'
import {
  onKeybindChange,
  pressedKeys,
  pressesKeybind,
  resolveKeybinds
} from '~/shell/actions/keybinds'

/** Every shortcut of a row, as the user has set them. They are only read again when they change. */
let shortcuts: { readonly bind: ActionKeybind; readonly command: FormCommand }[] | null = null
onKeybindChange(() => (shortcuts = null))

const readShortcuts = () =>
  rowCommands.flatMap(action =>
    resolveKeybinds(action).map(bind => ({ bind, command: action.command }))
  )

export function jsonRowCommandForKey(event: KeyboardEvent): FormCommand | undefined {
  const pressed = pressedKeys(event)
  shortcuts ??= readShortcuts()
  for (const { bind, command } of shortcuts) if (pressesKeybind(pressed, bind)) return command
  return undefined
}
