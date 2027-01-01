import { savesBytes, savesText } from '../../../test/savedFiles'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { McStructurePreview, McStructureSession } from '@salplabs/ide-runtime/protocol'
import { openWorldSession } from '@salplabs/ide-runtime/browser/world'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import type { EditorServices } from '~/workbench/editor/editorDefinitions'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import { TabHost, isEditableTab } from '~/workbench/editor/tabHost'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { bindProjectEditorServices } from '~/workbench/editor/projectEditorServices'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { trackResourceWork } from '~/workbench/resources/resourcePendingWork'
import { projectRelativeDocumentPath } from '~/workbench/editor/documentIdentity'
import { flattenActionGroups } from '~/workbench/editor/editorActions'
import { createStructureTab, reuseStructureTab } from './structureContracts'
import { linkedFilesOf } from '~/workbench/editor/linkedFiles'
import { structureSessionDefinition, structureActionAdapter } from './structureSessionDefinition'
import type { StructureResource } from './structureResource'
import { createJigsawEditor } from './jigsaw/createJigsawEditor'
import { acquireJigsawPreviewResource } from './structureResource'
import { createWorldTab, reuseWorldTab } from '../world/worldContracts'
import { worldSessionDefinition, worldActionAdapter } from '../world/worldSessionDefinition'
import type { WorldPreviewResource } from '../world/worldResource'

vi.mock('@salplabs/ide-runtime/browser/world', async importOriginal => {
  const actual = await importOriginal<typeof import('@salplabs/ide-runtime/browser/world')>()
  return {
    ...actual,
    openWorldSession: vi.fn(async () => ({
      name: 'demo',
      metadata: null,
      close: vi.fn(async () => {}),
      cancelLoadsBefore: vi.fn(),
      listChunks: async () => [],
      readBlocks: async (min: [number, number, number], max: [number, number, number]) => ({
        palette: [{ name: 'minecraft:air', states: {} }],
        indices: new Array(
          (max[0] - min[0] + 1) * (max[1] - min[1] + 1) * (max[2] - min[2] + 1)
        ).fill(0)
      }),
      applyEdits: async () => ({ subChunksTouched: 1, voxelsChanged: 1 }),
      describeDimension: async () => ({
        columnCount: 0,
        minX: null,
        maxX: null,
        minZ: null,
        maxZ: null,
        anchorX: null,
        anchorZ: null
      })
    }))
  }
})

const lifetimes: ReturnType<typeof createLifetime>[] = []
const workspaces: ReturnType<typeof useIdeWorkspace>[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const lifetime of lifetimes.splice(0)) lifetime.dispose()
  for (const workspace of workspaces.splice(0)) await workspace.disposeActivation()
  vi.mocked(openWorldSession).mockClear()
})

function fixture(services: EditorServices = {}) {
  const host = new TabHost({
    registry: createEditorDefinitionRegistry([structureSessionDefinition, worldSessionDefinition]),
    resources: new EditorResourceRegistry(services)
  })
  const workspace = useIdeWorkspace([], { tabHost: host })
  workspaces.push(workspace)
  return { host, workspace }
}

const preview: McStructurePreview = {
  size: { x: 1, y: 1, z: 1 },
  palette: [],
  primaryBlockIndices: [0],
  secondaryBlockIndices: [-1]
}

function structureSession(): McStructureSession {
  return {
    preview: async () => preview,
    applyEdits: async () => preview,
    undo: async () => preview,
    redo: async () => preview,
    resize: async () => preview,
    write: async () => new Uint8Array([1]),
    close: vi.fn(async () => {})
  }
}

