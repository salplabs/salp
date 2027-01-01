import { onCleanup, onSettled } from '@solidjs/signals'
import { isContentEditableTarget, isUiInputTarget } from '~/shell/actions/keyboard'
import type { ModelAnimationBinding } from '../animation/useModelAnimationBinding'
import type { ModelRuntime } from '../runtime'
import type { StudioHistory } from './history'
import type { ModelEditState } from './state'
import type { NudgeDirection, ViewCommands } from './viewCommands'

const ARROWS: Record<string, NudgeDirection | undefined> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down'
}

/** The keys of the studio that the user can't change in the settings. */
export function bindStudioKeys(
  runtime: ModelRuntime,
  {
    state: { selection, sidePanel },
    animation: { keys, timeline },
    view,
    history,
    deleteSelection,
    useSelectTool
  }: {
    state: ModelEditState
    animation: ModelAnimationBinding
    view: ViewCommands
    history: StudioHistory
    deleteSelection: () => void
    useSelectTool: () => void
  }
) {
  function pressEscape(event: KeyboardEvent) {
    // Escape that closes a menu or dialog must not also change the tool.
    const target = event.target as Element | null
    if (target?.closest?.('[role="menu"], [role="dialog"], [data-dismissable-layer]')) return
    if (sidePanel() === 'animate' && keys.time() !== null) timeline.clearSelectedKeyframe()
    else if (selection.selectionCount() > 1 || selection.tool() === 'select')
      selection.clearSelection()
    else useSelectTool()
  }

  function pressArrow(event: KeyboardEvent, direction: NudgeDirection) {
    if (sidePanel() === 'animate') {
      if (direction !== 'left' && direction !== 'right') return
      event.preventDefault()
      timeline.navigateAnimateKeyframe(direction === 'left' ? 'previous' : 'next')
    } else if (selection.editSelection()) {
      event.preventDefault()
      view.nudgeSelection(direction, event.shiftKey)
    }
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || !runtime.isShown() || !runtime.ownsKey(event)) return
    if (isUiInputTarget(event.target) || isContentEditableTarget(event.target)) return
    if (event.metaKey || event.ctrlKey) {
      const key = event.key.toLowerCase()
      if (key !== 'z' && key !== 'y') return
      event.preventDefault()
      void (key === 'y' || event.shiftKey ? history.redo() : history.undo())
      return
    }
    if (event.altKey) return
    const direction = ARROWS[event.key]
    if (direction) pressArrow(event, direction)
    else if (event.key === 'Backspace') {
      // Delete is a rebindable action; Backspace mirrors it for laptop keyboards.
      event.preventDefault()
      deleteSelection()
    } else if (event.key === 'Escape') pressEscape(event)
  }

  onSettled(() => window.addEventListener('keydown', onKeydown))
  onCleanup(() => window.removeEventListener('keydown', onKeydown))
}
