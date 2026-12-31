import { Alert, EditorPanelHost, Empty, LoadingState } from '@salpland/ui'
import { valueOf } from '@salpland/json-source/tape'
import {
  Errored,
  For,
  Loading,
  Show,
  createEffect,
  createMemo,
  createSignal,
  untrack
} from 'solid-js'
import { useBiomeTintPreviewState } from '../biome'
import type { ModelRuntime } from '../../../app/features/model/runtime/runtime'
import type { ModelPreviewPanelInput } from '../../../app/features/model/runtime/useModelPreviewPanel'
import { useModelPreviewPanel } from '../../../app/features/model/runtime/useModelPreviewPanel'
import type {
  ServerCoordinatePreviewData,
  ServerCoordinatePreviewExtractor
} from '../../../app/features/serverPreview/types'
import type { PreviewResource } from '../../../app/workbench/resources/editorResources'
import { ModelViewport } from '../model/ModelViewport'
import type { CanonicalFeatureModel } from '../studio/canonicalFeature'
import { useCanonicalFeature } from '../studio/useCanonicalFeature'

type ServerCoordinateProps = Omit<ModelPreviewPanelInput, 'previewResource'> & {
  previewResource: PreviewResource<ServerCoordinatePreviewData>
  extractor: ServerCoordinatePreviewExtractor
  title: string
  description: string
  viewerResource: ModelPreviewPanelInput['previewResource']
}
const PANELS = [
  {
    id: 'preview',
    label: 'Preview',
    placement: 'center' as const,
    defaultSize: 500,
    minSize: 200,
    maxSize: 2000,
    flexible: true
  },
  {
    id: 'details',
    label: 'Coordinates',
    placement: 'right' as const,
    defaultSize: 280,
    minSize: 180,
    maxSize: 600,
    collapsible: true
  }
]
export function ServerCoordinateEditor(props: {
  model: CanonicalFeatureModel<ServerCoordinateProps>
}) {
  return (
    <Errored
      fallback={error => (
        <Alert tone="danger" title="Coordinate preview failed" description={String(error())} />
      )}
    >
      <Loading fallback={<LoadingState label="Loading coordinates" />}>
        <CoordinateContent model={props.model} />
      </Loading>
    </Errored>
  )
}
function CoordinateContent(props: { model: CanonicalFeatureModel<ServerCoordinateProps> }) {
  const model = createMemo(() => props.model)
  const feature = untrack(() => useCanonicalFeature(model())),
    input = feature.props
  const [reloadRevision, invalidate] = createSignal(0)
  const request = createMemo(
    () => {
      const doc = feature.runtime.document()
      return {
        path: input.path,
        context: input.context,
        extractor: input.extractor,
        document: doc,
        docRevision: doc?.revision.value,
        revision: input.context?.revision?.(),
        reload: reloadRevision()
      }
    },
    {
      equals: (a, b) =>
        a.path === b.path &&
        a.context === b.context &&
        a.extractor === b.extractor &&
        a.document === b.document &&
        a.docRevision === b.docRevision &&
        a.revision === b.revision &&
        a.reload === b.reload
    }
  )
  const data = createMemo<ServerCoordinatePreviewData>(
    async () => {
      const { path, context, extractor, document } = request()
      try {
        if (document && document.document.text.length && !document.snapshot().loading) {
          let value: unknown
          try {
            value = valueOf(document.document, document.document)
          } catch {
            value = {}
          }
          return extractor(value)
        }
        const text = await context?.readText(path)
        if (!text?.trim()) return extractor({})
        let value: unknown
        try {
          value = context ? await context.parseJsonc(text) : JSON.parse(text)
        } catch {
          value = {}
        }
        return extractor(value)
      } catch {
        return { overlays: [], legend: [] }
      }
    },
    { loadingValue: { overlays: [], legend: [] } }
  )
  const previewInput = new Proxy({} as ModelPreviewPanelInput, {
    get(_target, key) {
      if (key === 'coordinateOverlays') return data().overlays
      if (key === 'allowEmptyModel') return true
      if (key === 'previewResource') return input.viewerResource
      return Reflect.get(input, key)
    }
  })
  const ports: ModelRuntime = {
    resource: () => null,
    viewState: feature.runtime.viewState,
    updateViewState: feature.runtime.updateViewState,
    panels: feature.runtime.panels,
    footerHints: feature.runtime.footerHints,
    preview: feature.runtime.preview,
    biomeTint: useBiomeTintPreviewState
  }
  const preview = untrack(() =>
    useModelPreviewPanel(
      previewInput,
      (event, ...args) => {
        if (event === 'selection-change') feature.emit('selection-change', ...args)
      },
      ports
    )
  )
  const layout = untrack(() =>
    feature.runtime.panels(PANELS, feature.runtime.viewState()?.panels as never)
  )
  createEffect(data, value =>
    untrack(() => {
      // The data resource is separate from the WebGL viewer's generation owner.
      if (!feature.current()) return
      const resource = untrack(() => input.previewResource)
      const generation = resource.begin()
      resource.attach(value, generation)
    })
  )
  feature.connect(
    {
      capabilities: { model: preview.exposed },
      reload: async () => {
        invalidate(value => value + 1)
        await preview.exposed.reload()
      },
      focusEditor: preview.exposed.focusSelection,
      persistTransientState: preview.persistSession
    },
    layout
  )
  return (
    <EditorPanelHost
      layout={{ descriptors: layout.descriptors(), state: layout.state }}
      commands={layout}
      ariaLabel="Server coordinate preview"
      renderPanel={panel =>
        panel.id === 'preview' ? (
          <ModelViewport api={null} preview={preview} />
        ) : (
          <div class="space-y-3 overflow-auto p-3 text-xs outline-none">
            <p class="font-medium text-[var(--salp-text-highlighted)]">{input.title}</p>
            <p class="text-[var(--salp-text-muted)]">{input.description}</p>
            <For each={data().legend}>
              {entry => (
                <div class="flex items-center gap-2">
                  <span
                    class="size-2.5 rounded-full"
                    style={{ background: `#${entry.color.toString(16).padStart(6, '0')}` }}
                  />
                  {entry.label}
                </div>
              )}
            </For>
            <For each={data().overlays} keyed={entry => entry.id}>
              {entry => (
                <div class="rounded border border-[var(--salp-border)] px-2 py-1.5">
                  <p>{entry().label}</p>
                  <p class="truncate text-[var(--salp-text-muted)]">{entry().sourcePointer}</p>
                </div>
              )}
            </For>
            <Show when={!data().overlays.length}>
              <Empty title="No coordinate overlays" variant="inline" />
            </Show>
          </div>
        )
      }
    />
  )
}
