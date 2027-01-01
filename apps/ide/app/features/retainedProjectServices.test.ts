import { savesBytes } from '../../test/savedFiles'
import { createSignal } from '@solidjs/signals'
import { flushPromises, mountOwner } from '../../test/owner'
import { workspaceActions, workspaceDefaults } from '../../test/editorWorkspace'

import { expect, it, vi } from 'vitest'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { useSalpEditorWorkspace } from '~/workbench/editor/useSalpEditorWorkspace'
import type {
  McStructurePreview,
  McStructureSession,
  OpenedProject
} from '@salplabs/ide-runtime/protocol'
import type { ProjectResourceServices } from '~/workbench/resources/editorResources'
import { createStructureTab } from '~/features/structure/structureContracts'
import type {
  StructureResource,
  StructurePreviewContext
} from '~/features/structure/structureResource'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import { PreviewAssetStore } from '~/shared/preview/assetStore'

it('keeps an edited structure and a running save when the host gets newer services, until the project ends', async () => {
  const documents = useIdeWorkspace()
  const authoredProject = { id: 'project', fs: {} } as OpenedProject
  let disk = new Uint8Array([1])
  const write = (_path: string, bytes: Uint8Array) => {
    disk = new Uint8Array(bytes)
  }
  const firstWrite = Promise.withResolvers<void>()
  const firstSave = vi.fn(async (path: string, bytes: Uint8Array) => {
    await firstWrite.promise
    write(path, bytes)
  })
  const nextSave = vi.fn(async (path: string, bytes: Uint8Array) => write(path, bytes))
  documents.startProject(authoredProject)
  const { controller } = documents
  const { sources } = controller
  const firstRead = vi.fn(async () => new Uint8Array([1]))
  const nextRead = vi.fn(async (path: string) =>
    path.endsWith('.mcstructure') ? disk : new Uint8Array([2])
  )
  const firstStore = new PreviewAssetStore({
    sources,
    readText: async () => 'first',
    readBytes: firstRead,
    parseJsonc: async source => JSON.parse(source)
  })
  const nextStore = new PreviewAssetStore({
    sources,
    readText: async () => 'next',
    readBytes: nextRead,
    parseJsonc: async source => JSON.parse(source)
  })
  const firstContext: StructurePreviewContext = { readBytes: firstRead, assetStore: firstStore }
  const nextContext: StructurePreviewContext = { readBytes: nextRead, assetStore: nextStore }
  const preview: McStructurePreview = {
    size: { x: 1, y: 1, z: 1 },
    palette: [],
    primaryBlockIndices: [0],
    secondaryBlockIndices: [-1]
  }
  const retainedRustSession: McStructureSession = {
    preview: async () => preview,
    applyEdits: async () => preview,
    undo: async () => preview,
    redo: async () => preview,
    resize: async () => preview,
    write: async () => new Uint8Array([9]),
    close: vi.fn(async () => undefined)
  }
  const [projectServices, setProjectServices] = createSignal<ProjectResourceServices>({
    authoredProject,
    readBytes: firstRead,
    assetStore: firstStore
  })
  const props = {
    documents,
    ...workspaceDefaults(),
    editorContexts: { structure: firstContext },
    saveBytes: savesBytes(firstSave),
    parseMcstructure: async () => preview,
    openMcstructureSession: async () => retainedRustSession,
    get projectResourceServices() {
      return projectServices()
    }
  }
  const wrapper = mountOwner(() => {
    useSalpEditorWorkspace(props, workspaceActions())
  })
  try {
    const tab = documents.openEditorTab(
      createStructureTab({ path: 'BP/structures/a.mcstructure', mode: 'edit', preview: false })
    ).tab
    const session = documents.tabHost.acquire(tab)
    const resource = session.resources[0] as StructureResource
    await resource.load(new Uint8Array([1]))
    await resource.applyEdits([
      {
        x: 0,
        y: 0,
        z: 0,
        paletteIndex: 0,
        block: { name: 'minecraft:stone', states: {}, version: 0 }
      }
    ])
    const history = resource.history
    const services = documents.resources.services
    expect(resource.dirty.value).toBe(true)
    const saving = resource.save()
    await vi.waitFor(() => expect(firstSave).toHaveBeenCalledOnce())

    props.editorContexts = { structure: nextContext }
    props.saveBytes = savesBytes(nextSave)
    setProjectServices({ authoredProject, readBytes: nextRead, assetStore: nextStore })
    await flushPromises()
    firstStore.dispose()
    expect(documents.controller).toBe(controller)
    expect(documents.resources.services).toBe(services)
    expect(documents.tabHost.acquire(tab)).toBe(session)
    expect(session.resources[0]).toBe(resource)
    expect(resource.history).toBe(history)
    firstWrite.resolve()
    expect(await saving).toBe(true)
    expect(resource.dirty.value).toBe(false)
    const context = editorSessionContext<StructurePreviewContext>(session)!
    expect(context).toBe(nextContext)
    expect(await context.readBytes('RP/a.png')).toEqual(new Uint8Array([2]))
    expect(await context.assetStore!.readAssetText('RP/a.json')).toBe('next')
    await resource.undo()
    expect(await resource.save()).toBe(true)
    expect(firstSave).toHaveBeenCalledOnce()
    expect(nextSave).toHaveBeenCalledExactlyOnceWith(
      'BP/structures/a.mcstructure',
      new Uint8Array([9])
    )
    expect(resource.history).toBe(history)

    // The host still has the services of this project when the next one starts.
    documents.endProject()
    await expect(services.readBytes!('RP/a.png')).rejects.toThrow('closed')
    await expect(
      services.saveBytes!({ path: 'BP/structures/a.mcstructure' }, new Uint8Array([8]))
    ).rejects.toThrow('closed')
    expect(editorSessionContext(session)).toBeNull()
    await documents.disposeActivation()
    documents.startProject({ id: 'project', fs: {} } as OpenedProject)
    expect(documents.resources.services).not.toBe(services)
    await expect(documents.resources.services.readBytes!('RP/a.png')).rejects.toThrow('closed')
  } finally {
    firstWrite.resolve()
    wrapper.unmount()
    nextStore.dispose()
    await documents.disposeActivation()
  }
})
