import { AssetChangeBus, type AssetKind } from '@salplabs/asset-source'
import { heldWhileHidden, ViewShown } from '@salplabs/ui'
import { cleanup, render } from '@solidjs/testing-library'
import { createRoot, createSignal, flush } from 'solid-js'
import { attribution } from 'solid-js/attribution'
import { OBSERVE } from 'solid-js'
import { whenSettled } from '~/runtime/settled'
import { PreviewAssetStore } from '~/shared/preview/assetStore'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import type { EditorPane } from '~/workbench/editor/editorPane'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import { TabHost } from '~/workbench/editor/tabHost'
import { useTabSession } from '~/workbench/editor/useTabSession'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { FeatureEditorPane } from '../../editor/FeatureEditorPane'
import { createKeptStudios } from './keptStudios'
import { createGroupPanes, type GroupStudio } from './groupPanes'

type Content = string | Uint8Array<ArrayBuffer>

/** A tab group over files in memory. Its studios are the real ones, without a GPU. */
export function openGroup(
  files: Record<string, Content>,
  services: object = {},
  keptStudios = createKeptStudios()
) {
  const disk = new Map(Object.entries(files))
  const assets = new AssetChangeBus()
  const [revision, setRevision] = createSignal(0)
  const notFound = (path: string) =>
    Object.assign(new Error(`${path} was not found.`), { code: 'not-found' })
  const read = (path: string) => {
    const content = disk.get(path)
    if (content === undefined) throw notFound(path)
    return content
  }
  /** Everything that a studio asked the project for. */
  const requests: string[] = []
  const readText = async (path: string) => {
    requests.push(path)
    const document = registry.documentAt(path)?.snapshot()
    const content = document && !document.loading ? document.source : read(path)
    return typeof content === 'string' ? content : new TextDecoder().decode(content)
  }
  const readBytes = async (path: string) => {
    requests.push(path)
    const content = read(path)
    return typeof content === 'string' ? new TextEncoder().encode(content) : content
  }
  const answer =
    <T,>(name: string, value: T) =>
    async () => {
      requests.push(name)
      return value
    }
  const project = {
    revision: heldWhileHidden(revision),
    indexReady: () => true,
    indexError: () => null,
    subscribeAssetChanges: assets.subscribe.bind(assets),
    readText,
    readBytes,
    readProjectText: readText,
    readProjectBytes: readBytes,
    parseJsonc: async (text: string) => JSON.parse(text) as unknown,
    listFiles: async () => [...disk.keys()],
    writeText: async (path: string, text: string) => void disk.set(path, text),
    requestLightningCacheData: answer('cache', []),
    requestLightningFind: answer('find', []),
    requestLightningFindMultiple: answer('find', []),
    requestModelAssets: answer('model assets', { seedIdentifiers: [], owners: [] }),
    requestTextureFiles: answer('textures', []),
    requestBlockTextures: answer('block textures', []),
    requestBiomeTints: answer('tints', { tints: [], usages: [] }),
    requestWorldBlocks: answer('blocks', {
      library: { blocks: {}, textures: {}, diagnostics: [] },
      files: { blocks: {}, terrain: {}, geometries: {} }
    })
  }
  const registry: EditorResourceRegistry = new EditorResourceRegistry()
  const assetStore = new PreviewAssetStore({
    ...project,
    sources: { subscribe: () => () => {}, subscribeAll: () => () => {}, get: () => undefined }
  } as never)
  const context = { ...project, assetStore }
  registry.bindServices({
    readText,
    readBytes,
    readExternalText: readText,
    readExternalBytes: readBytes,
    saveText: async (path: string, text: string) => void disk.set(path, text),
    saveBytes: async (path: string, bytes: Uint8Array) =>
      void disk.set(path, new Uint8Array(bytes)),
    publishOverlay: async () => {},
    parseJsonc: project.parseJsonc,
    listFiles: project.listFiles,
    getContext: () => context,
    ...services
  } as never)
  const tabHost = new TabHost({ registry: editorCatalog(), resources: registry })
  const workspace = useIdeWorkspace([], { tabHost })
  const [tab, setTab] = createSignal<IdeTab | null>(null)
  const [tabs, setTabs] = createSignal<readonly IdeTab[]>([])
  let open: readonly IdeTab[] = []
  const [pane, setPane] = createSignal<EditorPane | null>(null, { ownedWrite: true })
  const [studios, showStudios] = createSignal<readonly GroupStudio[]>([])
  const states: unknown[] = []
  const { shown: active, hiddenNow } = createRoot(dispose => {
    stops.push(dispose)
    return createGroupPanes({
      get tab() {
        return tab()
      },
      session: useTabSession(tab, tabHost, tab => open.find(({ id }) => id === tab.id) ?? null),
      focused: true,
      services: {
        readonly: false,
        fontSize: 13,
        tabSize: 2,
        onCursor() {},
        parseJsonc: project.parseJsonc
      },
      actions: { state: {}, emit: event => void states.push(event) },
      tabHost,
      tabIds: () => tabs().map(tab => tab.id),
      tabsNow: () => open,
      isCurrentTab: candidate => candidate === tab(),
      isOpenTab: candidate => open.includes(candidate),
      keptStudios,
      binding: {
        elements: () => null,
        showPane: value => void setPane(value),
        showCode() {},
        showStudios: value => void showStudios(value)
      }
    })
  })
  const target = document.body.appendChild(document.createElement('div'))
  const view = render(() => <FeatureEditorPane group={{ pane, studios }} target={target} />)
  stops.push(
    () => void workspace.disposeActivation(),
    view.unmount,
    () => target.remove()
  )
  const settle = async () => {
    for (let round = 0; round < 3; round++) {
      await new Promise(resolve => setTimeout(resolve, 80))
      flush()
      await whenSettled()
    }
  }
  return {
    disk,
    registry,
    tabHost,
    active,
    hiddenNow,
    requests,
    studios,
    settle,
    /** What the group shows. */
    view: () => target.querySelector<HTMLElement>(':scope > div:not([data-parked])'),
    add(next: IdeTab) {
      open = [...open, next]
      setTabs(open)
      flush()
      return next
    },
    show(next: IdeTab | null) {
      setTab(next)
      flush()
    },
    /** What the project reports when a file changed on disk. */
    change(path: string, content: Content, kind: AssetKind) {
      disk.set(path, content)
      assets.emit({ path, kind, revision: `${revision()}`, content } as never)
      setRevision(value => value + 1)
      flush()
    }
  }
}

const stops: (() => void)[] = []
export function closeGroups() {
  for (const stop of stops.splice(0).reverse()) stop()
  cleanup()
}

/** Records the computations that run again in views that are hidden. */
export function watchHiddenViews() {
  const runs: string[] = []
  const release = attribution.enable({ log: false, values: 'none', checks: false })
  const stop = OBSERVE!.records.subscribe('rerun', (event, node) => {
    const shown = (node as unknown as { _context: Record<symbol, (() => boolean) | undefined> })
      ._context[(ViewShown as unknown as { id: symbol }).id]
    if (shown && !shown())
      runs.push(
        `${event.nodeKind} ${event.nodeName} after ${event.causes.map(cause => cause.name)}`
      )
  })
  stops.push(release, stop)
  return runs
}
