import { createMemo, merge, onCleanup, onSettled, untrack, useContext } from 'solid-js'
import { isKeyForEditorGroup } from '~/utils/keyboard'
import { shallowEqual } from '~/utils/shallowEqual'
import { ViewShown } from '@salplabs/ui'
import { createEditorPanelLayout } from '../../../app/workbench/panels/createEditorPanelLayout'
import { useFooterHintBinding } from '../../../app/workbench/panels/useFooterHintBinding'
import { useBiomeTintPreviewState } from '../biome'
import { usePreviewResourceBinding } from '../../../app/workbench/resources/usePreviewResourceBinding'
import { useModelEditPanel } from '../../../app/features/model/runtime/useModelEditPanel'
import type { ModelPreviewPanelInput } from '../../../app/features/model/runtime/preview/types'
import { useModelPreviewPanel } from '../../../app/features/model/runtime/useModelPreviewPanel'
import type { ModelRuntime } from '../../../app/features/model/runtime/runtime'
import type { ModelPaneModel } from './contracts'

export type ModelController = ReturnType<typeof useModelEditPanel>
export type ModelPreviewController = ReturnType<typeof useModelPreviewPanel>
export function useModelRuntime(source: ModelPaneModel) {
  return untrack(() => createModelRuntime(source))
}
/** Creates one memo per property, so that changing the tool doesn't reload the model. */
function eachProp<T extends object>(read: () => T): T {
  const entries: PropertyDescriptorMap = {}
  for (const key of Object.keys(read()) as (keyof T & string)[])
    entries[key] = { get: createMemo(() => read()[key]), enumerable: true }
  // `guard` explains why this has no prototype.
  return Object.defineProperties(Object.create(null), entries) as T
}
function createModelRuntime(source: ModelPaneModel) {
  const codeOptions = createMemo(() => source.commands.codeOptions?.() ?? {}, {
    equals: shallowEqual
  })
  const props = eachProp(source.props)
  let disposed = false
  let root: HTMLElement | undefined
  const current = () => !disposed && source.commands.isCurrent()
  const ports: ModelRuntime = {
    isShown: useContext(ViewShown),
    ownsKey: event => isKeyForEditorGroup(event, root),
    resource: source.commands.resource,
    viewState: source.commands.viewState,
    // The pane saves its last state while its tab is already in the background.
    updateViewState: source.commands.updateViewState,
    panels: (descriptors, options) =>
      createEditorPanelLayout(() => descriptors, {
        ...options,
        memory: source.commands.panelMemory
      }),
    footerHints: useFooterHintBinding,
    biomeTint: useBiomeTintPreviewState,
    preview: usePreviewResourceBinding
  }
  const callbacks = () => (disposed ? undefined : source.callbacks())
  const api =
    source.kind === 'model-edit' ? untrack(() => useModelEditPanel(props, callbacks, ports)) : null
  const previewProps = merge(props, {
    get geometryOverride() {
      return api?.previewGeometryOverride()
    },
    get geometryFormat() {
      return api?.document()?.formatVersion ?? null
    },
    get textureOverride() {
      return api?.texturePath()
    },
    get attachableContext() {
      return api?.attachableContext()
    },
    get editTool() {
      return props.readonly ? undefined : api?.viewportEditTool()
    },
    get editSelection() {
      return api?.editSelection()
    },
    get editExtraSelections() {
      return api?.editExtraSelections()
    },
    get editSnap() {
      return api?.snap()
    },
    get viewportSettings() {
      return api?.viewport()
    },
    get hiddenBones() {
      return api?.hiddenBoneNames()
    }
  }) as ModelPreviewPanelInput
  const preview = untrack(() =>
    useModelPreviewPanel(
      previewProps,
      {
        onSelectionChange: selection => callbacks()?.onSelectionChange?.(selection),
        onViewportSelect(selection, options) {
          if (current()) api?.onViewportSelect(selection, options)
        },
        onViewportHover(hit) {
          if (current()) api?.onViewportHover(hit)
        },
        onCameraChange(state) {
          if (current()) api?.onCameraChange(state)
        },
        onViewportTransform(transform) {
          if (current() && !props.readonly) api?.onViewportTransform(transform)
        },
        onViewportTransformLive(transform) {
          if (current() && !props.readonly) api?.onViewportTransformLive(transform)
        },
        onTextureLoaded(asset) {
          if (current()) api?.onPreviewTextureLoaded(asset)
        },
        onModelReady() {
          if (current()) api?.onPreviewModelReady()
        }
      },
      ports
    )
  )
  const guard = <T extends object>(value: T): T => {
    const entries = Object.getOwnPropertyDescriptors(value)
    for (const descriptor of Object.values(entries))
      if (typeof descriptor.value === 'function') {
        const command = descriptor.value
        descriptor.value = (...args: unknown[]) =>
          untrack(() =>
            current() && (!api || !props.readonly) ? Reflect.apply(command, value, args) : undefined
          )
      }
    // Without a prototype, as Chrome may never free a getter that is added to a plain object.
    return Object.defineProperties(Object.create(null), entries) as T
  }
  const handle = api
    ? guard({
        ...api.exposed,
        copySelection: async () => Boolean(await api.exposed.copySelection()),
        cutSelection: async () => Boolean(await api.exposed.cutSelection()),
        pasteClipboard: async () => Boolean(await api.exposed.pasteClipboard()),
        capabilities: {
          ...api.exposed.capabilities,
          model: guard({
            ...api.exposed.capabilities.model,
            setTool: (value: string) => {
              if (
                value === 'select' ||
                value === 'move' ||
                value === 'rotate' ||
                value === 'scale' ||
                value === 'pivot' ||
                value === 'animate' ||
                value === 'texture'
              )
                api.exposed.capabilities.model.setTool(value)
            }
          })
        }
      })
    : guard({
        capabilities: { model: guard(preview.exposed) },
        reload: preview.exposed.reload,
        focusEditor: preview.exposed.focusSelection
      })
  Object.assign(handle, {
    persistTransientState: () => (disposed ? undefined : untrack(preview.persistSession))
  })
  onSettled(() => {
    if (api) api.setPreviewRef(preview.exposed)
    const disconnect = source.commands.connect(handle, api?.modelPanelLayout)
    return () => {
      disposed = true
      disconnect()
    }
  })
  onCleanup(() => {
    disposed = true
  })
  return {
    api,
    preview,
    props,
    current,
    codeOptions,
    resource: ports.resource,
    setRoot: (element: HTMLElement) => void (root = element)
  }
}
