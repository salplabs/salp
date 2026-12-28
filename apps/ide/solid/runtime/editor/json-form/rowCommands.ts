import { createJsonFormRowActionGroup } from '../../../../app/features/json-form/jsonFormCommands'
import type { JsonFormCommand } from '../../../../app/features/json-form/jsonFormContracts'
import { pressedKeys, pressesKeybind, resolveKeybinds } from '../../../../app/utils/actions'

const actions = createJsonFormRowActionGroup({}).actions
/** Canonical shortcut preferences are a service; native form selection remains Solid-owned. */
export function jsonRowCommandForKey(event: KeyboardEvent): JsonFormCommand | undefined {
  const pressed = pressedKeys(event)
  const matched = actions.find(action =>
    resolveKeybinds(action).some(bind => pressesKeybind(pressed, bind))
  )
  return matched?.id.slice('jsonForm.'.length) as JsonFormCommand | undefined
}
