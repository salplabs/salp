import type { Accessor } from '@solidjs/signals'
import type { useProjectWorkspace } from '../project/useProjectWorkspace'
import { useIdeActions } from './useIdeActions'
import {
  eventMatchesKeybind,
  type PressedKeys,
  type IdeAction,
  type ActionContext
} from '~/utils/actions'
import { browserCopyTarget, browserEditTarget, browserPasteTarget } from '~/utils/keyboard'
import { createBrowserInput } from './appActions/browserInput'
import { buildActions, type BuildActionOptions } from './appActions/buildActions'
import { editActions, type EditActionOptions } from './appActions/editActions'
import { fileActions, type FileActionOptions } from './appActions/fileActions'
import { helpActions, type HelpActionOptions } from './appActions/helpActions'
import { runActions, type RunActionOptions } from './appActions/runActions'
import { browserTabReservesTabKeys } from './appActions/tabActions'
import { viewActions, type ViewActionOptions } from './appActions/viewActions'

/** What the commands need. Each topic in `appActions` lists its own part. */
export interface IdeAppActionsOptions
  extends
    EditActionOptions,
    FileActionOptions,
    ViewActionOptions,
    RunActionOptions,
    BuildActionOptions,
    HelpActionOptions {
  workspace: ReturnType<typeof useProjectWorkspace>
  dirtyCount: Accessor<number>
  /** Changes when an editor may answer differently whether an action is available. */
  editorRevision: Accessor<number>
  /** Commands for the agent's threads. */
  agentActions?: () => IdeAction[]
  /** Script debugger commands (desktop only). */
  debuggerActions?: () => IdeAction[]
}

/** The commands of the app, their shortcuts and what they are available for. */
export function useIdeAppActions(options: IdeAppActionsOptions) {
  const { workspace, editor, dirtyCount, editorRevision } = options
  const input = createBrowserInput()
  const clipboardTarget = () => options.clipboardTarget?.() ?? null
  const browserReservesTabKeys = browserTabReservesTabKeys(workspace.runtimeKind?.())

  // Read on demand, so whoever asks follows only what it uses: not every action the focus,
  // the selection and the number of unsaved files.
  const context: ActionContext = {
    get hasProject() {
      return !!workspace.project()
    },
    get inputFocused() {
      return input.target() !== null
    },
    get browserCopyAvailable() {
      return input.browserCopyAvailable() && !clipboardTarget()
    },
    get browserPasteAvailable() {
      return input.browserPasteAvailable() && !clipboardTarget()
    },
    get dirtyCount() {
      return dirtyCount()
    },
    get actionRevision() {
      return editorRevision()
    }
  }
  /** The same as the browser has it now, for an action that is about to run. */
  const contextNow: ActionContext = Object.create(context, {
    hasProject: { get: () => !!workspace.projectNow() },
    inputFocused: { get: () => browserEditTarget() !== null },
    browserCopyAvailable: { get: () => browserCopyTarget() !== null && !clipboardTarget() },
    browserPasteAvailable: { get: () => browserPasteTarget() && !clipboardTarget() }
  })
  const actionContext = () => context

  const ideActions = useIdeActions({
    context: actionContext,
    contextNow: () => contextNow,
    // Asked again only when what this list itself reads changes. State that changes more often,
    // like what is available, belongs in the functions of an action.
    actions: (): IdeAction[] => [
      ...editActions(options, input),
      ...runActions(options),
      ...(options.agentActions?.() ?? []),
      ...(options.debuggerActions?.() ?? []),
      ...buildActions(options),
      ...fileActions(options, browserReservesTabKeys),
      ...viewActions(options, browserReservesTabKeys),
      ...helpActions(options)
    ],
    groups: () => editor()?.getActionGroups?.() ?? []
  })

  /** Leave the standard Copy gesture to the browser even if Copy was rebound. */
  const isBrowserCopy = (event: KeyboardEvent) =>
    !clipboardTarget() &&
    eventMatchesKeybind(event, { key: 'c', primary: true }) &&
    !!browserCopyTarget()

  /** Leave the standard Paste gesture to the native paste event even if Paste was rebound. */
  const isBrowserPaste = (event: KeyboardEvent) =>
    !clipboardTarget() &&
    eventMatchesKeybind(event, { key: 'v', primary: true }) &&
    browserPasteTarget()

  const isBrowserClipboardShortcut = (event: KeyboardEvent) =>
    isBrowserCopy(event) || isBrowserPaste(event)

  return {
    ideActions: {
      ...ideActions,
      handleKeydown(event: KeyboardEvent, contextOverride?: Partial<ActionContext>) {
        if (isBrowserClipboardShortcut(event)) return Promise.resolve(false)
        return ideActions.handleKeydown(event, contextOverride)
      },
      /** The actions `event` could trigger, for the chord tracker. */
      keybindTargets(
        event: KeyboardEvent,
        pressed: PressedKeys,
        contextOverride?: Partial<ActionContext>
      ) {
        return isBrowserClipboardShortcut(event)
          ? []
          : ideActions.keybindTargets(pressed, contextOverride)
      }
    },
    actionContext
  }
}