describe('Spatial feature ownership', () => {
  it('keeps preview and edit modes distinct while reusing each feature identity', async () => {
    const { host, workspace } = fixture()
    const input = {
      path: 'BP/structures/room.mcstructure',
      mode: 'preview' as const,
      preview: false
    }
    const first = workspace.openEditorTab(createStructureTab(input), tab =>
      reuseStructureTab(tab, input)
    ).tab
    const edit = workspace.openEditorTab(createStructureTab({ ...input, mode: 'edit' }), tab =>
      reuseStructureTab(tab, { ...input, mode: 'edit' })
    ).tab
    const reopened = workspace.openEditorTab(createStructureTab({ ...input, preview: true }), tab =>
      reuseStructureTab(tab, input)
    ).tab
    expect(reopened.id).toBe(first.id)
    expect(reopened.preview).toBe(false)
    expect(edit.id).not.toBe(first.id)
    expect(host.identity(first)).not.toBe(host.identity(edit))
    expect(isEditableTab(first)).toBe(false)
    expect(isEditableTab(edit)).toBe(true)
    await whenSettled()
    expect(workspace.tabs()).toHaveLength(2)
  })

  it('keeps same-path worlds from different project owners separate', () => {
    const { host, workspace } = fixture()
    const input = { path: 'worlds/demo', projectPath: '/project-a' }
    const first = workspace.openEditorTab(createWorldTab(input), tab =>
      reuseWorldTab(tab, input)
    ).tab
    const other = { ...input, projectPath: '/project-b' }
    const second = workspace.openEditorTab(createWorldTab(other), tab =>
      reuseWorldTab(tab, other)
    ).tab
    expect(first.id).not.toBe(second.id)
    expect(host.identity(first)).not.toBe(host.identity(second))
    expect(isEditableTab(first)).toBe(true)
    expect(first.preview).toBe(false)
  })

  it('reuses one world for created and native-listed project-relative paths', async () => {
    const { workspace } = fixture()
    const projectPath = '/private/tmp/salp-smoke'
    const input = { path: 'worlds/void-world', projectPath }
    const first = workspace.openEditorTab(createWorldTab(input), tab =>
      reuseWorldTab(tab, input)
    ).tab
    const listed = {
      ...input,
      path: projectRelativeDocumentPath(`${projectPath}/worlds/void-world`, projectPath)
    }
    const second = workspace.openEditorTab(createWorldTab(listed), tab =>
      reuseWorldTab(tab, listed)
    ).tab
    expect(second.id).toBe(first.id)
    await whenSettled()
    expect(workspace.tabs()).toHaveLength(1)
  })

  it('tracks the visual tab independently of the last active text document', async () => {
    const { workspace } = fixture()
    const text = workspace.open({ path: 'BP/a.json', content: '{}', preview: false })
    const visual = workspace.openEditorTab(
      createStructureTab({ path: 'BP/test.mcstructure', mode: 'edit' })
    )
    await whenSettled()
    expect(workspace.activeTab()?.path).toBe('BP/test.mcstructure')
    workspace.openInBackground({ path: 'BP/hidden.json', content: '{}' })
    await whenSettled()
    expect(workspace.activeTab()?.id).toBe(visual.tab.id)
    workspace.setActiveTab(workspace.focusedGroupId(), text.tab.id)
    await whenSettled()
    expect(workspace.activeTab()?.path).toBe('BP/a.json')
    workspace.closeTab(text.tab.id)
    await whenSettled()
    expect(workspace.activeTab()?.path).toBe('BP/test.mcstructure')
    workspace.closeTab(visual.tab.id)
    await whenSettled()
    expect(workspace.activeTab()).toBeNull()
  })

  it('remaps feature chrome and path cleanup without a spatial shell branch', () => {
    const { workspace } = fixture()
    const structure = workspace.openEditorTab(
      createStructureTab({ path: 'BP/structures/a.mcstructure', mode: 'edit' })
    ).tab
    const world = workspace.openEditorTab(
      createWorldTab({ path: 'worlds/demo', projectPath: '/project' })
    ).tab
    workspace.groupStore.remapPath('BP/structures', 'BP/moved')
    workspace.groupStore.remapPath('worlds/demo', 'worlds/renamed')
    expect(structure.title).toBe('Edit · a.mcstructure')
    expect(world.title).toBe('World · renamed')
    expect(workspace.groupStore.referencesPath('BP/moved/a.mcstructure')).toBe(true)
    expect(workspace.groupStore.referencesPath('BP/structures/a.mcstructure')).toBe(false)
    expect(world.path).toBe('worlds/renamed')
    expect(workspace.groupStore.closeTab(world.id)?.id).toBe(world.id)
  })

  it('retains one world database and its root admission while moving and closing shared panes', async () => {
    const root = {} as FileSystemDirectoryHandle
    const webProjectRoot = vi.fn(() => root)
    const { host, workspace } = fixture({ webProjectRoot })
    const input = { path: 'worlds/demo', projectPath: '/project' }
    const first = workspace.openEditorTab(createWorldTab(input)).tab
    const firstSession = host.acquire(first)
    const resource = firstSession.resources[0] as WorldPreviewResource
    await resource.listChunks()
    workspace.createGroupBeside(workspace.focusedGroupId(), 'after')
    const second = workspace.openEditorTab(createWorldTab(input)).tab
    const secondSession = host.acquire(second)
    expect(secondSession.resources[0]).toBe(resource)
    expect(openWorldSession).toHaveBeenCalledOnce()
    expect(webProjectRoot).toHaveBeenCalledOnce()
    expect(openWorldSession).toHaveBeenCalledWith('/project', 'worlds/demo', {
      webRoot: root,
      webWorldRoots: ['worlds']
    })
    const opened = (await vi.mocked(openWorldSession).mock.results[0]!.value) as {
      close: ReturnType<typeof vi.fn>
    }
    const close = opened.close
    await host.close(first.id)
    expect(close).not.toHaveBeenCalled()
    await resource.listChunks()
    await host.close(second.id)
    expect(close).toHaveBeenCalledOnce()
  })

  it('shares Structure edits and Save across preview and edit views until the last close', async () => {
    const retained = structureSession()
    const saveBytes = vi.fn(async () => {})
    const { host, workspace } = fixture({
      readBytes: async () => new Uint8Array([0]),
      parseMcstructure: async () => preview,
      openMcstructureSession: async () => retained,
      saveBytes: savesBytes(saveBytes)
    })
    const path = 'BP/structures/room.mcstructure'
    const view = workspace.openEditorTab(
      createStructureTab({ path, mode: 'preview', preview: false })
    ).tab
    const edit = workspace.openEditorTab(createStructureTab({ path, mode: 'edit' }), tab =>
      reuseStructureTab(tab, { path, mode: 'edit' })
    ).tab
    const viewSession = host.acquire(view)
    const editSession = host.acquire(edit)
    const resource = editSession.resources[0] as StructureResource
    await vi.waitFor(() => expect(resource.value.value).not.toBeNull())
    await resource.flush()
    expect(viewSession.resources[0]).toBe(resource)
    await resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 0 }])
    expect(host.isDirtyNow(edit.id)).toBe(true)
    expect(host.isDirtyNow(view.id)).toBe(false)
    expect(editSession.history).toBeDefined()
    expect(viewSession.history).toBeUndefined()
    await editSession.history?.undo()
    expect(resource.dirty.value).toBe(false)
    await editSession.history?.redo()
    expect(resource.dirty.value).toBe(true)
    expect(await host.save(edit.id)).toBe(true)
    expect(saveBytes).toHaveBeenCalledWith(path, new Uint8Array([1]))
    expect(host.isDirtyNow(edit.id)).toBe(false)
    await host.close(view.id)
    expect(retained.close).not.toHaveBeenCalled()
    await host.close(edit.id)
    expect(retained.close).toHaveBeenCalledOnce()
  })

  it('preserves Structure source, undo history, subscriptions and new-path Save after rename', async () => {
    const oldPath = 'BP/structures/room.mcstructure'
    const newPath = 'BP/renamed/room.mcstructure'
    const writes: string[] = []
    const subscriptions = new Map<string, (bytes: Uint8Array) => void>()
    const unsubscribe = vi.fn()
    const { host, workspace } = fixture({
      readBytes: async () => new Uint8Array([0]),
      parseMcstructure: async () => preview,
      openMcstructureSession: async () => structureSession(),
      saveBytes: savesBytes(async path => {
        writes.push(path)
      }),
      subscribeBytes: (path, listener) => {
        subscriptions.set(path, listener)
        return () => {
          subscriptions.delete(path)
          unsubscribe(path)
        }
      }
    })
    const tab = workspace.openEditorTab(createStructureTab({ path: oldPath, mode: 'edit' })).tab
    const session = host.acquire(tab)
    const resource = session.resources[0] as StructureResource
    await vi.waitFor(() => expect(resource.value.value).not.toBeNull())
    await resource.flush()
    await resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 0 }])
    const history = resource.history
    const position = history.position
    workspace.remapPath('BP/structures', 'BP/renamed')
    expect(host.acquire(tab)).toBe(session)
    expect(resource.history).toBe(history)
    expect(history.position).toBe(position)
    expect(resource.dirty.value).toBe(true)
    expect(resource.sourcePaths).toEqual([newPath])
    expect(host.resources.forPath(oldPath)).toEqual([])
    expect(host.resources.forPath(newPath)).toContain(resource)
    expect(unsubscribe).toHaveBeenCalledWith(oldPath)
    expect(subscriptions.has(oldPath)).toBe(false)
    expect(subscriptions.has(newPath)).toBe(true)
    await resource.undo()
    expect(resource.dirty.value).toBe(false)
    await resource.redo()
    expect(resource.dirty.value).toBe(true)
    workspace.createGroupBeside(workspace.focusedGroupId(), 'after')
    const sibling = workspace.openEditorTab(createStructureTab({ path: newPath, mode: 'edit' })).tab
    expect(host.acquire(sibling).resources[0]).toBe(resource)
    expect(await host.save(tab.id)).toBe(true)
    expect(writes).toEqual([newPath])
    const recreated = workspace.openEditorTab(
      createStructureTab({ path: oldPath, mode: 'edit' })
    ).tab
    expect(host.acquire(recreated).resources[0]).not.toBe(resource)
    // The moved owner's external-change listener still protects its unsaved edits.
    await resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 0 }])
    subscriptions.get(newPath)!(new Uint8Array([2]))
    await resource.flush()
    expect(resource.conflict.value).toBe(true)
    expect(resource.dirty.value).toBe(true)
    expect(resource.history).toBe(history)
  })

  it('keeps retained Structure saves and file rename effects from crossing in either direction', async () => {
    const oldPath = 'BP/structures/room.mcstructure'
    const newPath = 'BP/structures/moved.mcstructure'
    let finishSave!: () => void
    const savingGate = new Promise<void>(resolve => {
      finishSave = resolve
    })
    const saveBytes = vi.fn(async () => {
      await savingGate
    })
    const publishBinaryOverlay = vi.fn(async () => {})
    const { host, workspace } = fixture({
      readBytes: async () => new Uint8Array([0]),
      parseMcstructure: async () => preview,
      openMcstructureSession: async () => structureSession(),
      saveBytes: savesBytes(saveBytes),
      publishBinaryOverlay
    })
    const tab = workspace.openEditorTab(createStructureTab({ path: oldPath, mode: 'edit' })).tab
    const session = host.acquire(tab)
    const resource = session.resources[0] as StructureResource
    await vi.waitFor(() => expect(resource.value.value).not.toBeNull())
    await resource.flush()
    await resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 0 }])
    const saving = host.save(tab.id)
    await vi.waitFor(() => expect(saveBytes).toHaveBeenCalledOnce())
    const renameOnDisk = vi.fn(async () => {})
    await expect(
      workspace.controller.renamePath(oldPath, newPath, {
        renameOnDisk,
        publishMutation: async () => {},
        remap: workspace.remapPath
      })
    ).rejects.toThrow('finish its operation')
    expect(renameOnDisk).not.toHaveBeenCalled()
    finishSave()
    await saving
    vi.useFakeTimers()
    await resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 0 }])
    const history = resource.history
    const position = history.position
    let finishRename!: () => void
    const renameGate = new Promise<void>(resolve => {
      finishRename = resolve
    })
    const renaming = workspace.controller.renamePath(oldPath, newPath, {
      renameOnDisk: async () => {
        await renameGate
      },
      publishMutation: async () => {},
      remap: workspace.remapPath
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(publishBinaryOverlay).not.toHaveBeenCalled()
    await expect(host.save(tab.id)).rejects.toThrow('rename to finish')
    await expect(resource.revert()).rejects.toThrow('rename to finish')
    expect(saveBytes).toHaveBeenCalledOnce()
    expect(resource.dirty.value).toBe(true)
    expect(history.position).toBe(position)
    finishRename()
    await renaming
    expect(host.acquire(tab)).toBe(session)
    await vi.advanceTimersByTimeAsync(300)
    await resource.flush()
    expect(publishBinaryOverlay).toHaveBeenCalledExactlyOnceWith(newPath, new Uint8Array([1]), true)
    vi.useRealTimers()
    expect(await host.save(tab.id)).toBe(true)
    expect(saveBytes).toHaveBeenLastCalledWith(newPath, new Uint8Array([1]))
  })

  it('keeps close overlay withdrawal on its retained Structure owner across rename', async () => {
    const oldPath = 'BP/structures/room.mcstructure'
    const newPath = 'BP/structures/moved.mcstructure'
    const published: Array<{ path: string; dirty: boolean }> = []
    const withdrawal = { gate: undefined as Promise<void> | undefined }
    const subscriptions = new Set<string>()
    const { host, workspace } = fixture({
      readBytes: async () => new Uint8Array([0]),
      parseMcstructure: async () => preview,
      openMcstructureSession: async () => structureSession(),
      subscribeBytes: path => {
        subscriptions.add(path)
        return () => {
          subscriptions.delete(path)
        }
      },
      publishBinaryOverlay: async (path, _bytes, dirty) => {
        published.push({ path, dirty })
        if (!dirty) await withdrawal.gate
      }
    })
    const tab = workspace.openEditorTab(createStructureTab({ path: oldPath, mode: 'edit' })).tab
    const resource = host.acquire(tab).resources[0] as StructureResource
    await vi.waitFor(() => expect(resource.value.value).not.toBeNull())
    await resource.flush()
    vi.useFakeTimers()
    await resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 0 }])
    await vi.advanceTimersByTimeAsync(300)
    await resource.flush()
    expect(published).toEqual([{ path: oldPath, dirty: true }])
    let finishRename!: () => void
    const renameGate = new Promise<void>(resolve => {
      finishRename = resolve
    })
    const renaming = workspace.controller.renamePath(oldPath, newPath, {
      renameOnDisk: async () => {
        await renameGate
      },
      publishMutation: async () => {},
      remap: workspace.remapPath
    })
    let closed = false
    workspace.closeTab(tab.id)
    const closing = host.close(tab.id).then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(closed).toBe(false)
    expect(published).toHaveLength(1)
    expect(host.resources.list()).toContain(resource)
    finishRename()
    await renaming
    await closing
    expect(published).toEqual([
      { path: oldPath, dirty: true },
      { path: newPath, dirty: false }
    ])
    expect(host.resources.list()).not.toContain(resource)
    expect(subscriptions.size).toBe(0)

    // The opposite ordering must also keep the old path stable until its
    // already-admitted withdrawal finishes through the real TabHost close path.
    const reopened = workspace.openEditorTab(
      createStructureTab({ path: newPath, mode: 'edit' })
    ).tab
    const reopenedResource = host.acquire(reopened).resources[0] as StructureResource
    await vi.advanceTimersByTimeAsync(0)
    await reopenedResource.flush()
    await reopenedResource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 0 }])
    await vi.advanceTimersByTimeAsync(300)
    await reopenedResource.flush()
    let finishWithdrawal!: () => void
    withdrawal.gate = new Promise<void>(resolve => {
      finishWithdrawal = resolve
    })
    workspace.closeTab(reopened.id)
    const secondClosing = host.close(reopened.id)
    await vi.advanceTimersByTimeAsync(0)
    expect(published.at(-1)).toEqual({ path: newPath, dirty: false })
    const renameOnDisk = vi.fn(async () => {})
    await expect(
      workspace.controller.renamePath(newPath, oldPath, {
        renameOnDisk,
        publishMutation: async () => {},
        remap: workspace.remapPath
      })
    ).rejects.toThrow('finish closing')
    expect(renameOnDisk).not.toHaveBeenCalled()
    finishWithdrawal()
    await secondClosing
    expect(subscriptions.size).toBe(0)
    vi.useRealTimers()
  })

  it('remaps and reuses a Jigsaw source without losing preview options', async () => {
    const assembleJigsawPreview = vi.fn(async () => ({
      preview,
      diagnostics: [],
      pieceCount: 0,
      seed: 0,
      structure: new Uint8Array(),
      pieces: [],
      connectors: [],
      relatedPaths: []
    }))
    const { host, workspace } = fixture({
      assembleJigsawPreview,
      readText: async () => '{}',
      listFiles: () => []
    })
    const tab = workspace.openEditorTab(
      createStructureTab({ path: 'BP/worldgen/structures/room.json', preview: false })
    ).tab
    const session = host.acquire(tab)
    const resource = session.resources[0] as StructureResource
    await vi.waitFor(() => expect(resource.value.value).not.toBeNull())
    await resource.configureJigsaw!({ seed: 12, maxDepth: 3 })
    workspace.remapPath('BP', 'Behavior')
    expect(host.acquire(tab)).toBe(session)
    expect(resource.sourcePaths).toEqual(['Behavior/worldgen/structures/room.json'])
    expect(resource.jigsawOptions!()).toEqual({ seed: 12, maxDepth: 3 })
    const second = acquireJigsawPreviewResource(tab.path, host.resources)
    expect(second.resource).toBe(resource)
    second.release()
    await resource.revert()
    let finish!: () => void
    const pending = trackResourceWork(
      resource,
      new Promise<void>(resolve => {
        finish = resolve
      })
    )
    const renameOnDisk = vi.fn(async () => {})
    await expect(
      workspace.controller.renamePath('Behavior', 'Moved', {
        renameOnDisk,
        publishMutation: async () => {},
        remap: () => {}
      })
    ).rejects.toThrow('finish its edit')
    expect(renameOnDisk).not.toHaveBeenCalled()
    finish()
    await pending
    expect(assembleJigsawPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourcePath: 'Behavior/worldgen/structures/room.json',
        seed: 12,
        maxDepth: 3
      })
    )
  })

  it('retires stale Jigsaw path aliases when the current preview reloads', async () => {
    const oldPath = 'BP/worldgen/template_pools/room.json'
    const movedPath = 'BP/worldgen/template_pools/moved.json'
    const disk = new Map([
      ['config.json', '{}'],
      [oldPath, '{"original":true}']
    ])
    const { host, workspace } = fixture({
      readText: async path => disk.get(path)!,
      listFiles: () => [...disk.keys()],
      saveText: savesText(async (path, source) => {
        disk.set(path, source)
      }),
      assembleJigsawPreview: async () => ({
        preview,
        diagnostics: [],
        pieceCount: 0,
        seed: 0,
        structure: new Uint8Array(),
        pieces: [],
        connectors: [],
        relatedPaths: []
      })
    })
    const tab = workspace.openEditorTab(
      createStructureTab({ path: 'BP/worldgen/structures/main.json', preview: false })
    ).tab
    const resource = host.acquire(tab).resources[0] as StructureResource
    await vi.waitFor(() => expect(resource.value.value).not.toBeNull())
    disk.set(movedPath, disk.get(oldPath)!)
    disk.delete(oldPath)
    workspace.remapPath(oldPath, movedPath)
    expect(await resource.jigsawFiles!.readText(oldPath)).toBe('{"original":true}')
    await resource.revert()
    disk.set(oldPath, '{"recreated":true}')
    expect(await resource.jigsawFiles!.readText(oldPath)).toBe('{"recreated":true}')
  })

  it('reserves Jigsaw file ownership through deferred disk rename and admits edits after remap', async () => {
    let packRoot = 'BP'
    const source = '{"minecraft:jigsaw":{"max_depth":3}}'
    const documents = new Map([['BP/worldgen/structures/room.json', source]])
    const writes: string[] = []
    const assembleJigsawPreview = async () => ({
      preview,
      diagnostics: [],
      pieceCount: 0,
      seed: 0,
      structure: new Uint8Array(),
      pieces: [],
      connectors: [],
      relatedPaths: [],
      structurePath: `${packRoot}/worldgen/structures/room.json`,
      graph: {
        behaviorPackRoot: packRoot,
        structures: [
          {
            identifier: 'demo:room',
            path: `${packRoot}/worldgen/structures/room.json`,
            startPool: 'demo:start',
            maxDepth: 3,
            pools: [],
            poolAliases: {}
          }
        ],
        structureSets: [],
        pools: [],
        processors: [],
        templates: []
      }
    })
    const { host, workspace } = fixture({
      assembleJigsawPreview,
      readText: async path => (path === 'config.json' ? '{}' : documents.get(path)!),
      listFiles: () => [...documents.keys()],
      saveText: savesText(async (path, value) => {
        writes.push(path)
        documents.set(path, value)
      })
    })
    const tab = workspace.openEditorTab(
      createStructureTab({ path: 'BP/worldgen/structures/room.json', preview: false })
    ).tab
    const session = host.acquire(tab)
    const resource = session.resources[0] as StructureResource
    const files = linkedFilesOf(session)!
    await vi.waitFor(() => expect(resource.value.value).not.toBeNull())
    const notify = vi.fn()
    const lifetime = createLifetime()
    lifetimes.push(lifetime)
    const editor = lifetime.run(() =>
      createJigsawEditor({
        resource: () => resource,
        files: () => files,
        path: () => tab.path,
        notify
      })
    )
    await whenSettled()
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    const renameOnDisk = vi.fn(async () => {
      await gate
      packRoot = 'Behavior'
      documents.set('Behavior/worldgen/structures/room.json', documents.get(tab.path)!)
      documents.delete(tab.path)
    })
    const renaming = workspace.controller.renamePath('BP', 'Behavior', {
      renameOnDisk,
      publishMutation: async () => {},
      remap: workspace.remapPath
    })
    await vi.waitFor(() => expect(renameOnDisk).toHaveBeenCalledOnce())
    await editor.updateStructure(['max_depth'], 4)
    expect(writes).toEqual([])
    expect(editor.canUndo()).toBe(false)
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('rename to finish'), 'error')
    finish()
    await renaming
    // The previous graph can remain visible until the scheduled preview reload.
    // Its path snapshots still resolve through the source owner's rename map.
    await editor.updateStructure(['max_depth'], 4)
    expect(editor.canUndo()).toBe(true)
    expect(writes).toEqual([])
    expect(host.isDirtyNow(tab.id)).toBe(true)
    await workspace.saveAll()
    expect(writes).toEqual(['Behavior/worldgen/structures/room.json'])
    expect(JSON.parse(documents.get(tab.path)!)['minecraft:jigsaw'].max_depth).toBe(4)
    await editor.undo()
    await workspace.saveAll()
    expect(JSON.parse(documents.get(tab.path)!)['minecraft:jigsaw'].max_depth).toBe(3)
    expect(documents.has('BP/worldgen/structures/room.json')).toBe(false)
  })

  it('rejects a live World storage rename before disk changes and permits it after last release', async () => {
    const { host, workspace } = fixture()
    const input = { path: 'worlds/demo', projectPath: '/project' }
    const first = workspace.openEditorTab(createWorldTab(input)).tab
    const session = host.acquire(first)
    const resource = session.resources[0] as WorldPreviewResource
    await resource.applyEdits([
      { x: 0, y: 0, z: 0, block: { name: 'minecraft:stone', states: {} } }
    ])
    const state = resource.value.value
    const revision = resource.revision.value
    const opens = vi.mocked(openWorldSession).mock.calls.length
    workspace.createGroupBeside(workspace.focusedGroupId(), 'after')
    const sibling = workspace.openEditorTab(createWorldTab(input)).tab
    host.acquire(sibling)
    const renameOnDisk = vi.fn(async () => {})
    const publishMutation = vi.fn(async () => {})
    const remap = vi.fn()
    for (const [from, to] of [
      ['worlds', 'moved'],
      ['worlds/demo/db/000001.ldb', 'worlds/demo/db/000002.ldb'],
      ['other', 'worlds/demo/replaced']
    ]) {
      await expect(
        workspace.controller.renamePath(from!, to!, { renameOnDisk, publishMutation, remap })
      ).rejects.toThrow('Close the World editor')
    }
    expect(renameOnDisk).not.toHaveBeenCalled()
    expect(publishMutation).not.toHaveBeenCalled()
    expect(remap).not.toHaveBeenCalled()
    expect(vi.mocked(openWorldSession).mock.calls.length).toBe(opens)
    expect(resource.value.value).toBe(state)
    expect(resource.revision.value).toBe(revision)
    expect(resource.dirty.value).toBe(true)
    // Unrelated assets remain renameable while the database is open.
    await workspace.controller.renamePath('RP/a.png', 'RP/b.png', {
      renameOnDisk,
      publishMutation,
      remap
    })
    workspace.closeTab(first.id)
    await host.close(first.id)
    await expect(
      workspace.controller.renamePath('worlds/demo', 'worlds/renamed', {
        renameOnDisk,
        publishMutation,
        remap
      })
    ).rejects.toThrow('Close the World editor')
    workspace.closeTab(sibling.id)
    await host.close(sibling.id)
    await expect(
      workspace.controller.renamePath('worlds/demo', 'worlds/renamed', {
        renameOnDisk,
        publishMutation,
        remap
      })
    ).resolves.toBeUndefined()
    expect(renameOnDisk).toHaveBeenCalledTimes(2)
  })

  it.each(['structure', 'world'] as const)(
    'revokes the %s preview owner across a foreign activation',
    async kind => {
      const first = { readBytes: vi.fn(async () => new Uint8Array([1])) }
      const binding = bindProjectEditorServices(
        {
          getContext: () => first,
          readBytes: first.readBytes,
          parseMcstructure: async () => preview,
          openMcstructureSession: async () => structureSession()
        },
        () => true
      )
      const { host, workspace } = fixture(binding.services)
      const tab = workspace.openEditorTab(
        kind === 'world'
          ? createWorldTab({ path: 'worlds/demo', projectPath: '/project' })
          : createStructureTab({ path: 'BP/structures/a.mcstructure' })
      ).tab
      const session = host.acquire(tab)
      expect(editorSessionContext<{ readBytes: unknown }>(session)?.readBytes).toBe(first.readBytes)
      first.readBytes.mockClear()
      binding.revoke()
      host.resources.bindServices({
        getContext: () => ({ readBytes: vi.fn(async () => new Uint8Array([2])) })
      })
      const retired = editorSessionContext<{ readBytes?: (path: string) => Promise<Uint8Array> }>(
        session
      )
      if (retired?.readBytes) await expect(retired.readBytes('RP/a.png')).rejects.toThrow('closed')
      else expect(retired).toBeNull()
      expect(first.readBytes).not.toHaveBeenCalled()
    }
  )

  it.each([structureActionAdapter, worldActionAdapter])(
    'owns runtime commands and recursively marks editor focus',
    adapter => {
      const actions = flattenActionGroups(
        adapter.createGroups(
          { activeTab: createStructureTab({ path: 'a.mcstructure' }), pane: () => ({}) } as never,
          adapter.getState({})
        )
      )
      expect(actions.length).toBeGreaterThan(0)
      expect(actions.every(action => action.requiresEditorFocus)).toBe(true)
      expect(
        flattenActionGroups(adapter.createSettingsGroups!()).every(
          action => action.run === undefined
        )
      ).toBe(true)
    }
  )
})
