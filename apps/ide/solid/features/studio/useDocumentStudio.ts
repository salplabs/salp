import { useOptionalToast } from '@salplabs/ui'
import { createEffect, onCleanup, onSettled, untrack } from 'solid-js'
import type { FeatureRuntime } from '../../../app/features/studio/runtime/featureRuntime'
import {
  expressionVariables as completeExpressionVariables,
  type ExpressionVariable
} from '../../../app/workbench/codeEditor/expressionVariableModel'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { EditorPanelLayoutModel } from '../../../app/workbench/panels/createEditorPanelLayout'
import { createEditorPanelLayout } from '../../../app/workbench/panels/createEditorPanelLayout'
import { usePreviewResourceBinding } from '../../../app/workbench/resources/usePreviewResourceBinding'
import type { DocumentStudioModel } from './documentStudio'
import { useFeatureTranslations } from './useFeatureTranslations'

/**
 * Connects a studio component to its pane. Its commands do nothing once the pane is closed or
 * replaced.
 */
export function useDocumentStudio<P extends object>(model: DocumentStudioModel<P>) {
  const toast = useOptionalToast()
  let disposed = false
  const current = () => !disposed && model.commands.isCurrent()
  let expressionVariables: () => readonly ExpressionVariable[] = () => []
  const completeVariables = completeExpressionVariables(() => untrack(expressionVariables))
  const props = new Proxy({} as P, {
    get(_target, key) {
      return Reflect.get(model.props(), key)
    }
  })
  const runtime: FeatureRuntime = {
    document: model.commands.document,
    viewState: model.commands.viewState,
    updateViewState: model.commands.updateViewState,
    preview: usePreviewResourceBinding,
    panels: (descriptors, options) =>
      createEditorPanelLayout(typeof descriptors === 'function' ? descriptors : () => descriptors, {
        ...options,
        memory: model.commands.panelMemory
      }),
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
    previewLocale: model.locale,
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
      const disconnect = model.commands.connect(guarded, panels)
      return () => {
        disposed = true
        disconnect()
      }
    })
  }
  onCleanup(() => {
    disposed = true
  })
  return {
    props,
    callbacks: () => (disposed ? undefined : model.callbacks()),
    runtime,
    connect,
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
