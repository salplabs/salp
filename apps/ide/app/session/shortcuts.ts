import type { useIdeAppActions } from '~/shell/actions/useIdeAppActions'
import type { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import type { KeybindTarget } from '~/shell/actions/actions'
import { onKeybindChange } from '~/shell/actions/keybinds'
import { createKeybindChords } from '~/shell/actions/keybindChords'
import { isContentEditableTarget, isUiInputTarget } from '~/shell/actions/keyboard'
import { locationMouseNavigation } from '~/workbench/editor/locationHistory'
import { editorKeybindTargets } from '~/workbench/codeEditor/editorKeymapMetadata'

export function createShortcuts({
  ideActions,
  navigation,
  focusedGroupId
}: {
  ideActions: ReturnType<typeof useIdeAppActions>['ideActions']
  navigation: ReturnType<typeof useIdeFileOpeners>['navigation']
  focusedGroupId(): string
}) {
  function isEditableTarget(target: EventTarget | null): boolean {
    return isUiInputTarget(target) || isContentEditableTarget(target)
  }
  function isFocusedEditorTarget(target?: EventTarget | null): boolean {
    if (typeof document === 'undefined' || typeof Element === 'undefined') {
      return false
    }
    const element = target instanceof Element ? target : document.activeElement
    const group = element?.closest<HTMLElement>('[data-salp-editor-group]')
    return group?.dataset.salpEditorGroup === focusedGroupId()
  }
  /** Whether app shortcuts may handle this key. */
  function acceptsAppShortcut(event: KeyboardEvent): boolean {
    // Inputs keep the keys that can edit their text. Contenteditable elements are handled below.
    if (isUiInputTarget(event.target))
      return (
        (event.metaKey || event.ctrlKey) &&
        (event.shiftKey ? /^[a-uw-y]$/i : /^p$/i).test(event.key)
      )
    const isMinecraftLaunchKey =
      event.key.toLowerCase() === 'f5' &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey
    if (isEditableTarget(event.target) && !isMinecraftLaunchKey) {
      // The code editor and inputs have their own undo history. Undo must not run in the active
      // visual editor instead.
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
        return false
      }
      if (!(event.metaKey || event.ctrlKey)) {
        return false
      }
    }
    return true
  }
  // Cached until a shortcut changes, because a focused editor reads this on every key press.
  let editorTargets: readonly KeybindTarget[] | undefined
  const stopEditorTargets = onKeybindChange(() => {
    editorTargets = undefined
  })
  const chords = createKeybindChords((event, pressed) => {
    const target = event.target instanceof Element ? event.target : null
    // Editor commands come before app commands. They only run in the text, not in the editor's
    // panels.
    const inEditor = target?.closest('.pegea-content')
      ? (editorTargets ??= editorKeybindTargets())
      : []
    // App shortcuts can't start with a key that types text.
    if (!pressed.first && !acceptsAppShortcut(event)) return inEditor
    const inApp = ideActions.keybindTargets(event, pressed, {
      editorFocused: isFocusedEditorTarget(target)
    })
    return inApp.length ? [...inEditor, ...inApp] : inEditor
  })
  let stopChords: (() => void) | undefined
  async function onKeydown(event: KeyboardEvent) {
    // The code editor handles its own shortcuts first and calls `preventDefault`.
    if (event.defaultPrevented || !acceptsAppShortcut(event)) return
    await ideActions.handleKeydown(event, {
      editorFocused: isFocusedEditorTarget(event.target)
    })
  }
  const onLocationMouse = locationMouseNavigation(
    navigation,
    target =>
      target instanceof Element &&
      !!target.closest('[data-salp-workbench]') &&
      !isUiInputTarget(target)
  )

  function listen() {
    window.addEventListener('mousedown', onLocationMouse, true)
    window.addEventListener('auxclick', onLocationMouse, true)
    stopChords = chords.listen()
    window.addEventListener('keydown', onKeydown)
  }

  function dispose() {
    navigation.dispose()
    window.removeEventListener('mousedown', onLocationMouse, true)
    window.removeEventListener('auxclick', onLocationMouse, true)
    stopChords?.()
    stopEditorTargets()
    window.removeEventListener('keydown', onKeydown)
  }

  return {
    listen,
    dispose,
    pending: chords.pending,
    runMenuAction(id: string) {
      chords.cancel()
      void ideActions.run(id, { editorFocused: isFocusedEditorTarget() })
    }
  }
}
