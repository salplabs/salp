import { createEffect, createMemo, createSignal, getOwner, onCleanup, untrack } from 'solid-js'
import { createNativePaneOwner } from '../nativePaneOwner'
import { editorPanelCacheForSession } from '../../../../app/workbench/panels/editorPanelLayoutCache'
import type { EditorPaneHandle } from '../../../../app/workbench/editor/editorRegistry'
import type { ImageEditPanelProps } from '../../../../app/features/texture/texturePane'
import type {
  TextureResource,
  TextureSetResource
} from '../../../../app/features/texture/textureEditorResource'
import type { TexturePaneModel } from '../../../features/texture/contracts'
import type { NativeFeaturePane } from '../../../editor/nativePane'
import type { NativePaneAdapterInput } from '../nativePaneInput'

/** Publish canonical resources and services; texture interaction state belongs to its native presentation. */
export function useNativeTexturePane(input: NativePaneAdapterInput) {
  const [pane, setPane] = createSignal<NativeFeaturePane | null>(null)
  const owner = getOwner()
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null)
  let close: (() => void) | undefined
  const admission = createMemo(() => [input.key(), input.session()] as const, {
    equals: (before, next) => before?.[0] === next[0] && before[1] === next[1]
  })
  createEffect(admission, ([key, session]) => {
    close?.()
    close = undefined
    setPane(null)
    setHandle(null)
    if (session?.tab.kind !== 'image') return
    const lifetime = createNativePaneOwner(input, session, key, setHandle, owner)
    const current = lifetime.current
    const resource = () =>
      session.resources.find(
        resource => resource.kind === 'binary' || resource.kind === 'collection'
      ) as TextureResource | TextureSetResource | undefined
    let snapshot: ReturnType<TexturePaneModel['getSnapshot']> = untrack(() => ({
      props: {
        ...input.props(),
        path: String(input.props().path ?? session.tab.path)
      } as ImageEditPanelProps
    }))
    let handlers = untrack(input.props)
    let previous: unknown[] | undefined
    lifetime.run(() =>
      createEffect(
        () => {
          const incoming = input.props()
          // Handlers and chrome metadata are recreated by the canonical action
          // projection. Commands read handlers live; they are not texture data.
          const props: ImageEditPanelProps = {
            path: String(incoming.path ?? session.tab.path),
            context: incoming.readonly
              ? null
              : ((incoming.context as ImageEditPanelProps['context']) ?? null),
            viewState: incoming.viewState as ImageEditPanelProps['viewState'],
            objectUrl: incoming.objectUrl as ImageEditPanelProps['objectUrl'],
            footerHints: incoming.footerHints as ImageEditPanelProps['footerHints'],
            lspConnection: incoming.lspConnection as ImageEditPanelProps['lspConnection'],
            lspClient: incoming.lspClient as ImageEditPanelProps['lspClient']
          }
          const value = resource()
          const observed: unknown[] = [
            props.path,
            props.context,
            props.viewState,
            props.objectUrl,
            props.footerHints,
            props.lspConnection,
            props.lspClient,
            value
          ]
          // Observe canonical revisions as values. A native handle publication may
          // recompute props without changing any resource or presentation input.
          if (value) {
            observed.push(
              value.value.value,
              value.revision.value,
              value.dirty.value,
              value.history.undoSize,
              value.history.redoSize,
              value.flipbookDocument.value,
              value.flipbookDocument.value?.source.value,
              value.flipbookDocument.value?.sourceError.value
            )
            if ('isTextureSet' in value) {
              observed.push(
                value.textureSetDocument.value,
                value.mapRevision.value,
                value.activeLayer.value,
                value.activeTexture.value,
                ...value.layerNames.value,
                value.sourceError.value,
                value.sourceDocument.value?.revision.value
              )
            }
          }
          observed.push(props.context?.revision?.(), props.context?.paletteStore?.palettes[0]())
          return { observed, props, incoming }
        },
        ({ observed, props, incoming }) => {
          handlers = incoming
          if (
            previous?.length === observed.length &&
            observed.every((value, index) => Object.is(value, previous![index]))
          )
            return
          previous = observed
          snapshot = { props }
          lifetime.publish()
        }
      )
    )
    const model: TexturePaneModel = {
      getSnapshot: () => snapshot,
      subscribe: lifetime.subscribe,
      commands: {
        panelCache: editorPanelCacheForSession(session),
        resource,
        viewState: () => session.viewState,
        updateViewState: edit => {
          if (lifetime.active) session.updateViewState?.(edit)
        },
        isCurrent: current,
        emit(event, ...args) {
          if (!current()) return
          const name = {
            'texture-updated': 'onTextureUpdated',
            'texture-setup': 'onTextureSetup',
            'open-path': 'onOpenPath',
            'state-change': 'onStateChange'
          }[event]
          const callback = handlers[name]
          if (typeof callback === 'function') Reflect.apply(callback, undefined, args)
        },
        connect: lifetime.connect
      }
    }
    setPane({
      type: 'feature',
      renderer: 'texture',
      key,
      connectionId: Symbol('texture-pane'),
      model
    })
    close = () => {
      try {
        void lifetime.persistTransientState()
      } finally {
        lifetime.dispose()
      }
    }
    return () => {
      close?.()
      close = undefined
    }
  })
  onCleanup(() => {
    close?.()
    setPane(null)
    setHandle(null)
  })
  return { pane, handle }
}
