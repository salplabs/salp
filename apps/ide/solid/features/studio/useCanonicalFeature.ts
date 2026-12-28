import { useOptionalToast } from '@salpland/ui'
import { type EditorPanelLayoutState } from '@salpland/ui/editor-panel-model'
import { createEffect, createSignal, onCleanup, onSettled, untrack } from 'solid-js'
import type { FeatureRuntime } from '../../../app/features/studio/runtime/featureRuntime'
import {
  expressionVariables as completeExpressionVariables,
  type ExpressionVariable
} from '../../../app/workbench/codeEditor/expressionVariableModel'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { EditorPanelLayoutModel } from '../../../app/workbench/panels/createEditorPanelLayout'
import { createEditorPanelLayout } from '../../../app/workbench/panels/createEditorPanelLayout'
import { usePreviewResourceBinding } from '../../../app/workbench/resources/usePreviewResourceBinding'
import type { CanonicalFeatureModel } from './canonicalFeature'
import { useFeatureTranslations } from './useFeatureTranslations'

/** Adapt the host's snapshot subscription once; all controller state is native. */
export function useCanonicalFeature<P extends object>(model: CanonicalFeatureModel<P>) {
  const [snapshot, setSnapshot] = createSignal(untrack(model.getSnapshot))
  const toast = useOptionalToast()
  let disposed = false
  const current = () => !disposed && model.commands.isCurrent()
  const emit = (name: string, ...args: unknown[]) => {
    if (current()) {
      model.commands.emit(name, ...args)
    }
  }
  let expressionVariables: () => readonly ExpressionVariable[] = () => []
  const completeVariables = completeExpressionVariables(() => untrack(expressionVariables))
  const callbacks = new Map<PropertyKey, (...args: unknown[]) => void>()
  const props = new Proxy({} as P, {
    get(_target, key) {
      if (typeof key === 'string' && key.startsWith('on')) {
        if (!callbacks.has(key)) callbacks.set(key, (...args) => emit(key, ...args))
        return callbacks.get(key)
      }
      return Reflect.get(snapshot().props, key)
    }
  })
  const runtime: FeatureRuntime = {
    document: model.commands.document,
    viewState: model.commands.viewState,
    updateViewState: model.commands.updateViewState,
    preview: usePreviewResourceBinding,
    panels: (descriptors, saved, options) => {
      const viewState = model.commands.viewState()
      const initial =
        saved ??
        (viewState?.panels as Partial<EditorPanelLayoutState> | null | undefined) ??
        model.commands.panelCache?.load()
      return createEditorPanelLayout(
        typeof descriptors === 'function' ? descriptors : () => descriptors,
        initial,
        {
          ...options,
          cache: model.commands.panelCache,
          onChange: state => {
            model.commands.updateViewState(draft => {
              draft.panels = state
            })
            options?.onChange?.(state)
          }
        },
        initial
      )
    },
    footerHints: (read, provider) => {
      createEffect(read, value => value?.register(provider))
      return { invalidate: () => untrack(() => read()?.invalidate()) }
    },
    expressionVariables: read => {
      expressionVariables = read
    },
    notify: message =>
      toast?.add({
        title: message.title,
        description: message.description,
        tone: message.color === 'error' ? 'danger' : 'default'
      }),
    previewLocale: () => snapshot().locale,
    translations: useFeatureTranslations
  }
  const guard = <T extends object>(value: T): T =>
    new Proxy(value, {
      get(target, key) {
        const entry = Reflect.get(target, key, target)
        return typeof entry === 'function' && key !== 'persistTransientState'
          ? (...args: unknown[]) =>
              current() ? untrack(() => Reflect.apply(entry, target, args)) : undefined
          : entry
      }
    })
  const connect = (handle: EditorPaneHandle, panels?: EditorPanelLayoutModel) => {
    const guarded = guard({
      ...handle,
      capabilities: handle.capabilities
        ? Object.fromEntries(
            Object.entries(handle.capabilities).map(([key, value]) => [
              key,
              value ? guard(value) : value
            ])
          )
        : undefined
    })
    const persistent = handle.persistTransientState
    if (persistent)
      guarded.persistTransientState = () => (disposed ? undefined : untrack(persistent))
    onSettled(() => {
      const stop = model.subscribe(() => setSnapshot(model.getSnapshot()))
      const disconnect = model.commands.connect(guarded, panels)
      return () => {
        disposed = true
        disconnect()
        stop()
      }
    })
  }
  onCleanup(() => {
    disposed = true
  })
  return {
    props,
    runtime,
    connect,
    emit,
    current,
    codeOptions: () => {
      const base = model.commands.codeOptions()
      return {
        ...base,
        features: [...(base.features ?? []), completeVariables]
      }
    }
  }
}
