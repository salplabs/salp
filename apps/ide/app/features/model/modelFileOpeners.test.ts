import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import {
  createMemo as createDerived,
  createSignal as createShallowCell,
  createEffect as observe
} from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import { whenSettled as settledTick } from '~/shared/settled'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIdeDocuments } from '~/files/useIdeDocuments'
import { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import { createModelEditTab } from './modelContracts'
import type { ModelResource } from './modelEditorResource'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import type { FileOpenerHost, FileOpenRequest } from '~/files/fileOpeners'
import { resolveBedrockFileType } from '~/files/bedrockFileTypes'
import { modelFileOpeners } from './modelFileOpeners'
import { resolveAnimationAssets } from './previewAssets'
import type { ResolvedAnimationAssets } from './types'

vi.mock('~/files/bedrockFileTypes', () => ({
  resolveBedrockFileType: vi.fn(),
  bedrockFileType: vi.fn()
}))
vi.mock('./previewAssets', () => ({ resolveAnimationAssets: vi.fn() }))

const animationPath = 'RP/animations/cow.animation.json'
const geometryPath = 'RP/models/cow.geo.json'
const ownerPath = 'RP/entity/cow.entity.json'
const source = '{"animations":{}}'
const edited = '{"animations":{"animation.cow.walk":{}}}'
const geometries = [{ geometryId: 'geometry.cow', geometryPath, texturePaths: [] }]
const assets: ResolvedAnimationAssets = {
  animationPath,
  animationIds: ['animation.cow.walk'],
  geometries,
  owners: [{ clientEntityPath: ownerPath, geometries }]
}
const documentsToDispose: ReturnType<typeof createIdeDocuments>[] = []

beforeEach(() => {
  vi.mocked(resolveBedrockFileType).mockImplementation(async path =>
    path === ownerPath ? 'clientEntity' : path === animationPath ? 'clientAnimation' : 'geometry'
  )
  vi.mocked(resolveAnimationAssets).mockResolvedValue(assets)
})

afterEach(async () => {
  for (const documents of documentsToDispose.splice(0)) await documents.dispose()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

function fixture() {
  const documents = createIdeDocuments()
  documentsToDispose.push(documents)
  const readText = vi.fn(async () => source)
  let project = { fs: { readText } }
  const actions = {
    showEditor: vi.fn(),
    placeEditor: vi.fn(),
    fail: vi.fn(),
    warn: vi.fn(),
    waitForLanguageIndex: vi.fn(async () => {}),
    modelPreviewContext: vi.fn(() => ({}))
  }
  return {
    documents,
    actions,
    readText,
    host: { documents, project: () => project, ...actions } as unknown as FileOpenerHost,
    switchProject: () => {
      project = { fs: { readText } }
    }
  }
}

async function open(
  f: ReturnType<typeof fixture>,
  id: string,
  request: Partial<FileOpenRequest> = {}
) {
  await modelFileOpeners.find(opener => opener.id === id)!.open!(
    {
      path: id === 'animation' ? animationPath : geometryPath,
      intent: 'default',
      ...request
    },
    f.host
  )
}

describe('Model feature file openers', () => {
  it('opens local geometry immediately without waiting for indexing or reading its source', async () => {
    const f = fixture()
    const beside = { groupId: 'target', side: 'after' as const }
    await open(f, 'model-edit', { beside, split: true })
    expect(f.actions.waitForLanguageIndex).not.toHaveBeenCalled()
    expect(f.readText).not.toHaveBeenCalled()
    expect(resolveAnimationAssets).not.toHaveBeenCalled()
    expect(f.actions.placeEditor).toHaveBeenCalledExactlyOnceWith({ beside, split: true })
    expect(f.documents.tabs()[0]).toMatchObject({
      kind: 'model-edit',
      path: geometryPath,
      preview: false
    })
  })

  it('opens a shared animation with the owner from the selected feature context', async () => {
    const f = fixture()
    const foxOwner = 'RP/entity/fox.entity.json'
    const foxGeometry = {
      geometryId: 'geometry.fox',
      geometryPath: 'RP/models/fox.geo.json',
      texturePaths: []
    }
    vi.mocked(resolveAnimationAssets).mockResolvedValueOnce({
      ...assets,
      geometries: [...geometries, foxGeometry],
      owners: [...assets.owners, { clientEntityPath: foxOwner, geometries: [foxGeometry] }]
    })
    await open(f, 'animation', {
      relatedPaths: ['BP/entities/fox.json', foxOwner, foxGeometry.geometryPath, animationPath]
    })
    expect(f.documents.tabs()[0]).toMatchObject({
      kind: 'model-edit',
      path: foxOwner,
      animationPath
    })
    expect(resolveBedrockFileType).toHaveBeenCalledWith(foxOwner)
    expect(f.actions.fail).not.toHaveBeenCalled()
  })

  it('uses a linked geometry in the selected context when no owner matches it', async () => {
    const f = fixture()
    await open(f, 'animation', { relatedPaths: [geometryPath, animationPath] })
    expect(f.documents.tabs()[0]).toMatchObject({
      kind: 'model-edit',
      path: geometryPath,
      animationPath
    })
    expect(f.actions.fail).not.toHaveBeenCalled()
  })

  it('does not fall back to an unrelated animation owner when a selected context has no linked model', async () => {
    const f = fixture()
    await open(f, 'animation', { relatedPaths: ['RP/entity/other.entity.json', animationPath] })
    expect(f.documents.tabs()).toEqual([])
    expect(f.actions.placeEditor).not.toHaveBeenCalled()
    expect(f.actions.fail).toHaveBeenCalledWith(
      'Could not open animation editor',
      expect.objectContaining({
        message: 'No linked model geometry was found for this animation in the selected feature.'
      })
    )
  })

  it('hands an unsaved animation to Model Studio without losing its source or undo history', async () => {
    const f = fixture()
    const text = f.documents.open({ path: animationPath, content: source, preview: false })
    const resource = f.documents.getResource(animationPath)!
    await resource.commit(edited)
    await open(f, 'animation', { preview: false, split: false })
    expect(f.documents.tabs().some(tab => tab.id === text.tab.id)).toBe(false)
    expect(f.documents.tabs()[0]).toMatchObject({
      kind: 'model-edit',
      path: ownerPath,
      animationPath,
      initialTool: 'animate',
      animateLaunchId: 1
    })
    expect(f.documents.getResource(animationPath)?.identity).toBe(resource.identity)
    expect(f.documents.getResource(animationPath)).toBe(resource)
    expect(resource.source.value).toBe(edited)
    expect(resource.dirty.value).toBe(true)
    expect(await resource.undo()).toBe(true)
    expect(resource.source.value).toBe(source)
    expect(f.readText).not.toHaveBeenCalled()
    expect(f.actions.placeEditor).toHaveBeenCalledOnce()
    expect(f.actions.fail).not.toHaveBeenCalled()
  })

  it('retains an animation source member and its undo history when the feature opens Model Studio', async () => {
    const f = fixture()
    const text = f.documents.open({ path: animationPath, content: source, preview: false })
    const context = f.documents.open({
      path: 'BP/entities/cow.json',
      content: '{}',
      preview: false
    }).tab
    expect(f.documents.tabGroups.merge(text.tab.id, context.id)).toBe(true)
    f.documents.tabGroups.selectGroup(text.tab.id, 'feature:cow', 'demo:cow')
    f.documents.setActiveTab(f.documents.snapshot().focusedGroupId, text.tab.id)
    const resource = f.documents.getResource(animationPath)!
    await resource.commit(edited)
    const close = vi.spyOn(f.documents, 'closeTab')
    await open(f, 'animation', { preview: false, split: false })
    expect(close).not.toHaveBeenCalled()
    expect(f.documents.tabs().find(tab => tab.id === text.tab.id)).toMatchObject({
      kind: 'file',
      path: animationPath
    })
    expect(f.documents.tabGroups.groupForTab(text.tab.id)).toMatchObject({
      featureKey: 'feature:cow',
      label: 'demo:cow'
    })
    expect(
      f.documents
        .tabs()
        .some(tab => tab.kind === 'model-edit' && tab.animationPath === animationPath)
    ).toBe(true)
    expect(f.documents.getResource(animationPath)).toBe(resource)
    expect(resource.source.value).toBe(edited)
    expect(resource.dirty.value).toBe(true)
    expect(await resource.undo()).toBe(true)
    expect(resource.source.value).toBe(source)
    expect(f.actions.fail).not.toHaveBeenCalled()
  })

  it('prefers a canonical edit that arrives during a storage read', async () => {
    const f = fixture()
    const disk = Promise.withResolvers<string>()
    f.readText.mockReturnValueOnce(disk.promise)
    const pending = open(f, 'animation')
    await vi.waitFor(() => expect(f.readText).toHaveBeenCalledWith(animationPath))
    f.documents.open({ path: animationPath, content: source, preview: false })
    const resource = f.documents.getResource(animationPath)!
    await resource.commit(edited)
    disk.resolve('{"stale":true}')
    await pending
    expect(f.documents.getResource(animationPath)).toBe(resource)
    expect(resource.source.value).toBe(edited)
    expect(resource.dirty.value).toBe(true)
    expect(f.actions.fail).not.toHaveBeenCalled()
  })

  it('validates a linked model seed before replacing the animation text tab', async () => {
    const f = fixture()
    const text = f.documents.open({ path: animationPath, content: source, preview: false })
    vi.mocked(resolveBedrockFileType).mockResolvedValueOnce(null)
    await open(f, 'animation')
    expect(f.documents.tabs().map(tab => tab.id)).toEqual([text.tab.id])
    expect(f.actions.placeEditor).not.toHaveBeenCalled()
    expect(f.actions.fail).toHaveBeenCalledWith(
      'Could not open animation editor',
      expect.any(Error)
    )
  })

  it('retains the source tab when an explicit split opens in another group', async () => {
    const f = fixture()
    const text = f.documents.open({ path: animationPath, content: source, preview: false })
    f.actions.placeEditor.mockImplementation(({ split }) => {
      if (split) {
        const groupId = f.documents.createGroupBeside(
          f.documents.snapshot().focusedGroupId,
          'after'
        )
        if (groupId) f.documents.focusGroup(groupId)
      }
    })
    await open(f, 'animation', { intent: 'explicit' })
    expect(f.actions.placeEditor).toHaveBeenCalledExactlyOnceWith({
      beside: undefined,
      split: true
    })
    expect(f.documents.tabs().some(tab => tab.id === text.tab.id)).toBe(true)
    expect(f.documents.tabs().some(tab => tab.kind === 'model-edit')).toBe(true)
  })

  it.each(['owner discovery', 'canonical source', 'storage source'] as const)(
    'drops stale %s results after a project switch or source-owner reset',
    async stage => {
      for (const change of ['project switch', 'source reset'] as const) {
        const f = fixture()
        const gate = Promise.withResolvers<ResolvedAnimationAssets | string | undefined>()
        if (stage === 'owner discovery')
          vi.mocked(resolveAnimationAssets).mockReturnValueOnce(
            gate.promise as Promise<ResolvedAnimationAssets>
          )
        else if (stage === 'canonical source')
          vi.spyOn(f.documents, 'readResourceSource').mockReturnValueOnce(
            gate.promise as Promise<string | undefined>
          )
        else f.readText.mockReturnValueOnce(gate.promise as Promise<string>)
        const opened = vi.spyOn(f.documents, 'openEditorTab')
        const background = vi.spyOn(f.documents, 'openInBackground')
        const closed = vi.spyOn(f.documents, 'closeTab')
        const pending = open(f, 'animation')
        if (stage === 'owner discovery')
          await vi.waitFor(() => expect(resolveAnimationAssets).toHaveBeenCalled())
        else if (stage === 'canonical source')
          await vi.waitFor(() => expect(f.documents.readResourceSource).toHaveBeenCalled())
        else await vi.waitFor(() => expect(f.readText).toHaveBeenCalled())
        if (change === 'project switch') f.switchProject()
        else f.documents.startProject(null)
        gate.resolve(stage === 'owner discovery' ? assets : source)
        await pending
        expect(opened, `${stage}: ${change}`).not.toHaveBeenCalled()
        expect(background).not.toHaveBeenCalled()
        expect(closed).not.toHaveBeenCalled()
        expect(f.actions.showEditor).not.toHaveBeenCalled()
        expect(f.actions.placeEditor).not.toHaveBeenCalled()
        expect(f.actions.fail).not.toHaveBeenCalled()
        vi.clearAllMocks()
      }
    }
  )

  it('honors cancellation while file classification is pending', async () => {
    const f = fixture()
    const classification = Promise.withResolvers<string | null>()
    vi.mocked(resolveBedrockFileType).mockReturnValueOnce(classification.promise)
    let current = true
    const pending = open(f, 'model-edit', { isCurrent: () => current })
    current = false
    classification.resolve('geometry')
    await pending
    expect(f.documents.tabs()).toEqual([])
    expect(f.actions.showEditor).not.toHaveBeenCalled()
    expect(f.actions.fail).not.toHaveBeenCalled()
  })

  it('suppresses a classification error after its activation closes', async () => {
    const f = fixture()
    const classification = Promise.withResolvers<string | null>()
    vi.mocked(resolveBedrockFileType).mockReturnValueOnce(classification.promise)
    const pending = open(f, 'model-edit')
    f.documents.startProject(null)
    classification.reject(new Error('old activation'))
    await pending
    expect(f.actions.fail).not.toHaveBeenCalled()
    expect(f.documents.tabs()).toEqual([])
  })
})

it('keeps loose animation source views and their history when admitting an independent group view', async () => {
  const f = fixture()
  const text = f.documents.open({ path: animationPath, content: source, preview: false }).tab
  const resource = f.documents.getResource(animationPath)!
  await resource.commit(edited)
  await open(f, 'animation', {
    preview: false,
    split: false,
    reuseAcrossGroups: false,
    intent: 'explicit'
  })
  expect(f.documents.groupStore.getTab(text.id)).toBe(text)
  expect(f.documents.getResource(animationPath)).toBe(resource)
  expect(resource.source.value).toBe(edited)
  expect(resource.history.canUndo).toBe(true)
  expect(
    f.documents.tabs().some(tab => tab.kind === 'model-edit' && tab.animationPath === animationPath)
  ).toBe(true)
  expect(f.actions.fail).not.toHaveBeenCalled()
})

it('keeps broad source representation separate from explicit Model and Animation view identity', () => {
  const model = modelFileOpeners.find(opener => opener.id === 'model-edit')!
  const animation = modelFileOpeners.find(opener => opener.id === 'animation')!
  const sourceView = createModelEditTab({ path: geometryPath })
  const animationView = createModelEditTab({ path: ownerPath, animationPath })
  expect(model.matchesView?.(sourceView, { path: geometryPath })).toBe(true)
  expect(model.matchesView?.(animationView, { path: geometryPath })).toBe(false)
  expect(animation.matchesView?.(sourceView, { path: animationPath })).toBe(false)
  expect(animation.matchesView?.(animationView, { path: animationPath })).toBe(true)
  expect(
    animation.matchesView?.(animationView, { path: 'RP/animations/other.animation.json' })
  ).toBe(false)
})

it.each([undefined, 'animation'])(
  'attaches the exact Animation opener admission before its sources finish binding (editor: %s)',
  async editorType => {
    const f = fixture()
    const documents = f.documents
    documents.tabHost.configureRegistry(createEditorDefinitionRegistry())
    documents.resources.bindServices(
      editorServices({
        parseJsonc: JSON.parse,
        readExternalText: f.readText,
        saveText: savesText(vi.fn(async () => {}))
      })
    )
    const anchor = documents.open({
      path: 'BP/entities/cow.json',
      content: '{}',
      preview: false
    }).tab
    const sibling = documents.open({ path: 'notes.txt', content: 'notes', preview: false }).tab
    documents.tabGroups.merge(sibling.id, anchor.id)
    const target = documents.snapshot().focusedGroupId
    documents.setActiveTab(target, anchor.id)
    const right = documents.createGroupBeside(target, 'after')!
    const existing = documents.openEditorTab(
      createModelEditTab({
        path: ownerPath,
        animationPath: 'RP/animations/idle.animation.json',
        preview: false
      })
    ).tab
    const loose = documents.open({ path: animationPath, content: source, preview: false }).tab
    const resource = documents.getResource(animationPath)!
    await resource.commit(edited)
    const foreground = documents.open({
      path: 'foreground.txt',
      content: 'foreground',
      preview: false
    }).tab
    documents.focusGroup(target)
    const gate = Promise.withResolvers<ResolvedAnimationAssets>()
    vi.mocked(resolveAnimationAssets).mockReturnValueOnce(gate.promise)
    const [project] = createShallowCell(f.host.project(animationPath))
    const openers = useIdeFileOpeners({
      workspace: { project, projectNow: project } as never,
      documents,
      panels: { showPanel: vi.fn() } as never,
      languageService: { connection: () => null, waitForIndex: async () => {} } as never,
      modelPreviewContext: createDerived(() => ({})) as never,
      textureContext: createDerived(() => null),
      requestFeatureGroup: async () => ({}),
      editor: () => null
    })
    // Native panes can acquire the studio as soon as its tab is published, while
    // linked animation/geometry resources arrive in the following async graph.
    const admit = documents.openEditorTab.bind(documents)
    const admitted = vi.spyOn(documents, 'openEditorTab').mockImplementation((...args) => {
      const result = admit(...args)
      if (result.tab.kind === 'model-edit') documents.tabHost.acquire(result.tab)
      return result
    })
    const selections: string[] = []
    const observation = createLifetime()
    observation.run(() =>
      observe(documents.focusedGroupId, id => {
        selections.push(id)
      })
    )
    try {
      let returned: string | null = null
      const pending = documents.tabGroups.switchMember(
        anchor.id,
        async current => {
          returned = await openers.openExplorerFileInGroup(
            animationPath,
            target,
            current,
            [ownerPath, geometryPath, animationPath],
            { activate: false, editorType }
          )
          return returned
        },
        () => true,
        animationPath,
        { activate: false }
      )
      await vi.waitFor(() => expect(resolveAnimationAssets).toHaveBeenCalled())
      documents.focusGroup(right)
      selections.length = 0
      gate.resolve(assets)
      expect(await pending).toBe(true)
      await settledTick()
      expect(returned).toBeTruthy()
      const studio = documents.groupStore.getTab(returned!)!
      expect(studio).toMatchObject({
        kind: 'model-edit',
        path: ownerPath,
        animationPath,
        initialTool: 'animate'
      })
      expect(documents.tabGroups.memberPath(studio.id)).toBe(animationPath)
      expect(documents.tabHost.sourcePaths(studio)).toEqual([ownerPath])
      expect(documents.tabHost.representedPaths(studio)).toContain(animationPath)
      expect(documents.tabGroups.memberTabIds(anchor.id)).toContain(studio.id)
      expect(documents.groupStore.getGroup(target)?.activeTabId).toBe(anchor.id)
      expect(documents.snapshot().focusedGroupId).toBe(right)
      expect(documents.groupStore.getGroup(right)?.activeTabId).toBe(foreground.id)
      expect(documents.groups()).toHaveLength(2)
      expect(existing.animationPath).toBe('RP/animations/idle.animation.json')
      expect(documents.groupStore.getTab(loose.id)).toBeDefined()
      expect(resource.source.value).toBe(edited)
      expect(resource.history.canUndo).toBe(true)
      const model = documents.tabHost
        .acquire(studio)
        .resources.find(item => item.kind === 'collection') as ModelResource
      model.bindSources({
        geometryPath,
        animationPath
      })
      await model.flush()
      expect(documents.tabHost.sourcePaths(studio)).toContain(animationPath)
      expect(model.snapshotSources().animation).toBe(resource)
      expect(documents.tabGroups.memberTabIds(anchor.id)).toContain(studio.id)
      expect(selections.at(-1)).toBe(right)
    } finally {
      observation.dispose()
      admitted.mockRestore()
    }
  }
)
