import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLifetime as createOwnerScope } from '~/shared/owner'
import { whenSettled as settledTick } from '~/shared/settled'
import { useTabSession } from '~/workbench/editor/useTabSession'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { TabHost } from '~/workbench/editor/tabHost'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { useIdeWorkspace } from '../../../test/workspace'
import { createModelEditTab } from './modelContracts'
import type { ModelResource } from './modelEditorResource'
import {
  parseGeometryDocument,
  parseAnimationDocument,
  serializeAnimationDocument
} from '@salplabs/editor-model'
import { serializeAnimationEditorData } from '@salplabs/editor-model'
import { animationEditorDataPath } from '~/workbench/editor/studioFiles'
import { modelFileOpeners } from './modelFileOpeners'
import { resolveAnimationAssets } from './previewAssets'
import type { FileOpenerHost } from '~/files/fileOpeners'

vi.mock('~/files/bedrockFileTypes', () => ({
  bedrockFileType: (path: string) => (path.includes('/models/') ? 'geometry' : 'clientEntity'),
  resolveBedrockFileType: async (path: string) =>
    path.includes('/models/') ? 'geometry' : 'clientEntity'
}))

vi.mock('./previewAssets', () => ({ resolveAnimationAssets: vi.fn() }))

const geometryPath = 'RP/models/cow.geo.json'
const animationPath = 'RP/animations/cow.animation.json'
const ownerPath = 'RP/entity/cow.entity.json'
const geometrySource =
  '{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.cow"},"bones":[{"name":"root","pivot":[0,0,0]}]}]}'
const editedGeometrySource = geometrySource.replace('[0,0,0]', '[1,2,3]')
const animationSource =
  '{"format_version":"1.8.0","animations":{"animation.cow.idle":{"bones":{"root":{"position":[0,0,0]}}}}}'
const activeWorkspaces: ReturnType<typeof useIdeWorkspace>[] = []

afterEach(async () => {
  for (const workspace of activeWorkspaces.splice(0)) await workspace.disposeActivation()
})

async function fixture(seedPath = geometryPath, launchAnimationPath?: string | null) {
  const disk = new Map([
    [geometryPath, geometrySource],
    [animationPath, animationSource],
    [ownerPath, '{}']
  ])
  const writes: { path: string; source: string }[] = []
  const services = {
    parseJsonc: JSON.parse,
    readExternalText: async (path: string) => {
      if (!disk.has(path)) throw Object.assign(new Error('Missing'), { code: 'not-found' })
      return disk.get(path)!
    },
    saveText: savesText(async (path: string, source: string) => {
      writes.push({ path, source })
      disk.set(path, source)
    })
  }
  const host = new TabHost(createEditorDefinitionRegistry(), {
    resources: new EditorResourceRegistry(editorServices(services))
  })
  const workspace = useIdeWorkspace([], { tabHost: host })
  activeWorkspaces.push(workspace)
  workspace.resources.bindServices(editorServices(services))
  // Unless supplied explicitly, the animation is selected later by its pane.
  const tab = workspace.openEditorTab(
    createModelEditTab({ path: seedPath, animationPath: launchAnimationPath, preview: false })
  ).tab
  const session = host.acquire(tab)
  const model = session.resources.find(resource => resource.kind === 'collection') as ModelResource
  const bind = (geometry = geometryPath, animation = animationPath) =>
    model.bindSources({
      geometryPath: geometry,
      animationPath: animation
    })
  bind()
  await model.snapshotSources().geometry!.flush()
  await model.snapshotSources().animation!.flush()
  const animation = await parseAnimationDocument(animationSource)
  await model.load(
    {
      geometry: parseGeometryDocument(JSON.parse(geometrySource)),
      geometrySourceSnapshot: geometrySource,
      geometryPath,
      animation,
      animationSourceSnapshot: animationSource,
      animationPath,
      animationDirty: false,
      locks: {},
      selection: { geometry: 0, bone: null, cube: null, locator: null, face: 'north' }
    },
    { publish: false }
  )
  await settledTick()
  return { host, workspace, disk, writes, tab, session, model, bind }
}

function modelIn(session: ReturnType<TabHost['acquire']>): ModelResource {
  return session.resources.find(resource => resource.kind === 'collection') as ModelResource
}

