import {
  hasKeybindOverride,
  resolveKeybinds,
  type ActionKeybind,
  type KeybindTarget
} from '~/utils/actions'

/** Pure metadata for an editor command whose shortcut can be rebound in Settings. */
export type ConfigurableEditorCommandMeta = {
  /** Also the storage id of the override, shared with the IDE action keybinds. */
  id: string
  label: string
  defaultKeybind: ActionKeybind
  /** Extra defaults that apply only until the user records their own shortcut. */
  aliases?: readonly ActionKeybind[]
  preventDefault?: boolean
}

const primary = (
  key: string,
  extra: Omit<ActionKeybind, 'key' | 'primary'> = {}
): ActionKeybind => ({ key, primary: true, ...extra })

export const configurableEditorCommandMetadata: readonly ConfigurableEditorCommandMeta[] = [
  // Mod+Alt+Left/Right belong to Go Back and Go Forward, which also work from the editor.
  {
    id: 'editor.wordPartLeft',
    label: 'Move by Word Part Left',
    defaultKeybind: primary('k', { second: { key: 'ArrowLeft', shift: false } })
  },
  {
    id: 'editor.wordPartRight',
    label: 'Move by Word Part Right',
    defaultKeybind: primary('k', { second: { key: 'ArrowRight', shift: false } })
  },
  {
    id: 'editor.selectPartLeft',
    label: 'Select Word Part Left',
    defaultKeybind: primary('ArrowLeft', { alt: true, shift: true })
  },
  {
    id: 'editor.selectPartRight',
    label: 'Select Word Part Right',
    defaultKeybind: primary('ArrowRight', { alt: true, shift: true })
  },
  {
    id: 'editor.deletePartLeft',
    label: 'Delete Word Part Left',
    defaultKeybind: primary('Backspace', { alt: true, shift: false })
  },
  {
    id: 'editor.deletePartRight',
    label: 'Delete Word Part Right',
    defaultKeybind: primary('Delete', { alt: true, shift: false })
  },
  {
    id: 'editor.boxLeft',
    label: 'Column Select Left',
    defaultKeybind: primary('k', { second: { key: 'ArrowLeft', shift: true } })
  },
  {
    id: 'editor.boxRight',
    label: 'Column Select Right',
    defaultKeybind: primary('k', { second: { key: 'ArrowRight', shift: true } })
  },
  {
    id: 'editor.boxUp',
    label: 'Column Select Up',
    defaultKeybind: primary('k', { second: { key: 'ArrowUp', shift: true } })
  },
  {
    id: 'editor.boxDown',
    label: 'Column Select Down',
    defaultKeybind: primary('k', { second: { key: 'ArrowDown', shift: true } })
  },
  {
    id: 'editor.joinLines',
    label: 'Join Lines',
    defaultKeybind: primary('k', { second: { key: 'j' } })
  },
  {
    id: 'editor.sortLines',
    label: 'Sort Lines Ascending',
    defaultKeybind: primary('k', { second: { key: 'a' } })
  },
  {
    id: 'editor.reverseSort',
    label: 'Sort Lines Descending',
    defaultKeybind: primary('k', { second: { key: 'r' } })
  },
  {
    id: 'editor.trimTrailing',
    label: 'Trim Trailing Whitespace',
    defaultKeybind: primary('k', { second: { key: 't' } })
  },
  {
    id: 'editor.uppercase',
    label: 'Convert to Uppercase',
    defaultKeybind: primary('k', { second: { key: 'u' } })
  },
  {
    id: 'editor.lowercase',
    label: 'Convert to Lowercase',
    defaultKeybind: primary('k', { second: { key: 'l' } })
  },
  {
    id: 'editor.insertLineAbove',
    label: 'Insert Line Above',
    defaultKeybind: primary('Enter', { shift: true })
  },
  { id: 'editor.insertLineBelow', label: 'Insert Line Below', defaultKeybind: primary('Enter') },
  {
    id: 'editor.skipOccurrence',
    label: 'Skip Occurrence',
    defaultKeybind: primary('k', { second: primary('d') })
  },
  // Mod-# covers layouts where / needs Shift (e.g. German, where VS Code uses Cmd+#).
  {
    id: 'editor.toggleComment',
    label: 'Toggle Line Comment',
    defaultKeybind: primary('/'),
    aliases: [primary('#')]
  },
  {
    id: 'editor.toggleBlockComment',
    label: 'Toggle Block Comment',
    defaultKeybind: { key: 'a', shift: true, alt: true }
  },
  {
    id: 'editor.deleteLine',
    label: 'Delete Line',
    defaultKeybind: primary('k', { shift: true })
  },
  {
    id: 'editor.moveLineUp',
    label: 'Move Line Up',
    defaultKeybind: { key: 'ArrowUp', alt: true }
  },
  {
    id: 'editor.moveLineDown',
    label: 'Move Line Down',
    defaultKeybind: { key: 'ArrowDown', alt: true }
  },
  {
    id: 'editor.copyLineUp',
    label: 'Copy Line Up',
    defaultKeybind: { key: 'ArrowUp', shift: true, alt: true }
  },
  {
    id: 'editor.copyLineDown',
    label: 'Copy Line Down',
    defaultKeybind: { key: 'ArrowDown', shift: true, alt: true }
  },
  {
    id: 'editor.selectLine',
    label: 'Select Line',
    defaultKeybind: primary('l'),
    preventDefault: true
  },
  {
    id: 'editor.selectNextOccurrence',
    label: 'Add Next Occurrence to Selection',
    defaultKeybind: primary('d'),
    preventDefault: true
  },
  {
    id: 'editor.selectAllOccurrences',
    label: 'Select All Occurrences',
    defaultKeybind: primary('l', { shift: true })
  },
  {
    id: 'editor.cursorAtLineEnds',
    label: 'Add Cursor to Each Selected Line',
    defaultKeybind: { key: 'i', shift: true, alt: true }
  },
  { id: 'editor.indent', label: 'Indent Line', defaultKeybind: primary(']') },
  { id: 'editor.outdent', label: 'Outdent Line', defaultKeybind: primary('[') },
  {
    id: 'editor.addLineComment',
    label: 'Add Line Comment',
    defaultKeybind: primary('k', { second: primary('c') })
  },
  {
    id: 'editor.removeLineComment',
    label: 'Remove Line Comment',
    defaultKeybind: primary('k', { second: primary('u') })
  },
  {
    id: 'editor.foldAll',
    label: 'Fold All',
    defaultKeybind: primary('k', { second: primary('0') })
  },
  {
    id: 'editor.unfoldAll',
    label: 'Unfold All',
    defaultKeybind: primary('k', { second: primary('j') })
  }
]

/** Shortcuts that run a command now: the user's own, or the default plus its aliases. */
export function activeEditorKeybinds(
  command: Pick<ConfigurableEditorCommandMeta, 'id' | 'defaultKeybind' | 'aliases'>
): readonly ActionKeybind[] {
  return resolveKeybinds(command, [command.defaultKeybind, ...(command.aliases ?? [])])
}

/** The commands a focused text editor offers the chord tracker; the editor runs them itself. */
export function editorKeybindTargets(): KeybindTarget[] {
  return configurableEditorCommandMetadata.map(command => ({
    keybinds: activeEditorKeybinds(command),
    customized: hasKeybindOverride(command.id)
  }))
}
