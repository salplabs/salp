import { FORM_COMMANDS, type FormCommand } from '@salplabs/editor-json-form/view'
import type { AppActionGroup } from '~/shell/actions/actions'
import type { JsonFormCommandTarget } from './jsonFormContracts'

const titles: Record<FormCommand, string> = {
  nextRow: 'Select next setting',
  previousRow: 'Select previous setting',
  firstRow: 'Select first setting',
  lastRow: 'Select last setting',
  expand: 'Open setting or go inside',
  collapse: 'Close setting or go outside',
  edit: 'Edit selected setting',
  add: 'Add a setting',
  goToDefinition: 'Go to definition',
  rename: 'Rename setting',
  selectAlike: 'Select all settings alike',
  moveDown: 'Move setting down',
  moveUp: 'Move setting up',
  toggleComment: 'Toggle property comment',
  duplicate: 'Duplicate setting',
  delete: 'Remove selected setting',
  deleteBackward: 'Remove selected setting with Backspace'
}

export const rowCommands = FORM_COMMANDS.map(([command, defaultKeybind]) => ({
  command,
  title: titles[command],
  defaultKeybind,
  id: `jsonForm.${command}`
}))

/** Shared by standalone forms, the editor action registry, and Settings. */
export function createJsonFormRowActionGroup(target: JsonFormCommandTarget): AppActionGroup {
  return {
    id: 'json-form-rows',
    label: 'Visual Editor',
    actions: rowCommands.map(({ command, title, defaultKeybind, id }) => ({
      id,
      title,
      category: 'Visual Editor',
      defaultKeybind,
      requiresEditorFocus: true,
      surfaces: { tabBar: false },
      disabled: () => target.canRunRowCommand?.(command) === false,
      run: () => target.runRowCommand?.(command)
    }))
  }
}
