import { onSettled, untrack, type Accessor } from '@solidjs/signals'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'
import { createActionRegistry, type IdeAction, type ActionContext } from './actions'
import { eventMatchesKeybind, type PressedKeys } from './keybinds'
import { browserCopyTarget, browserEditTarget, browserPasteTarget } from './keyboard'
import { createBrowserInput } from './browserInput'
import { buildActions, type BuildActionOptions } from './buildActions'
import { editActions, type EditActionOptions } from './editActions'
import { fileActions, type FileActionOptions } from './fileActions'
import { helpActions, type HelpActionOptions } from './helpActions'
import { runActions, type RunActionOptions } from './runActions'
import { browserTabReservesTabKeys } from './tabActions'
import { viewActions, type ViewActionOptions } from './viewActions'

export interface IdeAppActionsOptions {
  edit: EditActionOptions
  file: FileActionOptions
  view: ViewActionOptions
  run: RunActionOptions
  build: BuildActionOptions
  help: HelpActionOptions
  workspace: Pick<ReturnType<typeof useProjectWorkspace>, 'runtimeKind' | 'project' | 'projectNow'>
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
  const { workspace, edit, dirtyCount, editorRevision } = options
  const input = createBrowserInput()
  const clipboardTarget = () => edit.clipboardTarget?.() ?? null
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
  const contextFor = (override?: Partial<ActionContext>): ActionContext =>
    override ? Object.create(contextNow, Object.getOwnPropertyDescriptors(override)) : contextNow

  const registry = createActionRegistry()
  onSettled(() =>
    untrack(() =>
      registry.registerSource('ide-actions', {
        // Asked again only when what this list itself reads changes. State that changes more often,
        // like what is available, belongs in the functions of an action.
        actions: (): IdeAction[] => [
          ...editActions(options.edit, input),
          ...runActions(options.run),
          ...(options.agentActions?.() ?? []),
          ...(options.debuggerActions?.() ?? []),
          ...buildActions(options.build),
          ...fileActions(options.file, browserReservesTabKeys),
          ...viewActions(options.view, browserReservesTabKeys),
          ...helpActions(options.help)
        ],
        groups: () => edit.editor()?.getActionGroups?.() ?? []
      })
    )
  )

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
      registry,
      run: (id: string, override?: Partial<ActionContext>) =>
        registry.run(id, contextFor(override)),
      handleKeydown(event: KeyboardEvent, contextOverride?: Partial<ActionContext>) {
        if (isBrowserClipboardShortcut(event)) return Promise.resolve(false)
        return registry.handleKeydown(event, contextFor(contextOverride))
      },
      /** The actions `event` could trigger, for the chord tracker. */
      keybindTargets(
        event: KeyboardEvent,
        pressed: PressedKeys,
        contextOverride?: Partial<ActionContext>
      ) {
        return isBrowserClipboardShortcut(event)
          ? []
          : registry.keybindTargets(pressed, contextFor(contextOverride))
      }
    },
    actionContext: () => context
  }
}
