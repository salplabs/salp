import {
  createMemo,
  createSignal,
  merge,
  onCleanup,
  onSettled,
  runWithOwner,
  untrack,
  useContext
} from 'solid-js'
import { ViewShown } from '@salpland/ui'
import { createEditorPanelLayout } from '../../../app/workbench/panels/createEditorPanelLayout'
import { useFooterHintBinding } from '../../../app/workbench/panels/useFooterHintBinding'
import { useBiomeTintPreviewState } from '../biome'
import { usePreviewResourceBinding } from '../../../app/workbench/resources/usePreviewResourceBinding'
import { useModelEditPanel } from '../../../app/features/model/runtime/useModelEditPanel'
import {
  useModelPreviewPanel,
  type ModelPreviewPanelInput
} from '../../../app/features/model/runtime/useModelPreviewPanel'
import type { ModelRuntime } from '../../../app/features/model/runtime/runtime'
import type { ModelPaneModel } from './contracts'

export type ModelController = ReturnType<typeof useModelEditPanel>
export type ModelPreviewController = ReturnType<typeof useModelPreviewPanel>
export function useModelRuntime(source: ModelPaneModel) {
  return untrack(() => createModelRuntime(source))
}
function createModelRuntime(source: ModelPaneModel) {
  const capture = () => ({
    snapshot: source.getSnapshot(),
    resource: source.commands.resource(),
    viewState: source.commands.viewState(),
    codeOptions: source.commands.codeOptions?.() ?? {}
  })
  const [publication, publish] = createSignal(capture())
  const stop = source.subscribe(() => runWithOwner(null, () => publish(capture())))
  onCleanup(stop)
  const readPath = createMemo(() => publication().snapshot.props.path)
  const readReadonly = createMemo(() => publication().snapshot.props.readonly === true)
  const readSeedIdentifier = createMemo(() => publication().snapshot.props.seedIdentifier)
  const readContext = createMemo(() => publication().snapshot.props.context)
  const readFiles = createMemo(() => publication().snapshot.props.files)
  const readPreviewResource = createMemo(() => publication().snapshot.props.previewResource)
  const readAnimationPath = createMemo(() => publication().snapshot.props.animationPath)
  const readInitialTool = createMemo(() => publication().snapshot.props.initialTool)
  const readFocusPart = createMemo(() => publication().snapshot.props.focusPart)
  const readAnimateLaunchId = createMemo(() => publication().snapshot.props.animateLaunchId)
  const readFooterHints = createMemo(() => publication().snapshot.props.footerHints)
  const props = {
    get readonly() {
      return readReadonly()
    },
    get path() {
      return readPath()
    },
    get seedIdentifier() {
      return readSeedIdentifier()
    },
    get context() {
      return readContext()
    },
    get files() {
      return readFiles()
    },
    get previewResource() {
      return readPreviewResource()
    },
    get animationPath() {
      return readAnimationPath()
    },
    get initialTool() {
      return readInitialTool()
    },
    get animateLaunchId() {
      return readAnimateLaunchId()
    },
    get focusPart() {
      return readFocusPart()
    },
    get footerHints() {
      return readFooterHints()
    }
  }
  let disposed = false
  const current = () => !disposed && source.commands.isCurrent()
  const ports: ModelRuntime = {
    isShown: useContext(ViewShown),
    resource: createMemo(() => publication().resource),
    viewState: createMemo(() => publication().viewState),
    // The pane saves its last state while its tab is already in the background.
    updateViewState: source.commands.updateViewState,
    panels: (descriptors, initial, options) => {
      const view = source.commands.viewState()?.modelView as { layout?: unknown } | undefined
      const restored = view?.layout ? initial : (source.commands.panelCache?.load() ?? initial)
      return createEditorPanelLayout(
        () => descriptors,
        restored,
        { ...options, cache: source.commands.panelCache },
        restored
      )
    },
    footerHints: useFooterHintBinding,
    biomeTint: useBiomeTintPreviewState,
    preview: usePreviewResourceBinding
  }
  const kind = source.getSnapshot().kind
  const api =
    kind === 'model-edit'
      ? untrack(() =>
          useModelEditPanel(
            props,
            (event, ...args) => {
              if (!current()) return
              Reflect.apply(source.commands.emit, source.commands, [event, ...args])
            },
            ports
          )
        )
      : null
  const previewProps = merge(props, {
    get geometryOverride() {
      return api?.previewGeometryOverride[0]()
    },
    get geometryFormat() {
      return api?.document[0]()?.formatVersion ?? null
    },
    get textureOverride() {
      return api?.texturePath[0]()
    },
    get attachableContext() {
      return api?.attachableContext[0]()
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
      return api?.snap[0]()
    },
    get viewportSettings() {
      return api?.viewport[0]()
    },
    get hiddenBones() {
      return api?.hiddenBoneNames()
    }
  }) as ModelPreviewPanelInput
  const preview = untrack(() =>
    useModelPreviewPanel(
      previewProps,
      (event, ...args) => {
        if (!current()) return
        if (event === 'selection-change')
          source.commands.emit(
            'selection-change',
            args[0] as import('../../../app/features/model/types').ModelPreviewSelection | null
          )
        const callbacks = api && {
          'viewport-select': api.onViewportSelect,
          'viewport-hover': api.onViewportHover,
          'camera-change': api.onCameraChange,
          'viewport-transform': api.onViewportTransform,
          'viewport-transform-live': api.onViewportTransformLive,
          'texture-loaded': api.onPreviewTextureLoaded,
          'model-ready': api.onPreviewModelReady
        }
        const callback = callbacks && Reflect.get(callbacks, event)
        if (
          props.readonly &&
          (event === 'viewport-transform' || event === 'viewport-transform-live')
        )
          return
        if (typeof callback === 'function') Reflect.apply(callback, api, args)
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
          current() && (!api || !props.readonly)
            ? untrack(() => Reflect.apply(command, value, args))
            : undefined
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
    if (api) api.previewRef[1](preview.exposed)
    const disconnect = source.commands.connect(handle, api?.modelPanelLayout)
    return () => {
      disposed = true
      disconnect()
    }
  })
  onCleanup(() => {
    disposed = true
  })
  return { api, preview, props, current, codeOptions: () => publication().codeOptions }
}