async function editModel(f: Awaited<ReturnType<typeof fixture>>) {
  const animation = await parseAnimationDocument(animationSource.replace('[0,0,0]', '[4,5,6]'))
  animation.editorDataPresent = true
  await f.model.commit(
    {
      ...f.model.snapshot().value!,
      geometry: parseGeometryDocument(JSON.parse(editedGeometrySource)),
      geometrySourceSnapshot: editedGeometrySource,
      animation,
      animationSourceSnapshot: serializeAnimationDocument(animation),
      animationDirty: true
    },
    { label: 'Edit geometry and animation' }
  )
  await settledTick()
  await f.model.flush()
}

describe('Model live resource ownership', () => {
  it('retains a mounted demand-loaded session and dirty history while reactive rename inputs update', async () => {
    const f = await fixture()
    await editModel(f)
    const historyPosition = f.model.history.undoSize
    const scope = createOwnerScope()
    try {
      const tab = f.workspace.tabs().find(tab => tab.id === f.tab.id)!
      const binding = scope.run(() => useTabSession(() => tab, f.host))!
      await settledTick()
      expect(binding.session()).toBe(f.session)
      f.session.updateViewState?.(draft => {
        draft.renameMarker = 'preserved'
      })
      f.workspace.remapPath(geometryPath, 'RP/models/renamed.geo.json')
      await settledTick()
      expect(binding.session()).toBe(f.session)
      expect(f.host.get(f.tab.id)).toBe(f.session)
      expect(f.session.viewState.renameMarker).toBe('preserved')
      expect(f.model.history.undoSize).toBe(historyPosition)
      expect(f.model.dirty.value).toBe(true)
    } finally {
      scope.dispose()
    }
  })

  it('acknowledges verified disk sources after explicitly reverting multiple canonical and visual edits', async () => {
    const f = await fixture()
    const geometry = f.model.snapshotSources().geometry!
    const animation = f.model.snapshotSources().animation!
    const dirtyAnimation = animationSource.replace('[0,0,0]', '[7,8,9]')
    await animation.commit(dirtyAnimation, { allowInvalid: true })
    const dirtyText = geometrySource.replace('[0,0,0]', '[7,8,9]')
    await geometry.commit(dirtyText, { allowInvalid: true })
    await vi.waitFor(() => expect(f.model.snapshot().value?.geometrySourceSnapshot).toBe(dirtyText))
    await f.model.load(
      { ...f.model.snapshot().value!, geometrySourceSnapshot: dirtyText },
      { publish: false }
    )
    await editModel(f)
    expect(geometry.dirty.value).toBe(true)
    expect(f.model.dirty.value).toBe(true)
    expect(f.disk.get(geometryPath)).toBe(geometrySource)
    expect(await f.model.revert()).toBe(true)
    expect(f.model.snapshotSources().geometry).toBe(geometry)
    expect(geometry.source.value).toBe(geometrySource)
    expect(f.model.snapshot().value?.geometrySourceSnapshot).toBe(geometrySource)
    expect(geometry.dirty.value).toBe(false)
    expect(animation.source.value).toBe(animationSource)
    expect(animation.dirty.value).toBe(false)
    expect(f.model.dirty.value).toBe(false)
    expect(f.writes).toEqual([])
  })

  it('retains a dirty canonical baseline when a later visual edit is undone', async () => {
    const f = await fixture()
    const geometry = f.model.snapshotSources().geometry!
    const dirtySource = `${geometrySource}\n`
    f.disk.set(geometryPath, '')
    await geometry.commit(dirtySource, { allowInvalid: true })
    await vi.waitFor(() =>
      expect(f.model.snapshot().value?.geometrySourceSnapshot).toBe(dirtySource)
    )
    // Opening the visual editor establishes its own projection baseline. It
    // cannot acknowledge a source edit that has never reached project storage.
    await f.model.load(
      { ...f.model.snapshot().value!, geometrySourceSnapshot: dirtySource },
      { publish: false }
    )
    const originalHistoryPosition = geometry.history.position
    const originalCleanPosition = geometry.history.dirtyPointer
    expect(geometry.dirty.value).toBe(true)
    expect(f.model.dirty.value).toBe(true)
    await f.model.commit(
      {
        ...f.model.snapshot().value!,
        geometry: parseGeometryDocument(JSON.parse(editedGeometrySource)),
        geometrySourceSnapshot: `${editedGeometrySource}\n`
      },
      { label: 'Visual geometry edit after unsaved text' }
    )
    expect(await f.model.undo()).toBe(true)
    expect(f.model.snapshotSources().geometry).toBe(geometry)
    expect(f.workspace.getResource(geometryPath)).toBe(geometry)
    expect(geometry.source.value).toBe(dirtySource)
    expect(geometry.history.position).toBe(originalHistoryPosition)
    expect(geometry.history.dirtyPointer).toBe(originalCleanPosition)
    expect(geometry.dirty.value).toBe(true)
    expect(f.model.dirty.value).toBe(true)
    expect(f.workspace.dirtyCount()).toBeGreaterThan(0)
    expect(f.disk.get(geometryPath)).toBe('')
    await f.workspace.saveAll()
    expect(f.disk.get(geometryPath)).toBe(dirtySource)
    expect(
      f.writes.some(write => write.path === geometryPath && write.source === dirtySource)
    ).toBe(true)
    expect(geometry.dirty.value).toBe(false)
    expect(f.model.dirty.value).toBe(false)
  })

  it('retains the exact dirty canonical geometry and its undo history while replacing an explicit animation session', async () => {
    const f = await fixture(geometryPath, animationPath)
    await editModel(f)
    const geometry = f.model.snapshotSources().geometry!
    const historyPosition = geometry.history.position
    f.tab.animationPath = 'RP/animations/other.animation.json'
    const replacement = f.host.acquire(f.tab)
    expect(replacement).not.toBe(f.session)
    const replacementGeometry = replacement.resources.find(resource => resource.kind === 'document')
    expect(replacementGeometry).toBe(geometry)
    expect(f.workspace.getResource(geometryPath)).toBe(geometry)
    expect(geometry.source.value).toBe(editedGeometrySource)
    expect(geometry.history.position).toBe(historyPosition)
    expect(geometry.dirty.value).toBe(true)
    expect(await geometry.undo()).toBe(true)
    expect(geometry.source.value).toBe(geometrySource)
  })

  it('opens another animation beside a dirty composite while preserving its view, sources and history and reuses repeat requests', async () => {
    const f = await fixture(geometryPath, animationPath)
    await editModel(f)
    const geometry = f.model.snapshotSources().geometry!
    const originalAnimation = f.model.snapshotSources().animation!
    const originalState = f.model.snapshot().value
    const historyPosition = f.model.history.undoSize
    const nextAnimationPath = 'RP/animations/other.animation.json'
    const nextAnimationSource = animationSource.replace('animation.cow.idle', 'animation.cow.walk')
    f.disk.set(nextAnimationPath, nextAnimationSource)
    vi.mocked(resolveAnimationAssets).mockResolvedValue({
      animationPath: nextAnimationPath,
      animationIds: ['animation.cow.walk'],
      owners: [],
      geometries: [{ geometryPath, geometryId: 'geometry.cow', texturePaths: [] }]
    })
    const project = { fs: { readText: async (path: string) => f.disk.get(path) } }
    const fail = vi.fn()
    const host = {
      documents: f.workspace,
      project: () => project,
      modelPreviewContext: () => ({}),
      waitForLanguageIndex: async () => {},
      showEditor: () => {},
      placeEditor: () => {},
      fail,
      warn: vi.fn()
    } as unknown as FileOpenerHost
    const request = {
      path: nextAnimationPath,
      intent: 'default' as const,
      split: false,
      preview: false
    }
    const opener = modelFileOpeners.find(opener => opener.id === 'animation')!
    await opener.open!(request, host)
    expect(fail).not.toHaveBeenCalled()
    const modelTabs = f.workspace.groupStore.listTabs().filter(tab => tab.kind === 'model-edit')
    expect(modelTabs).toHaveLength(2)
    const nextTab = modelTabs.find(tab => tab.id !== f.tab.id)!
    expect(f.tab.animationPath).toBe(animationPath)
    expect(nextTab.animationPath).toBe(nextAnimationPath)
    expect(f.host.get(f.tab.id)).toBe(f.session)
    expect(f.model.snapshot().value).toBe(originalState)
    expect(f.model.history.undoSize).toBe(historyPosition)
    expect(f.model.snapshotSources().animation).toBe(originalAnimation)
    expect(f.model.dirty.value).toBe(true)

    const nextSession = f.host.acquire(nextTab)
    const nextModel = modelIn(nextSession)
    expect(nextModel).not.toBe(f.model)
    nextModel.bindSources({
      geometryPath,
      animationPath: nextAnimationPath
    })
    await nextModel.snapshotSources().animation!.flush()
    expect(nextModel.snapshotSources().geometry).toBe(geometry)
    expect(nextModel.snapshotSources().animation).not.toBe(originalAnimation)
    await nextModel.load(
      {
        ...f.model.snapshot().value!,
        animation: await parseAnimationDocument(nextAnimationSource),
        animationPath: nextAnimationPath,
        animationSourceSnapshot: nextAnimationSource,
        animationDirty: false
      },
      { publish: false }
    )
    const nextLaunch = nextTab.animateLaunchId
    await opener.open!(request, host)
    expect(fail).not.toHaveBeenCalled()
    expect(
      f.workspace
        .tabs()
        .filter(tab => tab.kind === 'model-edit')
        .map(tab => tab.id)
    ).toEqual(modelTabs.map(tab => tab.id))
    expect(f.workspace.activeTab()?.id).toBe(nextTab.id)
    expect(nextTab.animateLaunchId).toBe((nextLaunch ?? 0) + 1)
    expect(f.host.acquire(nextTab)).toBe(nextSession)
    expect(f.host.get(f.tab.id)).toBe(f.session)
    expect(f.model.snapshot().value).toBe(originalState)
    expect(f.model.history.undoSize).toBe(historyPosition)
    expect(geometry.source.value).toBe(editedGeometrySource)
    expect(originalAnimation.dirty.value).toBe(true)
  })

  it('keeps the undo history of an animation until its pane has mounted', async () => {
    const services = editorServices({ saveText: savesText(async () => {}) })
    const host = new TabHost(createEditorDefinitionRegistry(), {
      resources: new EditorResourceRegistry(services)
    })
    const workspace = useIdeWorkspace([], { tabHost: host })
    activeWorkspaces.push(workspace)
    workspace.resources.bindServices(services)
    const document = workspace.openInBackground({ path: animationPath, content: animationSource })
    await document.commit(animationSource.replace('[0,0,0]', '[1,2,3]'))
    await document.save()
    expect(document.dirty.value).toBe(false)
    const { tab } = workspace.openEditorTab(
      createModelEditTab({ path: geometryPath, animationPath, preview: false })
    )
    host.acquire(tab)
    await settledTick()
    expect(workspace.resources.documentAt(animationPath)).toBe(document)
    expect(await document.undo()).toBe(true)
    expect(document.source.value).toBe(animationSource)
  })

  it('leaves resource state, revision and history untouched by an unrelated rename', async () => {
    const f = await fixture()
    await editModel(f)
    const state = f.model.snapshot().value
    const revision = f.model.snapshot().revision
    const historyRevision = f.model.snapshotSources().geometry!.history.revision.value
    const position = f.model.history.undoSize
    const cleanPosition = f.model.snapshotSources().geometry!.history.dirtyPointer
    const geometry = f.model.snapshotSources().geometry
    const animation = f.model.snapshotSources().animation
    f.workspace.remapPath('BP/functions/unrelated.mcfunction', 'BP/functions/renamed.mcfunction')
    expect(f.host.acquire(f.tab)).toBe(f.session)
    expect(f.model.snapshot().value).toBe(state)
    expect(f.model.snapshot().revision).toBe(revision)
    expect(f.model.snapshotSources().geometry!.history.revision.value).toBe(historyRevision)
    expect(f.model.history.undoSize).toBe(position)
    expect(f.model.snapshotSources().geometry!.history.dirtyPointer).toBe(cleanPosition)
    expect(f.model.snapshotSources().geometry).toBe(geometry)
    expect(f.model.snapshotSources().animation).toBe(animation)
    expect(f.model.dirty.value).toBe(true)
  })

  it('reveals a pane-selected animation through its live resource owner and retires background sources after the final view closes', async () => {
    const f = await fixture(ownerPath)
    expect(f.tab.animationPath).toBeNull()
    const curvePath = animationEditorDataPath(animationPath)
    expect(f.host.sourcePaths(f.tab)).toEqual(
      expect.arrayContaining([ownerPath, geometryPath, animationPath, curvePath])
    )
    f.workspace.openInBackground({ path: geometryPath, content: geometrySource })
    const animation = f.workspace.openInBackground({
      path: animationPath,
      content: animationSource
    })
    f.workspace.openInBackground({ path: curvePath, content: '{}' })
    f.workspace.open({ path: 'BP/other.json', content: '{}', preview: false })
    expect(f.workspace.showFile(animationPath)).toBe(true)
    expect(f.workspace.activeTab()?.id).toBe(f.tab.id)
    expect(f.workspace.tabs().some(tab => tab.kind === 'file' && tab.path === animationPath)).toBe(
      false
    )

    const group = f.workspace.createGroupBeside(f.workspace.focusedGroupId(), 'after')!
    f.workspace.focusGroup(group)
    const split = f.workspace.openEditorTab(
      createModelEditTab({ ...f.tab, id: 'split-model', preview: false })
    ).tab
    expect(modelIn(f.host.acquire(split))).toBe(f.model)
    f.workspace.closeTab(f.tab.id)
    await f.host.close(f.tab.id)
    expect(f.workspace.getResource(animationPath)).toBe(animation)
    expect(f.model.snapshotSources().animation).toBe(animation)

    f.workspace.closeTab(split.id)
    await f.host.close(split.id)
    for (const path of [geometryPath, animationPath, curvePath]) {
      expect(f.workspace.getResource(path)).toBeUndefined()
    }
  })

  it('preserves canonical documents and dirty history while rename changes undo, redo and save destinations', async () => {
    const f = await fixture()
    const geometry = f.model.snapshotSources().geometry!
    const animation = f.model.snapshotSources().animation!
    await editModel(f)
    const historyPosition = f.model.history.undoSize
    const cleanPosition = f.model.snapshotSources().geometry!.history.dirtyPointer
    expect(f.model.dirty.value).toBe(true)
    const movedGeometry = 'RP/models/renamed.geo.json'
    const movedAnimation = 'RP/anim/cow.animation.json'
    f.disk.set(movedGeometry, f.disk.get(geometryPath)!)
    f.disk.delete(geometryPath)
    f.disk.set(movedAnimation, f.disk.get(animationPath)!)
    f.disk.delete(animationPath)
    f.workspace.remapPath(geometryPath, movedGeometry)
    f.workspace.remapPath('RP/animations', 'RP/anim')
    f.bind(movedGeometry, movedAnimation)
    await settledTick()
    expect(f.host.acquire(f.tab)).toBe(f.session)
    expect(f.model.snapshotSources().geometry).toBe(geometry)
    expect(f.model.snapshotSources().animation).toBe(animation)
    expect(f.workspace.getResource(movedGeometry)).toBe(geometry)
    expect(f.workspace.getResource(movedAnimation)).toBe(animation)
    expect(f.workspace.getResource(geometryPath)).toBeUndefined()
    expect(f.workspace.getResource(animationPath)).toBeUndefined()
    expect(f.model.history.undoSize).toBe(historyPosition)
    expect(f.model.snapshotSources().geometry!.history.dirtyPointer).toBe(cleanPosition)
    expect(f.model.snapshot().value).toMatchObject({
      geometryPath: movedGeometry,
      animationPath: movedAnimation
    })
    expect(f.model.history.peek('undo')?.members.has(geometry)).toBe(true)
    expect(f.model.history.peek('undo')?.members.has(animation)).toBe(true)

    expect(await f.model.undo()).toBe(true)
    expect(geometry.source.value).toBe(geometrySource)
    expect(f.model.dirty.value).toBe(false)
    expect(await f.model.redo()).toBe(true)
    expect(geometry.source.value).toBe(editedGeometrySource)
    expect(f.model.dirty.value).toBe(true)
    await f.workspace.saveAll()
    expect(f.writes.map(write => write.path)).toEqual(
      expect.arrayContaining([
        movedGeometry,
        movedAnimation,
        animationEditorDataPath(movedAnimation)
      ])
    )
    expect(
      f.writes.some(write =>
        [geometryPath, animationPath, animationEditorDataPath(animationPath)].includes(write.path)
      )
    ).toBe(false)
    expect(f.model.dirty.value).toBe(false)
    expect(geometry.dirty.value).toBe(false)
    expect(animation.dirty.value).toBe(false)
  })

  it('reverts animation curve metadata from its renamed canonical path', async () => {
    const f = await fixture()
    await editModel(f)
    const curves = f.model.snapshotSources().curves!
    const savedSource = serializeAnimationEditorData(f.model.snapshot().value!.animation)!
    const movedAnimation = 'RP/animations/renamed.animation.json'
    const movedCurvePath = animationEditorDataPath(movedAnimation)
    f.disk.set(movedAnimation, animationSource)
    f.disk.delete(animationPath)
    f.disk.set(movedCurvePath, savedSource)
    f.workspace.remapPath(animationPath, movedAnimation)
    expect(curves.sourcePaths).toEqual([movedCurvePath])
    await curves.commit('', { allowInvalid: true })

    expect(await curves.revert()).toBe(true)
    expect(curves.source.value).toBe(savedSource)
    expect(curves.dirty.value).toBe(false)
  })

  it.each([geometryPath, ownerPath])(
    'keeps the original composite when a renamed %s tab is split or remounted with a dynamically selected animation',
    async seedPath => {
      const f = await fixture(seedPath)
      await editModel(f)
      const geometry = f.model.snapshotSources().geometry!
      const animation = f.model.snapshotSources().animation!
      const historyPosition = f.model.history.undoSize
      const movedSeed = seedPath.replace('cow', 'renamed')
      f.workspace.remapPath(seedPath, movedSeed)
      expect(f.tab.path).toBe(movedSeed)
      expect(f.tab.animationPath).toBeNull()
      expect(f.host.acquire(f.tab)).toBe(f.session)
      const split = createModelEditTab({ ...f.tab, id: 'renamed-split' })
      const splitSession = f.host.acquire(split)
      expect(modelIn(splitSession)).toBe(f.model)
      expect(modelIn(splitSession).history.undoSize).toBe(historyPosition)
      expect(modelIn(splitSession).snapshotSources().geometry).toBe(geometry)
      expect(modelIn(splitSession).snapshotSources().animation).toBe(animation)
      expect(f.model.dirty.value).toBe(true)
      await f.host.close(f.tab.id)
      const remounted = f.host.acquire({ ...f.tab })
      expect(modelIn(remounted)).toBe(f.model)
      expect(modelIn(remounted).history.undoSize).toBe(historyPosition)
      expect(modelIn(remounted).snapshotSources().geometry).toBe(geometry)
      expect(modelIn(remounted).snapshotSources().animation).toBe(animation)
    }
  )
  it('does not give a newly created file at an old seed path the renamed composite', async () => {
    const f = await fixture()
    f.workspace.remapPath(geometryPath, 'RP/models/moved.geo.json')
    const replacement = createModelEditTab({
      id: 'new-at-old-path',
      path: geometryPath,
      preview: false
    })
    const replacementModel = modelIn(f.host.acquire(replacement))
    expect(replacementModel).not.toBe(f.model)
    expect(replacementModel.acceptsLaunch(geometryPath, null)).toBe(true)
    expect(f.model.acceptsLaunch(geometryPath, null)).toBe(false)
    expect(f.model.sourcePaths).not.toContain(geometryPath)
  })

  it.each(['geometry', 'animation'] as const)(
    'persists an empty linked %s source before acknowledging it as clean',
    async kind => {
      const f = await fixture()
      const child = f.model.snapshotSources()[kind]!
      const path = kind === 'geometry' ? geometryPath : animationPath
      await child.commit('', { allowInvalid: true })
      expect(child.dirty.value).toBe(true)
      await f.workspace.saveAll()
      expect(f.disk.get(path)).toBe('')
      expect(f.writes).toContainEqual({ path, source: '' })
      expect(child.dirty.value).toBe(false)
      expect(f.model.dirty.value).toBe(false)
    }
  )

  it('keeps a linked source dirty when another edit arrives during the saved revision write', async () => {
    const f = await fixture()
    await editModel(f)
    const geometry = f.model.snapshotSources().geometry!
    const savedSource = geometry.source.value
    let finish!: () => void
    let writing!: () => void
    const writeStarted = new Promise<void>(resolve => {
      writing = resolve
    })
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    const saveText = f.host.resources.services.saveText!
    f.host.resources.services.saveText = (document, source) => {
      if (document.path !== geometryPath) return saveText(document, source)
      writing()
      const save = gate.then(() => saveText(document, source))
      return {
        onDisk: save.then(result => result.onDisk),
        published: save.then(result => result.published)
      }
    }
    const saving = f.model.save()
    await writeStarted
    const latest = savedSource.replace('[1,2,3]', '[7,8,9]')
    await geometry.commit(latest, { allowInvalid: true })
    await settledTick()
    finish()
    await saving
    expect(f.disk.get(geometryPath)).toBe(savedSource)
    expect(geometry.source.value).toBe(latest)
    expect(geometry.dirty.value).toBe(true)
    expect(f.model.dirty.value).toBe(true)
  })
})
