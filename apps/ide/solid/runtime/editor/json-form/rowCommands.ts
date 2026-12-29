import { createJsonFormRowActionGroup } from '../../../../app/features/json-form/jsonFormCommands'
import type { JsonFormCommand } from '../../../../app/features/json-form/jsonFormContracts'
import {
  onKeybindChange,
  pressedKeys,
  pressesKeybind,
  resolveKeybinds,
  type ActionKeybind
} from '../../../../app/utils/actions'

/** Every shortcut of a row, as the user has set them. They are only read again when they change. */
let shortcuts: { readonly bind: ActionKeybind; readonly command: JsonFormCommand }[] | null = null
onKeybindChange(() => (shortcuts = null))

const readShortcuts = () =>
  createJsonFormRowActionGroup({}).actions.flatMap(action => {
    const command = action.id.slice('jsonForm.'.length) as JsonFormCommand
    return resolveKeybinds(action).map(bind => ({ bind, command }))
  })

export function jsonRowCommandForKey(event: KeyboardEvent): JsonFormCommand | undefined {
  const pressed = pressedKeys(event)
  shortcuts ??= readShortcuts()
  for (const { bind, command } of shortcuts) if (pressesKeybind(pressed, bind)) return command
  return undefined
}
