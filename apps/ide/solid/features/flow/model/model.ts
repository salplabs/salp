import type { JsonFormCommand } from '../../../../app/features/json-form/jsonFormContracts'
import { createEffect, onCleanup, untrack } from '@solidjs/signals'
import type { Signal as Ref, Accessor } from '@solidjs/signals'

import type { CodeMirrorRuntimeInput } from '../../../../app/workbench/codemirror/runtime/types'
import type { EditorLanguage } from '../../../../app/workbench/codemirror/editorLanguage'
import type { EditorPaneHandle } from '../../../../app/workbench/editor/editorRegistry'
import {
  createFlowController,
  type FlowEditorWorkspaceProps
} from '../../../../app/features/flow/runtime/createFlowController'
import type { EditorPanelCommands } from '@salpland/ui/editor-panel-model'
import { flowMenuKey, projectFlow, type FlowController } from './projection'

type Method = {
  [K in keyof FlowController]: FlowController[K] extends (...args: never[]) => unknown ? K : never
}[keyof FlowController]
type Call = <K extends Method>(
  method: K,
  ...args: FlowController[K] extends (...args: infer A) => unknown ? A : never
) => FlowController[K] extends (...args: never[]) => infer R ? R | undefined : never
export type FlowField =
  | 'query'
  | 'componentLibraryFilter'
  | 'groupNameDraft'
  | 'eventNameDraft'
  | 'connectionError'
  | 'disconnectingPortId'
export type FlowCommands = {
  call: Call
  set<K extends FlowField>(
    field: K,
    value: FlowController[K] extends Ref<infer V>
      ? V
      : FlowController[K] extends Accessor<infer V>
        ? V
        : never
  ): void
  bind(field: 'canvas' | 'librarySearchContainer', element: HTMLElement | null): void
  openSource(): void
  runMenu(id: string): void
  disconnect(id: string): void
  panels: EditorPanelCommands
  loadOptions: FlowController['loadOptions']
  codeOptions(pointer: string, language: EditorLanguage): CodeMirrorRuntimeInput
  commandForKey?: (event: KeyboardEvent) => JsonFormCommand | undefined
}
/** One view controller over the session's existing source/layout resources and transaction owner. */
export function createFlowNativeModel(
  props: FlowEditorWorkspaceProps,
  current: () => boolean,
  codeOptions: FlowCommands['codeOptions'] = (_pointer, language) => ({
    modelValue: '',
    language,
    boundToDocumentResource: false
  }),
  commandForKey?: FlowCommands['commandForKey']
) {
  let handle: EditorPaneHandle = {}
  const controller = createFlowController(props, {
    expose(value: EditorPaneHandle) {
      handle = value
    }
  })
  const snapshot = projectFlow(controller)
  const listeners = new Set<() => void>()
  createEffect(
    () => snapshot(),
    () => {
      untrack(() => {
        for (const listener of listeners) listener()
      })
    }
  )
  onCleanup(() => listeners.clear())
  const commands: FlowCommands = {
    call: ((name: Method, ...args: unknown[]) => {
      if (!current()) return undefined
      const failed = (cause: unknown) => {
        if (current())
          controller.commandState.update(draft => {
            draft.connectionError = cause instanceof Error ? cause.message : String(cause)
          })
      }
      try {
        const operation = controller[name]
        const result =
          typeof operation === 'function' ? Reflect.apply(operation, controller, args) : undefined
        return result instanceof Promise ? result.catch(failed) : result
      } catch (cause) {
        failed(cause)
      }
    }) as Call,
    set: (field, value) => {
      if (current())
        controller.commandState.update(draft => {
          Object.assign(draft, { [field]: value })
        })
    },
    bind: (field, element) => {
      if (current())
        untrack(() => {
          controller.commandState.update(draft => {
            draft[field] = element
          })
        })
    },
    openSource: () => {
      if (current()) props.onOpenSource?.()
    },
    runMenu: id => {
      if (!current()) return
      const [ticket, section, index, label] = id.split('|')
      if (ticket !== flowMenuKey(controller)) return
      const item = controller.contextMenuItems()[Number(section)]?.[Number(index)]
      if (item && !item.disabled && encodeURIComponent(item.label) === label) item.onSelect()
    },
    disconnect: id => {
      if (!current()) return
      const edge = controller.disconnectingEdges().find(edge => edge.id === id)
      if (edge) void controller.disconnectReceivingEdge(edge)
    },
    panels: {
      activate: id => {
        if (current()) controller.panelLayout.activate(id)
      },
      toggle: id => {
        if (current()) controller.panelLayout.toggle(id)
      },
      setOpen: (id, value) => {
        if (current()) controller.panelLayout.setOpen(id, value)
      },
      setCollapsed: (id, value) => {
        if (current()) controller.panelLayout.setCollapsed(id, value)
      },
      setSize: (id, value) => {
        if (current()) controller.panelLayout.setSize(id, value)
      },
      resetSize: id => {
        if (current()) controller.panelLayout.resetSize(id)
      },
      resizeEnd: () => {
        if (current()) controller.panelLayout.notifyResizeEnd()
      }
    },
    codeOptions,
    commandForKey,
    loadOptions: (...args) =>
      current()
        ? controller.loadOptions(...args)
        : Promise.resolve({ items: [], isIncomplete: false })
  }
  return {
    model: {
      getSnapshot: () => untrack(() => snapshot()),
      subscribe: (listener: () => void) => {
        if (!current()) return () => {}
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      commands
    },
    handle,
    controller
  }
}
