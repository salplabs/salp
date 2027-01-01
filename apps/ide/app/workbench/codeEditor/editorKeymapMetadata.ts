import type { editorCommands } from '@salplabs/pegea/commands'
import type { ActionKeybind, KeybindTarget } from '~/shell/actions/actions'
import { hasKeybindOverride, resolveKeybinds } from '~/shell/actions/keybinds'

/** Pure metadata for an editor command whose shortcut can be rebound in Settings. */
export type ConfigurableEditorCommandMeta = {
  /** Also the storage id of the override, shared with the IDE action keybinds. */
  id: string
  name: keyof typeof editorCommands
  label: string
  defaultKeybind: ActionKeybind
  /** Extra defaults that apply only until the user records their own shortcut. */
  aliases?: readonly ActionKeybind[]
  preventDefault?: boolean
}

function command(
  name: keyof typeof editorCommands,
  label: string,
  defaultKeybind: ActionKeybind,
  options?: Pick<ConfigurableEditorCommandMeta, 'aliases' | 'preventDefault'>
): ConfigurableEditorCommandMeta {
  return { name, id: `editor.${name}`, label, defaultKeybind, ...options }
}

const primary = (
  key: string,
  extra: Omit<ActionKeybind, 'key' | 'primary'> = {}
): ActionKeybind => ({ key, primary: true, ...extra })

export const configurableEditorCommandMetadata: readonly ConfigurableEditorCommandMeta[] = [
  // Mod+Alt+Left/Right belong to Go Back and Go Forward, which also work from the editor.
  command(
    'wordPartLeft',
    'Move by Word Part Left',
    primary('k', { second: { key: 'ArrowLeft', shift: false } })
  ),
  command(
    'wordPartRight',
    'Move by Word Part Right',
    primary('k', { second: { key: 'ArrowRight', shift: false } })
  ),
  command(
    'selectPartLeft',
    'Select Word Part Left',
    primary('ArrowLeft', { alt: true, shift: true })
  ),
  command(
    'selectPartRight',
    'Select Word Part Right',
    primary('ArrowRight', { alt: true, shift: true })
  ),
  command(
    'deletePartLeft',
    'Delete Word Part Left',
    primary('Backspace', { alt: true, shift: false })
  ),
  command(
    'deletePartRight',
    'Delete Word Part Right',
    primary('Delete', { alt: true, shift: false })
  ),
  command(
    'boxLeft',
    'Column Select Left',
    primary('k', { second: { key: 'ArrowLeft', shift: true } })
  ),
  command(
    'boxRight',
    'Column Select Right',
    primary('k', { second: { key: 'ArrowRight', shift: true } })
  ),
  command('boxUp', 'Column Select Up', primary('k', { second: { key: 'ArrowUp', shift: true } })),
  command(
    'boxDown',
    'Column Select Down',
    primary('k', { second: { key: 'ArrowDown', shift: true } })
  ),
  command('joinLines', 'Join Lines', primary('k', { second: { key: 'j' } })),
  command('sortLines', 'Sort Lines Ascending', primary('k', { second: { key: 'a' } })),
  command('reverseSort', 'Sort Lines Descending', primary('k', { second: { key: 'r' } })),
  command('trimTrailing', 'Trim Trailing Whitespace', primary('k', { second: { key: 't' } })),
  command('uppercase', 'Convert to Uppercase', primary('k', { second: { key: 'u' } })),
  command('lowercase', 'Convert to Lowercase', primary('k', { second: { key: 'l' } })),
  command('insertLineAbove', 'Insert Line Above', primary('Enter', { shift: true })),
  command('insertLineBelow', 'Insert Line Below', primary('Enter')),
  command('skipOccurrence', 'Skip Occurrence', primary('k', { second: primary('d') })),
  // Mod-# covers layouts where / needs Shift (e.g. German, where VS Code uses Cmd+#).
  command('toggleComment', 'Toggle Line Comment', primary('/'), { aliases: [primary('#')] }),
  command('toggleBlockComment', 'Toggle Block Comment', { key: 'a', shift: true, alt: true }),
  command('deleteLine', 'Delete Line', primary('k', { shift: true })),
  command('moveLineUp', 'Move Line Up', { key: 'ArrowUp', alt: true }),
  command('moveLineDown', 'Move Line Down', { key: 'ArrowDown', alt: true }),
  command('copyLineUp', 'Copy Line Up', { key: 'ArrowUp', shift: true, alt: true }),
  command('copyLineDown', 'Copy Line Down', { key: 'ArrowDown', shift: true, alt: true }),
  command('selectLine', 'Select Line', primary('l'), { preventDefault: true }),
  command('selectNextOccurrence', 'Add Next Occurrence to Selection', primary('d'), {
    preventDefault: true
  }),
  command('selectAllOccurrences', 'Select All Occurrences', primary('l', { shift: true })),
  command('cursorAtLineEnds', 'Add Cursor to Each Selected Line', {
    key: 'i',
    shift: true,
    alt: true
  }),
  command('indent', 'Indent Line', primary(']')),
  command('outdent', 'Outdent Line', primary('[')),
  command('addLineComment', 'Add Line Comment', primary('k', { second: primary('c') })),
  command('removeLineComment', 'Remove Line Comment', primary('k', { second: primary('u') })),
  command('foldAll', 'Fold All', primary('k', { second: primary('0') })),
  command('unfoldAll', 'Unfold All', primary('k', { second: primary('j') }))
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
