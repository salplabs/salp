import { createEffect, createMemo, createSignal, getOwner, onCleanup } from 'solid-js'
import { createNativePaneOwner } from '../nativePaneOwner'
import type { EditorPaneHandle } from '../../../../app/workbench/editor/editorRegistry'
import { editorPanelCacheForSession } from '../../../../app/workbench/panels/editorPanelLayoutCache'
import type { ModelResource } from '../../../../app/features/model/modelEditorResource'
import type { ModelPaneModel, ModelPaneSnapshot } from '../../../features/model/contracts'
import type { NativeFeaturePane } from '../../../editor/nativePane'
import type { NativePaneAdapterInput } from '../nativePaneInput'
/** Only canonical session/data invalidations cross this retained service boundary. */
export function useNativeModelPane(input: NativePaneAdapterInput) {
  const [pane, setPane] = createSignal<NativeFeaturePane | null>(null)
  const owner = getOwner()
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null)
  let release: (() => void) | undefined
  const admission = createMemo(() => [input.key(), input.session(), !!input.context()] as const, {
    equals: (before, next) =>
      before?.[0] === next[0] && before[1] === next[1] && before[2] === next[2]
  })
  createEffect(admission, ([key, session, ready]) => {
    release?.()
    setPane(null)
    setHandle(null)
    if (
      !ready ||
      !session ||
      (session.tab.kind !== 'model-edit' && session.tab.kind !== 'model-preview')
    )
      return
    const kind = session.tab.kind
    const lifetime = createNativePaneOwner(input, session, key, setHandle, owner)
    const current = lifetime.current
    const resource = () =>
      session.resources.find(value => value.kind === 'collection') as ModelResource | undefined
    let snapshot: ModelPaneSnapshot
    let previous: unknown[] | undefined
    let published = false
    const model: ModelPaneModel = {
      getSnapshot: () => snapshot,
      subscribe: lifetime.subscribe,
      commands: {
        codeOptions: () => {
          const context = input.context()
          return {
            lspClient: context?.lspClient,
            lspUri: context?.lspUri,
            colorMode: context?.colorMode,
            theme: context?.theme,
            fontSize: context?.fontSize,
            tabSize: context?.tabSize,
            indentSpaces: context?.indentSpaces
          }
        },
        isCurrent: current,
        resource,
        viewState: () => session.viewState,
        updateViewState: edit => {
          if (current()) session.updateViewState?.(edit)
        },
        panelCache: editorPanelCacheForSession(session),
        emit(event, ...args) {
          if (!current()) return
          const name = {
            'selection-change': 'onSelectionChange',
            error: 'onError',
            'open-with': 'onOpenWith',
            'open-path': 'onOpenPath',
            'state-change': 'onStateChange'
          }[event]
          const callback = input.props()[name]
          if (typeof callback === 'function') Reflect.apply(callback, undefined, args)
        },
        connect: lifetime.connect
      }
    }
    lifetime.run(() =>
      createEffect(
        () => {
          const incoming = input.props()
          const preview = incoming.previewResource as
            | ModelPaneSnapshot['props']['previewResource']
            | undefined
          if (!preview || !input.context() || typeof preview.begin !== 'function') {
            return null
          }
          const props: ModelPaneSnapshot['props'] = {
            path: String(incoming.path ?? session.tab.path),
            readonly: incoming.readonly === true,
            seedIdentifier: (incoming.seedIdentifier as string | null) ?? null,
            context: (incoming.context as ModelPaneSnapshot['props']['context']) ?? null,
            files: (incoming.files as ModelPaneSnapshot['props']['files']) ?? null,
            previewResource: preview,
            animationPath: (incoming.animationPath as string | null) ?? null,
            initialTool: incoming.initialTool === 'animate' ? 'animate' : null,
            animateLaunchId: Number(incoming.animateLaunchId ?? 0),
            focusPart: (incoming.focusPart as ModelPaneSnapshot['props']['focusPart']) ?? null,
            footerHints: (incoming.footerHints as ModelPaneSnapshot['props']['footerHints']) ?? null
          }
          const canonical = resource()
          const observed: unknown[] = [
            props.path,
            props.readonly,
            props.seedIdentifier,
            props.context,
            props.files,
            props.previewResource,
            props.animationPath,
            props.initialTool,
            props.animateLaunchId,
            props.focusPart,
            props.footerHints,
            canonical,
            preview.current.value,
            props.context?.revision?.(),
            input.context()?.lspClient,
            input.context()?.lspUri,
            input.context()?.theme,
            input.context()?.colorMode,
            input.context()?.fontSize,
            input.context()?.tabSize,
            input.context()?.indentSpaces
          ]
          if (canonical) {
            observed.push(
              canonical.value.value,
              canonical.revision.value,
              canonical.dirty.value,
              canonical.error.value,
              canonical.conflict.value,
              canonical.history.undoSize,
              canonical.history.redoSize
            )
            for (const source of Object.values(canonical.sourceDocuments.value))
              observed.push(
                source,
                source?.source.value,
                source?.sourceError.value,
                source?.sourceConflict.value
              )
          }
          return { observed, next: { kind, props } as ModelPaneSnapshot }
        },
        publication => {
          if (!publication) {
            previous = undefined
            published = false
            setPane(null)
            return
          }
          const { observed, next } = publication
          if (
            previous?.length === observed.length &&
            observed.every((value, index) => Object.is(value, previous![index]))
          )
            return
          previous = observed
          snapshot = next
          lifetime.publish()
          if (!published) {
            published = true
            setPane({
              type: 'feature',
              renderer: 'model',
              key,
              connectionId: Symbol('model-pane'),
              model
            })
          }
        }
      )
    )
    release = () => {
      lifetime.dispose()
    }
    return () => {
      release?.()
      release = undefined
    }
  })
  onCleanup(() => {
    release?.()
    setPane(null)
    setHandle(null)
  })
  return { pane, handle }
}
