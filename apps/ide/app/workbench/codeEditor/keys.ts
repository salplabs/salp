import { editorCommands } from '@salpland/pegea/commands'
import { runCommand, type EditorView } from '@salpland/pegea'
import {
  onKeybindChange,
  pressedKeys,
  pressesKeybind,
  type ActionKeybind
} from '../../utils/actions'
import { isMacPlatform, normalizedKeyboardEvent } from '../../utils/keyboard'
import type { CodeEditor } from './codeEditor'
import {
  activeEditorKeybinds,
  configurableEditorCommandMetadata,
  type ConfigurableEditorCommandMeta
} from './editorKeymapMetadata'
import type { EditorPanels } from './panels'

/** A command and one of its shortcuts, in one flat list that every key goes through. */
interface BoundCommand {
  readonly meta: ConfigurableEditorCommandMeta
  readonly name: keyof typeof editorCommands
  readonly keybind: ActionKeybind
}

/** All editors have the same keys, and read them again only after the user changed one. */
let bound: readonly BoundCommand[] | undefined
let watchesKeybinds = false

function boundCommands(): readonly BoundCommand[] {
  if (!watchesKeybinds) {
    watchesKeybinds = true
    onKeybindChange(() => (bound = undefined))
  }
  return (bound ??= configurableEditorCommandMetadata.flatMap(meta =>
    activeEditorKeybinds(meta).map(keybind => ({
      meta,
      name: meta.id.slice('editor.'.length) as BoundCommand['name'],
      keybind
    }))
  ))
}

/** Runs the commands whose keys the user can change. */
function runConfigured(view: EditorView, event: KeyboardEvent, mac: boolean): boolean {
  const pressed = pressedKeys(event, mac)
  const commands = boundCommands()
  for (let index = 0; index < commands.length; index++) {
    const { meta, name, keybind } = commands[index]!
    if (!pressesKeybind(pressed, keybind)) continue
    // The second stroke of a chord is never text, even if the command has nothing to do.
    return runCommand(view, editorCommands[name]) || !!meta.preventDefault || !!keybind.second
  }
  return false
}

/** The keys that also work while the search panel has the focus. */
export function runPanelKey(panels: EditorPanels, event: KeyboardEvent, mac = isMacPlatform()) {
  const { key, altKey, shiftKey } = event
  const isMod = mac ? event.metaKey : event.ctrlKey
  const hasOther = mac ? event.ctrlKey : event.metaKey
  if (hasOther) return false
  const direction = shiftKey ? -1 : 1
  if (key === 'Enter' && altKey && !shiftKey) {
    panels.withSearch(search => (isMod ? search.replaceAll() : search.selectAll()))
    return true
  }
  if (altKey) return false
  if (key === 'F3' && !isMod) {
    panels.withSearch(search => search.go(direction))
    return true
  }
  if (key === 'Escape' && !isMod && !shiftKey) return panels.closeDialog() || panels.closeSearch()
  if (!isMod) return false
  switch (key.toLowerCase()) {
    case 'f':
      if (shiftKey) return false
      panels.openSearch()
      return true
    case 'h':
      if (shiftKey) return false
      panels.openSearch(true)
      return true
    case 'g':
      panels.withSearch(search => search.go(direction))
      return true
    default:
      return false
  }
}

function runEditorKey(editor: CodeEditor, event: KeyboardEvent, mac: boolean): boolean {
  const { panels, commands } = editor
  const { key, altKey, shiftKey, ctrlKey, metaKey } = event
  const isMod = mac ? metaKey : ctrlKey
  const letter = key.toLowerCase()
  // Control and G goes to a line on every platform, before Command and G searches on.
  if (letter === 'g' && !shiftKey && ((ctrlKey && !metaKey && !altKey) || (isMod && altKey))) {
    void panels.goToLine()
    return true
  }
  if (runPanelKey(panels, event, mac)) return true
  if (isMod && !altKey) {
    if (letter === 'm' && shiftKey) {
      commands.showProblems()
      return true
    }
    if (key === '.' && !shiftKey) {
      if (!commands.canFix) return false
      void commands.showActions()
      return true
    }
    return false
  }
  if (ctrlKey || metaKey) return false
  if (altKey) {
    if (!shiftKey || letter !== 'f') return false
    // Without a formatter, the key still must not type its character.
    void editor.format()
    return true
  }
  switch (key) {
    case 'Escape':
      return commands.closeDefinition()
    case 'F2':
      if (shiftKey || !commands.canRename) return false
      void commands.rename()
      return true
    case 'F8':
      return commands.goToProblem(shiftKey ? -1 : 1)
    case 'F12':
      if (shiftKey ? !commands.canFindReferences : !commands.canFindDefinition) return false
      void (shiftKey ? commands.findReferences() : commands.goToDefinition())
      return true
    default:
      return false
  }
}

/** Handles the keys of the IDE in an editor. Those of the editor itself come after them. */
export function attachKeys(editor: CodeEditor): () => void {
  const { keyHandlers, textHandlers } = editor.view
  const { view } = editor
  const mac = isMacPlatform()
  /** Safari only tells which character Option makes once it is about to be typed. */
  let pending: KeyboardEvent | undefined
  const run = (event: KeyboardEvent) =>
    runConfigured(view, event, mac) || runEditorKey(editor, event, mac)
  const onKey = (event: KeyboardEvent) => {
    pending = undefined
    const normalized = normalizedKeyboardEvent(event, mac)
    if (run(normalized ?? event)) return true
    if (mac && !normalized && event.key.length === 1 && !event.metaKey && !event.ctrlKey)
      pending = event
    return false
  }
  const onText = (text: string) => {
    const event = pending
    pending = undefined
    const normalized = event && normalizedKeyboardEvent(event, mac, text)
    return !!normalized && run(normalized)
  }
  keyHandlers.unshift(onKey)
  textHandlers.unshift(onText)
  return () => {
    keyHandlers.splice(keyHandlers.indexOf(onKey), 1)
    textHandlers.splice(textHandlers.indexOf(onText), 1)
  }
}
