import type { ActionKeybind, IdeActionGroup } from '~/utils/actions'
import type { JsonFormCommand, JsonFormCommandTarget } from './jsonFormContracts'

export type { JsonFormCommand, JsonFormCommandTarget }

const commands = [
  ['nextRow', 'Select next setting', { key: 'ArrowDown' }],
  ['previousRow', 'Select previous setting', { key: 'ArrowUp' }],
  ['firstRow', 'Select first setting', { key: 'Home' }],
  ['lastRow', 'Select last setting', { key: 'End' }],
  ['expand', 'Open setting or go inside', { key: 'ArrowRight' }],
  ['collapse', 'Close setting or go outside', { key: 'ArrowLeft' }],
  ['edit', 'Edit selected setting', { key: 'Enter' }],
  ['add', 'Add a setting', { key: 'Enter', primary: true }],
  ['goToDefinition', 'Go to definition', { key: 'F12' }],
  ['rename', 'Rename setting', { key: 'F2' }],
  ['selectAlike', 'Select all settings alike', { key: 'l', primary: true }],
  ['moveDown', 'Move setting down', { key: 'ArrowDown', alt: true }],
  ['moveUp', 'Move setting up', { key: 'ArrowUp', alt: true }],
  ['toggleComment', 'Toggle property comment', { key: '/', primary: true }],
  ['duplicate', 'Duplicate setting', { key: 'd', primary: true }],
  ['delete', 'Remove selected setting', { key: 'Delete' }],
  ['deleteBackward', 'Remove selected setting with Backspace', { key: 'Backspace' }]
] as const satisfies ReadonlyArray<readonly [JsonFormCommand, string, ActionKeybind]>

type ListedCommand = (typeof commands)[number][0]
type UnlistedCommand = Exclude<JsonFormCommand, ListedCommand>
const everyCommandListed: [UnlistedCommand] extends [never] ? true : UnlistedCommand = true
void everyCommandListed

/** Shared by standalone forms, the editor action registry, and Settings. */
export function createJsonFormRowActionGroup(target: JsonFormCommandTarget): IdeActionGroup {
  return {
    id: 'json-form-rows',
    label: 'Visual Editor',
    actions: commands.map(([command, title, defaultKeybind]) => ({
      id: `jsonForm.${command}`,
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
