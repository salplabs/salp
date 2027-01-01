import { fireEvent, render } from '@solidjs/testing-library'
import { OBSERVE, flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import { whenSettled as settledTick } from '~/runtime/settled'
import { extractServerBlockOverlays } from '../../../app/features/serverPreview/serverBlockPreview'
import { extractServerEntityOverlays } from '../../../app/features/serverPreview/serverEntityPreview'
import type { ViewerHandle } from '../../../app/features/model/runtime/useModelPreviewPanel'
import type { ServerCoordinatePreviewData } from '../../../app/features/serverPreview/types'
import { resolveGroupedPreviewAssets } from '../../../app/features/model/previewAssets'
import { vanillaPacks } from '../../../app/shared/vanillaPacks'
import { createPreviewResource } from '../../../app/workbench/resources/editorResources'
import { documentStudioFixture } from '../../runtime/editor/remainders/documentStudioFixture'
import { ServerCoordinateEditor } from './ServerCoordinateEditor'

const views: Array<{ dispose(): void; setCoordinateOverlays: ReturnType<typeof vi.fn> }> = []
vi.mock('../../../app/features/model/loadModelViewer', () => ({
  loadModelViewer: async () => ({
    ModelEditorViewport: class {
      loadedModel = Promise.resolve()
      dispose = vi.fn()
      setCoordinateOverlays = vi.fn()
      constructor() {
        views.push(this)
      }

      positionCamera() {}
      setCameraView() {}
      setSize() {}
      requestRendering() {}
      setEditing() {}
      setTransformEndListener() {}
      listAnimationIds() {
        return []
      }

      async setModel() {}
      async setTexture() {}
    }
  })
}))
vi.mock('../../../app/features/model/previewAssets', () => ({
  resolvePreviewAssetsFromCache: async () => null,
  resolveGroupedPreviewAssets: vi.fn(async () => null)
}))
vi.mock('../../../app/utils/bedrockFileTypes', () => ({
  resolveBedrockFileType: async () => 'server_entity',
  bedrockFileType: () => 'server_entity'
}))
const cleanups: Array<() => void> = []
afterEach(() => {
  cleanups
    .splice(0)
    .reverse()
    .forEach(dispose => dispose())
  views.length = 0
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
it.each([
  [
    'server-entity-preview',
    extractServerEntityOverlays,
    'minecraft:entity',
    'minecraft:collision_box',
    { width: 2, height: 3 }
  ],
  [
    'server-block-preview',
    extractServerBlockOverlays,
    'minecraft:block',
    'minecraft:collision_box',
    { origin: [-8, 0, -8], size: [16, 8, 16] }
  ]
] as const)(
  'updates %s overlays from canonical source without source writes, viewer recreation, or preview feedback',
  async (kind, extractor, root, component, value) => {
    vi.stubGlobal('requestAnimationFrame', () => 1)
    vi.stubGlobal('cancelAnimationFrame', () => {})
    const capture = OBSERVE!.diagnostics.capture()
    cleanups.push(() => capture.stop())
    const source = JSON.stringify({ [root]: { components: { [component]: value } } })
    const data = createPreviewResource<ServerCoordinatePreviewData>('server:data', () => {})
    const viewer = createPreviewResource<ViewerHandle>('server:viewer', view => view.dispose())
    const context = {
      readText: async () => source,
      parseJsonc: async (text: string) => JSON.parse(text),
      readBytes: async () => new Uint8Array(),
      requestLightningCacheData: async () => [],
      requestLightningFind: async () => [],
      requestLightningFindMultiple: async () => []
    }
    const f = await documentStudioFixture(kind, source, () => ({
      path: 'BP/definition.json',
      context,
      previewResource: data,
      viewerResource: viewer,
      extractor,
      title: 'Coordinates',
      description: 'Source overlays'
    }))
    cleanups.push(() => {
      f.dispose()
      data.dispose()
      viewer.dispose()
    })
    const published = vi.fn()
    f.watchProps(published)
    const view = render(() => <ServerCoordinateEditor model={f.model()} />)
    cleanups.push(view.unmount)
    await vi.waitFor(() => {
      flush()
      expect(views.length, view.container.textContent ?? '').toBe(1)
      expect(data.current.value?.overlays.length).toBeGreaterThan(0)
    })
    expect(f.resource.history.undoSize).toBe(0)
    expect(f.resource.source.value).toBe(source)
    const canvas = view.container.querySelector('canvas')
    const handle = f.adapter.handle()
    expect(handle).toBeTruthy()
    f.setReadonly(true)
    await settledTick()
    expect(f.model().props()).toMatchObject({ readonly: true })
    expect(f.adapter.handle()).toBe(handle)
    expect(view.container.querySelector('canvas')).toBe(canvas)
    expect(views).toHaveLength(1)
    await f.resource.load(JSON.stringify({ [root]: { components: { [component]: false } } }), true)
    flush()
    await settledTick()
    await vi.waitFor(() => {
      flush()
      expect(
        data.current.value?.overlays.filter(entry => entry.category === 'collision')
      ).toHaveLength(0)
    })
    expect(views.length).toBe(1)
    expect(view.container.querySelector('canvas')).toBe(canvas)
    expect(published.mock.calls.length).toBeLessThan(15)
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|REACTIVE_WRITE|PRIMITIVE_IN/.test(event.code)
      )
    ).toEqual([])
    view.unmount()
    expect(views[0]!.dispose).toHaveBeenCalledTimes(1)
  }
)

it.each([
  ['geometry', 'geometry.skeleton.stray', 'Missing geometry: geometry.skeleton.stray', true],
  ['clientEntity', 'minecraft:bat', 'Missing client entity: minecraft:bat', true],
  ['clientEntity', 'demo:turtle', 'Missing client entity: demo:turtle', false]
])(
  'names what is missing and offers vanilla if it may have it: %s %s',
  async (kind, name, text, offered) => {
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
      geometries: [],
      missing: [{ kind, name }]
    } as never)
    vi.spyOn(vanillaPacks, 'state').mockReturnValue({
      status: { kind: 'missing' },
      install: { kind: 'idle' }
    })
    const request = vi.spyOn(vanillaPacks, 'request').mockResolvedValue('cancelled')
    const source = '{}'
    const data = createPreviewResource<ServerCoordinatePreviewData>('server:data', () => {})
    const viewer = createPreviewResource<ViewerHandle>('server:viewer', view => view.dispose())
    const f = await documentStudioFixture('server-entity-preview', source, () => ({
      path: 'BP/entities/jungle_skeleton.json',
      context: {
        readText: async () => source,
        parseJsonc: async (text: string) => JSON.parse(text)
      },
      previewResource: data,
      viewerResource: viewer,
      extractor: extractServerEntityOverlays,
      title: 'Coordinates',
      description: 'Source overlays'
    }))
    const view = render(() => <ServerCoordinateEditor model={f.model()} />)
    cleanups.push(() => {
      view.unmount()
      f.dispose()
      data.dispose()
      viewer.dispose()
    })
    expect(await view.findByText(text)).toBeTruthy()
    const install = view.queryByRole('button', { name: 'Install ZIP…' })
    expect(!!install).toBe(offered)
    if (install) fireEvent.click(install)
    expect(request).toHaveBeenCalledTimes(offered ? 1 : 0)
  }
)
