import { savesBytes } from '../../test/savedFiles'
import { mountOwner } from '../../test/owner'
import { workspaceActions, workspaceDefaults } from '../../test/editorWorkspace'

import { expect, it, vi } from 'vitest'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { useSalpEditorWorkspace } from '~/workbench/editor/useSalpEditorWorkspace'
import type { McStructurePreview, McStructureSession } from '@salplabs/ide-runtime/protocol'
import type { ProjectResourceServices } from '~/workbench/resources/editorResources'
import { createStructureTab } from '~/features/structure/structureContracts'
import type {
  StructureResource,
  StructurePreviewContext
} from '~/features/structure/structureResource'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import { PreviewAssetStore } from '~/shared/preview/assetStore'

it('retains a dirty Structure resource and history across mode suspension while rebinding saves and preview readers', async () => {
  const documents = useIdeWorkspace()
  const controller = documents.controller
  const sources = controller.sources
  const fs = {}
  const authoredProject = { id: 'project', fs }
  let finishFirstSave!: () => void
  const firstSave = vi.fn(
    () =>
      new Promise<void>(resolve => {
        finishFirstSave = resolve
      })
  )
  const nextSave = vi.fn(async () => undefined)
  let firstCurrent = true
  const assertFirst = () => {
    if (!firstCurrent) throw new Error('Old project session is closed')
  }
  const firstRead = vi.fn(async () => {
    assertFirst()
    return new Uint8Array([1])
  })
  // Mode replacement retains the same authored file; only preview assets differ.
  const nextRead = vi.fn(
    async (path: string) => new Uint8Array([path.endsWith('.mcstructure') ? 1 : 2])
  )
  const firstStore = new PreviewAssetStore({
    sources,
    readText: async () => {
      assertFirst()
      return 'first'
    },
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
  const props = {
    documents,
    ...workspaceDefaults(),
    editorContexts: { structure: firstContext },
    saveBytes: savesBytes(firstSave),
    parseMcstructure: async () => preview,
    openMcstructureSession: async () => retainedRustSession,
    projectResourceServices: {
      authoredProject,
      readBytes: firstRead,
      assetStore: firstStore
    } as ProjectResourceServices | null
  }
  let editor!: ReturnType<typeof useSalpEditorWorkspace>
  const wrapper = mountOwner(() => {
    editor = useSalpEditorWorkspace(props, workspaceActions())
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
    const oldContext = editorSessionContext<StructurePreviewContext>(session)!
    expect(resource.dirty.value).toBe(true)
    const saving = resource.save()
    const staleSave = saving.then(
      () => null,
      error => error
    )
    await vi.waitFor(() => expect(firstSave).toHaveBeenCalledOnce())

    firstCurrent = false
    props.projectResourceServices = null
    editor.configureActivation()
    firstStore.dispose()
    expect(editorSessionContext(session)).toBeNull()
    await expect(
      services.saveBytes!({ path: 'BP/structures/a.mcstructure' }, new Uint8Array([8]))
    ).rejects.toThrow('closed')
    props.editorContexts = { structure: nextContext }
    props.saveBytes = savesBytes(nextSave)
    props.projectResourceServices = {
      authoredProject: { ...authoredProject },
      readBytes: nextRead,
      assetStore: nextStore
    }
    editor.configureActivation()

    expect(documents.controller).toBe(controller)
    expect(documents.controller.sources).toBe(sources)
    expect(documents.resources.services).toBe(services)
    expect(documents.tabHost.acquire(tab)).toBe(session)
    expect(session.resources[0]).toBe(resource)
    expect(resource.history).toBe(history)
    finishFirstSave()
    expect(await staleSave).toMatchObject({ message: 'Editor project activation is closed.' })
    expect(resource.dirty.value).toBe(true)
    // The resource surfaces the failed old save once; subsequent operations remain usable.
    await expect(resource.flush!()).rejects.toThrow('closed')
    const currentContext = editorSessionContext<StructurePreviewContext>(session)!
    expect(currentContext).toBe(nextContext)
    expect(await currentContext.readBytes('RP/a.png')).toEqual(new Uint8Array([2]))
    expect(await currentContext.assetStore!.readAssetText('RP/a.json')).toBe('next')
    await expect(oldContext.readBytes('RP/a.png')).rejects.toThrow('closed')
    expect(await resource.save()).toBe(true)
    expect(firstSave).toHaveBeenCalledOnce()
    expect(nextSave).toHaveBeenCalledExactlyOnceWith(
      'BP/structures/a.mcstructure',
      new Uint8Array([9])
    )
    expect(resource.dirty.value).toBe(false)
    expect(resource.history).toBe(history)
    expect(history.canUndo).toBe(true)

    // Even a caller that forgets to drain cannot rebind this resource to a foreign FS.
    props.projectResourceServices = {
      authoredProject: { id: 'project', fs: {} },
      readBytes: nextRead
    }
    editor.configureActivation()
    expect(documents.resources.services).not.toBe(services)
    await expect(services.readBytes!('RP/a.png')).rejects.toThrow('closed')
    expect(editorSessionContext(session)).toBeNull()
  } finally {
    finishFirstSave?.()
    wrapper.unmount()
    nextStore.dispose()
    await documents.disposeActivation()
  }
})
