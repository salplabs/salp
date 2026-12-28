import { createSignal, onCleanup } from '@solidjs/signals'

import type { NativePane } from '../../editor/nativePane'
import type { NativeEditorRegistrations } from '../../editor/nativeRegistrations'
import type {
  EditorCodeState,
  EditorGroupElements,
  EditorGroupServices,
  EditorGroupSnapshot,
  EditorWorkspaceServices,
  EditorWorkspaceSnapshot
} from '../../editor/contracts'

export type WorkbenchEditorGroupBinding = {
  elements: ReturnType<typeof createSignal<EditorGroupElements | null>>
  code: ReturnType<typeof createSignal<EditorCodeState>>
  publish(snapshot: EditorGroupSnapshot): void
  publishCode(state: EditorCodeState): void
  publishPane(pane: NativePane | null): void
  bindNativeRegistrations?(registrations: NativeEditorRegistrations): () => void
  registerCode(
    menu: () => import('../../editor/contracts').EditorMenuItem[][],
    run: (id: string) => void,
    detail?: () => string | undefined
  ): () => void
}
/** The controller retains canonical session ancestry;
 only chrome snapshots cross to the presentation. */
export function useWorkbenchEditorWorkspace() {
  const snapshot = createSignal<EditorWorkspaceSnapshot | null>(null)
  const groups = new Map<
    string,
    { services: EditorGroupServices; snapshot?: EditorGroupSnapshot }
  >()
  let layout = {
    ids: [] as string[],
    focusedGroupId: '',
    widths: [] as string[],
    minSplitPercent: 15
  }
  let setSplitLayout: EditorWorkspaceServices['setSplitLayout'] = () => {}
  let resetWidths = () => {}
  let disposed = false
  const publish = () => {
    if (!disposed)
      snapshot[1](() => ({
        groups: layout.ids.flatMap(id => groups.get(id)?.snapshot ?? []),
        focusedGroupId: layout.focusedGroupId,
        widths: layout.widths,
        minSplitPercent: layout.minSplitPercent
      }))
  }
  const services: EditorWorkspaceServices = {
    group: id => (disposed ? undefined : groups.get(id)?.services),
    setSplitLayout: (next, commit) => {
      if (!disposed) setSplitLayout(next, commit)
    },
    resetWidths: () => {
      if (!disposed) resetWidths()
    }
  }
  const registerGroup = (
    id: string,
    commands: Omit<
      EditorGroupServices,
      | 'bind'
      | 'getCodeState'
      | 'subscribeCode'
      | 'codeMenu'
      | 'runCodeMenu'
      | 'codeDetail'
      | 'getNativePane'
      | 'subscribeNativePane'
    >
  ): WorkbenchEditorGroupBinding => {
    let currentElements: EditorGroupElements | null = null
    let currentCodeState: EditorCodeState = { panels: null, error: null }
    const elements = createSignal<EditorGroupElements | null>(currentElements)
    const code = createSignal<EditorCodeState>(currentCodeState)
    const listeners = new Set<() => void>()
    const paneListeners = new Set<() => void>()
    let nativePane: NativePane | null = null
    let nativeRegistrations: NativeEditorRegistrations | undefined
    let nativeBinding: symbol | undefined
    let stopNativeRegistrations: (() => void) | undefined
    const rendererListeners = new Set<() => void>()
    const notifyRenderers = () => {
      for (const listener of [...rendererListeners]) listener()
    }
    let codeMenu = (): import('../../editor/contracts').EditorMenuItem[][] => []
    let runCodeMenu = (_id: string) => {}
    let codeDetail = (): string | undefined => undefined
    const live = (): boolean => !disposed && groups.get(id) === entry
    const guarded = Object.fromEntries(
      Object.entries(commands).map(([key, operation]) => [
        key,
        (...args: unknown[]) => {
          if (live()) return Reflect.apply(operation, commands, args)
        }
      ])
    ) as typeof commands
    const entry = {
      services: {
        ...guarded,
        bind: (next: EditorGroupElements) => {
          if (!live()) return () => {}
          currentElements = next
          elements[1](() => next)
          return () => {
            if (live() && currentElements === next) {
              currentElements = null
              elements[1](() => null)
            }
          }
        },
        getNativeRenderer: (id: string) => (live() ? nativeRegistrations?.renderer(id) : undefined),
        subscribeNativeRenderers: (listener: () => void) => {
          if (!live()) return () => {}
          rendererListeners.add(listener)
          return () => {
            rendererListeners.delete(listener)
          }
        },
        getNativePane: () => (live() ? nativePane : null),
        subscribeNativePane: (listener: () => void) => {
          if (!live()) return () => {}
          paneListeners.add(listener)
          return () => {
            paneListeners.delete(listener)
          }
        },
        getCodeState: () => currentCodeState,
        subscribeCode: (listener: () => void) => {
          if (!live()) return () => {}
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        codeMenu: () => (live() ? codeMenu() : []),
        runCodeMenu: (id: string) => {
          if (live()) runCodeMenu(id)
        },
        codeDetail: () => (live() ? codeDetail() : undefined)
      } as EditorGroupServices,
      snapshot: undefined as EditorGroupSnapshot | undefined
    }
    groups.set(id, entry)
    onCleanup(() => {
      if (groups.get(id) === entry) groups.delete(id)
      currentElements = null
      currentCodeState = { panels: null, error: null }
      nativePane = null
      stopNativeRegistrations?.()
      nativeRegistrations = undefined
      notifyRenderers()
      rendererListeners.clear()
      for (const listener of paneListeners) listener()
      paneListeners.clear()
      listeners.clear()
      publish()
    })
    return {
      elements,
      code,
      bindNativeRegistrations(registrations) {
        const token = Symbol('native-editor-binding')
        nativeBinding = token
        stopNativeRegistrations?.()
        nativeRegistrations = registrations
        stopNativeRegistrations = registrations.subscribe(notifyRenderers)
        notifyRenderers()
        return () => {
          if (nativeBinding !== token) return
          stopNativeRegistrations?.()
          stopNativeRegistrations = undefined
          nativeRegistrations = undefined
          nativeBinding = undefined
          notifyRenderers()
        }
      },
      publish: value => {
        if (groups.get(id) === entry) {
          entry.snapshot = value
          publish()
        }
      },
      publishPane: pane => {
        if (!live()) return
        nativePane = pane
        for (const listener of paneListeners) listener()
      },
      publishCode: state => {
        if (!live()) return
        currentCodeState = state
        code[1](() => state)
        for (const listener of listeners) listener()
      },
      registerCode: (menu, run, detail = () => undefined) => {
        if (!live()) return () => {}
        codeMenu = menu
        runCodeMenu = run
        codeDetail = detail
        return () => {
          if (live() && codeMenu === menu) {
            codeMenu = () => []
            runCodeMenu = () => {}
            codeDetail = () => undefined
            currentCodeState = { panels: null, error: null }
            code[1](() => currentCodeState)
            for (const listener of listeners) listener()
          }
        }
      }
    }
  }
  onCleanup(() => {
    disposed = true
    groups.clear()
    snapshot[1](() => null)
  })
  return {
    snapshot,
    services,
    registerGroup,
    publishLayout: (next: typeof layout) => {
      layout = next
      publish()
    },
    registerWorkspace: (
      commands: Pick<EditorWorkspaceServices, 'setSplitLayout' | 'resetWidths'>
    ) => {
      setSplitLayout = commands.setSplitLayout
      resetWidths = commands.resetWidths
    }
  }
}
export type WorkbenchEditorWorkspaceBridge = ReturnType<typeof useWorkbenchEditorWorkspace>
