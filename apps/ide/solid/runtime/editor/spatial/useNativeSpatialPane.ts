import {
  createEffect,
  createMemo,
  createSignal,
  getContext,
  getOwner,
  untrack
} from '@solidjs/signals'
import { createNativePaneOwner } from '../nativePaneOwner'
import { editorPanelCacheForSession } from '../../../../app/workbench/panels/editorPanelLayoutCache'
import { useIdePrefs } from '../../../../app/composables/useIdePrefs'
import { VoxelClipboardKey } from '../../../../app/shared/voxelClipboardModel'
import type { EditorPaneHandle } from '../../../../app/workbench/editor/editorRegistry'
import type { NativeFeaturePane } from '../../../editor/nativePane'
import type { SpatialPaneModel, SpatialProps } from '../../../features/spatial/contracts'
import type { CreateSpatialSource } from '../../../../app/features/voxel-studio/adapters/spatialSource'
import type { NativePaneAdapterInput } from '../nativePaneInput'

/** Canonical resource admission; tools, sources and studio state belong to Solid. */
export function useNativeSpatialPane(
  input: NativePaneAdapterInput,
  createSource: CreateSpatialSource
) {
  const [pane, setPane] = createSignal<NativeFeaturePane | null>(null)
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null)
  const clipboard = getContext(VoxelClipboardKey)
  const { worldRenderDistance, worldFarDistance } = useIdePrefs()
  const parent = getOwner()
  const admission = createMemo(
    () => ({ key: input.key(), session: input.session(), ready: !!input.context() }),
    { equals: (a, b) => a.key === b.key && a.session === b.session && a.ready === b.ready }
  )
  createEffect(admission, ({ key, session, ready }) => {
    setPane(null)
    setHandle(null)
    if (!ready || !session || !['world', 'structure'].includes(session.tab.kind)) return
    const lifetime = createNativePaneOwner(input, session, key, setHandle, parent)
    const current = lifetime.current
    const snapshot = lifetime.run(() =>
      createMemo<SpatialProps>(
        () => {
          const incoming = input.props()
          return {
            kind: session.tab.kind as SpatialProps['kind'],
            path: String(incoming.path ?? session.tab.path),
            projectPath: incoming.projectPath as string | undefined,
            mode: incoming.mode as SpatialProps['mode'],
            readonly: !!incoming.readonly,
            context: (incoming.context as SpatialProps['context']) ?? null,
            viewState: (incoming.viewState as Record<string, unknown>) ?? {},
            resource: incoming.resource as SpatialProps['resource'],
            files: (incoming.files as SpatialProps['files']) ?? null,
            worldRenderDistance: worldRenderDistance(),
            worldFarDistance: worldFarDistance()
          }
        },
        {
          equals: (previous, next) =>
            Object.keys(next).every(key =>
              Object.is(previous[key as keyof SpatialProps], next[key as keyof SpatialProps])
            )
        }
      )
    )
    const call = (name: string, path: string) => {
      if (!current()) return
      const fn = untrack(input.props)[name]
      if (typeof fn === 'function') Reflect.apply(fn, undefined, [path])
    }
    const model: SpatialPaneModel = {
      createSource,
      getSnapshot: () => untrack(snapshot),
      subscribe: lifetime.subscribe,
      commands: {
        panelCache: editorPanelCacheForSession(session),
        clipboard,
        isCurrent: current,
        persist(patch) {
          if (lifetime.active) session.updateViewState?.(draft => Object.assign(draft, patch))
        },
        openPath: path => call('onOpenPath', path),
        openSource: path => call('onOpenSource', path),
        connect: lifetime.connect
      }
    }
    lifetime.run(() =>
      createEffect(
        snapshot,
        () => {
          lifetime.publish()
        },
        { defer: true }
      )
    )
    setPane({
      type: 'feature',
      renderer: 'spatial',
      key,
      connectionId: Symbol('spatial-pane'),
      model
    })
    return () => {
      try {
        void lifetime.persistTransientState()
      } finally {
        lifetime.dispose()
      }
    }
  })
  return { pane, handle }
}
