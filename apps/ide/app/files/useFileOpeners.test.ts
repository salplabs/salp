import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { whenSettled } from '~/shared/settled'
import { createEffect, createMemo, createRoot } from '@solidjs/signals'

import { expect, it, vi } from 'vite-plus/test'
import { editorCatalog, openingEditor, replaceEditors } from '../../test/editors'
import { createWorkspaceDocuments } from '../../test/workspace'
import { useFileOpeners, type FileOpenersOptions } from './useFileOpeners'
import { bindUiFileContributions } from '~/extensions/uiFileContributions'
import { createPreferenceStore } from '~/settings/preferences'
import type { FileOpenRequest, FileOpenerHost } from './fileOpeners'
import {
  createFeatureCompositeProbe,
  reuseFeatureCompositeProbe
} from '~/workbench/editor/featureTabTestFixtures'

/** Where the user is. An opening may only take the focus if this is still the same. */
const user = vi.hoisted(() => ({ place: 'tab' }))
vi.mock('~/workbench/editor/openingFocus', () => ({
  claimFocus() {
    const { place } = user
    return () => user.place === place
  }
}))

const toastAdd = vi.fn()

const fileTypes = vi.hoisted(() => ({
  known: (_path: string): string | null | undefined => 'probe',
  resolve: async (_path: string, _source?: string): Promise<string | null> => 'probe'
}))
vi.mock('./bedrockFileTypes', () => ({
  bedrockFileType: () => 'probe',
  knownBedrockFileType: (path: string) => fileTypes.known(path),
  resolveBedrockFileType: (path: string, source?: string) => fileTypes.resolve(path, source)
}))

function fileOpeners<T>(
  project: ReturnType<typeof createTestProjectWorkspace<T>>,
  documents: FileOpenersOptions['documents'],
  options: Partial<Pick<FileOpenersOptions, 'editor' | 'savedGroups' | 'structureRoot'>> = {}
) {
  // Some tests replace an opener after constructing their workspace.
  Object.defineProperty(documents, 'editors', { get: editorCatalog })
  return useFileOpeners({
    workspace: project as never,
    documents,
    showEditor: vi.fn(),
    waitForIndex: vi.fn(async () => {}),
    toast: { add: toastAdd },
    modelPreviewContext: createMemo(() => null),
    textureContext: createMemo(() => null),
    requestFeatureGroup: async () => ({}),
    editor: {},
    ...options
  })
}

it.each([
  ['explicit', 'project'],
  ['explicit', 'activation'],
  ['default', 'project'],
  ['default', 'activation']
] as const)('ignores a delayed %s opener after the %s changes', async (intent, change) => {
  const documents = createWorkspaceDocuments()
  const project = createTestProjectWorkspace({ id: 'original' })
  const { promise: loading, resolve: started } = Promise.withResolvers<void>()
  const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
  const open = vi.fn()
  const restoreEditors = replaceEditors([
    openingEditor(
      'delayed-test',
      {
        label: 'Test',
        opensByDefault: ({ path }) => path.endsWith('.probe'),
        open
      },
      async () => {
        started()
        await gate
      }
    )
  ])
  const openers = fileOpeners(project, documents)
  try {
    const opening =
      intent === 'explicit'
        ? openers.openWith('delayed-test', 'BP/test.probe')
        : openers.openExplorerFile('BP/test.probe')
    await loading
    if (change === 'project') project.select(() => ({ id: 'replacement' }))
    else await documents.disposeActivation()
    finish()
    await opening
    expect(open).not.toHaveBeenCalled()
  } finally {
    finish()
    restoreEditors()
    await documents.dispose()
  }
})

it.each([
  ['text', 'project'],
  ['text', 'activation'],
  ['text', 'ending'],
  ['audio', 'ending'],
  ['audio', 'project'],
  ['audio', 'activation']
] as const)('drops delayed %s reads when ownership changes (%s)', async (kind, change) => {
  toastAdd.mockClear()
  const documents = createWorkspaceDocuments()
  const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
  const readText = vi.fn(async () => {
    await gate
    return 'old source'
  })
  const readBytes = vi.fn(async () => {
    await gate
    return new Uint8Array([1])
  })
  const project = createTestProjectWorkspace({ id: 'original', fs: { readText, readBytes } })
  const opened = vi.spyOn(documents, kind === 'text' ? 'open' : 'openMedia')
  const focusEditor = vi.fn()
  const openers = fileOpeners(project, documents, { editor: { focusEditor } })
  try {
    const pending = openers.openExplorerFile(kind === 'text' ? 'old.txt' : 'old.ogg', {
      forceText: kind === 'text'
    })
    await vi.waitFor(() => expect(kind === 'text' ? readText : readBytes).toHaveBeenCalled())
    if (change === 'project')
      project.select(() => ({ id: 'replacement', fs: { readText, readBytes } }))
    else if (change === 'ending') documents.controller.end()
    else await documents.disposeActivation()
    finish()
    await pending
    expect(opened).not.toHaveBeenCalled()
    expect(focusEditor).not.toHaveBeenCalled()
    expect(toastAdd).not.toHaveBeenCalled()
  } finally {
    finish()
    await documents.dispose()
  }
})

it('places an awaited feature-file open in its requested group after focus changes during the read', async () => {
  const documents = createWorkspaceDocuments()
  documents.open({ path: 'anchor.txt', content: 'anchor', preview: false })
  const target = documents.focusedGroupId()
  const other = documents.createGroupBeside(target, 'after')!
  const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
  const readText = vi.fn(async () => {
    await gate
    return 'connected'
  })
  const project = createTestProjectWorkspace({ id: 'project', fs: { readText } })
  const openers = fileOpeners(project, documents)
  try {
    const pending = openers.openExplorerFileInGroup('connected.txt', target)
    await vi.waitFor(() => expect(readText).toHaveBeenCalled())
    documents.focusGroup(other)
    finish()
    const id = await pending
    expect(id).toBeTruthy()
    expect(documents.groupStore.getGroup(target)?.tabIds).toContain(id)
    expect(documents.groupStore.getGroup(other)?.tabIds).not.toContain(id)
    expect(documents.groupStore.getTab(id!)?.path).toBe('connected.txt')
    expect(documents.groupStore.getTab(id!)?.preview).toBe(false)
  } finally {
    finish()
    await documents.dispose()
  }
})

it.each(['group', 'selection'] as const)(
  'does not publish a feature-file open after its %s ownership ends',
  async change => {
    const documents = createWorkspaceDocuments()
    const first = documents.open({ path: 'anchor.txt', content: 'anchor', preview: false }).tab
    const target = documents.focusedGroupId()
    documents.createGroupBeside(target, 'after')
    let selectionCurrent = true
    const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
    const readText = vi.fn(async () => {
      await gate
      return 'connected'
    })
    const project = createTestProjectWorkspace({ id: 'project', fs: { readText } })
    const openers = fileOpeners(project, documents)
    try {
      const pending = openers.openExplorerFileInGroup(
        'connected.txt',
        target,
        () => selectionCurrent
      )
      await vi.waitFor(() => expect(readText).toHaveBeenCalled())
      if (change === 'group') documents.closeTab(first.id)
      else selectionCurrent = false
      finish()
      expect(await pending).toBeNull()
      expect(documents.tabs().some(tab => tab.path === 'connected.txt')).toBe(false)
    } finally {
      finish()
      await documents.dispose()
    }
  }
)

it('preserves independent composite identities and passes the selected feature context to default openers', async () => {
  const documents = createWorkspaceDocuments()
  const original = documents.openEditorTab(
    createFeatureCompositeProbe({
      path: 'RP/entity/cow.json',
      memberSource: 'walk.probe',
      preview: false
    })
  ).tab
  const target = documents.focusedGroupId()
  const project = createTestProjectWorkspace({ id: 'project' })
  const opened = vi.fn(async (request: FileOpenRequest, host: FileOpenerHost) => {
    host.placeEditor({})
    const input = { path: 'RP/entity/cow.json', memberSource: request.path, preview: false }
    host.documents.openEditorTab(createFeatureCompositeProbe(input), tab =>
      reuseFeatureCompositeProbe(tab, input)
    )
  })
  const restoreEditors = replaceEditors([
    openingEditor(
      'feature-composite-test',
      {
        label: 'Test',
        opensByDefault: ({ path }) => path.endsWith('.probe'),
        open: opened
      },
      async () => ({})
    )
  ])
  const openers = fileOpeners(project, documents)
  try {
    const related = ['RP/entity/cow.json', 'idle.probe']
    const id = await openers.openExplorerFileInGroup('idle.probe', target, () => true, related)
    expect(id).not.toBe(original.id)
    expect(original.memberSource).toBe('walk.probe')
    expect(documents.groupStore.getTab(id!)).toMatchObject({ memberSource: 'idle.probe' })
    expect(opened.mock.calls[0]![0]).toMatchObject({ relatedPaths: related })
    expect(documents.tabs()).toHaveLength(2)
  } finally {
    restoreEditors()
    await documents.dispose()
  }
})

function routingFixture(options: Pick<FileOpenersOptions, 'savedGroups'> = {}) {
  const documents = createWorkspaceDocuments()
  const readText = vi.fn(async () => 'disk source')
  const readBytes = vi.fn(async () => new Uint8Array([1]))
  const project = createTestProjectWorkspace({ id: 'routing', fs: { readText, readBytes } })
  const focusEditor = vi.fn()
  const revealPath = vi.fn()
  const openers = fileOpeners(project, documents, {
    editor: { focusEditor, revealPath },
    ...options
  })
  return { documents, openers, readText, readBytes, focusEditor, revealPath, project }
}

function groupWithContext(documents: ReturnType<typeof createWorkspaceDocuments>, tabId: string) {
  const context = documents.open({
    path: 'context/group-anchor.txt',
    content: 'context',
    preview: false
  }).tab
  expect(documents.tabGroups.merge(tabId, context.id)).toBe(true)
  documents.tabGroups.selectGroup(tabId, 'feature:cow', 'demo:cow')
  documents.setActiveTab(documents.groupStore.getFocusedGroupId(), tabId)
}

it('routes ordinary Explorer opens to a retained dirty member in its existing custom tab group and pane', async () => {
  const f = routingFixture()
  try {
    const first = f.documents.open({
      path: 'group/first.txt',
      content: 'first',
      preview: false
    }).tab
    const groupId = f.documents.focusedGroupId()
    const second = f.documents.open({
      path: 'group/second.txt',
      content: 'second',
      preview: false
    }).tab
    expect(f.documents.tabGroups.merge(first.id, second.id)).toBe(true)
    const custom = f.documents.tabGroups.groupForTab(first.id)!
    f.documents.tabGroups.rename(custom.id, 'My Files')
    await f.documents.getResource(first.path)!.commit('unsaved first')
    const other = f.documents.createGroupBeside(groupId, 'after')!
    f.documents.focusGroup(other)
    f.documents.open({ path: 'unrelated.txt', content: 'unrelated', preview: false })
    const count = f.documents.groupStore.listTabs().length
    await f.openers.openExplorerFile('./group\\first.txt', { preview: false })
    expect(f.documents.focusedGroupId()).toBe(groupId)
    expect(f.documents.activeTab()?.id).toBe(first.id)
    expect(f.documents.tabGroups.memberTabIds(first.id)).toEqual(
      expect.arrayContaining([first.id, second.id])
    )
    expect(f.documents.tabGroups.groupForTab(first.id)).toMatchObject({
      id: custom.id,
      label: 'My Files',
      featureKey: null
    })
    expect(f.documents.getResource(first.path)?.source.value).toBe('unsaved first')
    expect(f.documents.getResource(first.path)?.dirty.value).toBe(true)
    expect(f.documents.tabs()).toHaveLength(count)
    expect(f.readText).not.toHaveBeenCalled()
    expect(f.focusEditor).toHaveBeenCalledOnce()
  } finally {
    await f.documents.dispose()
  }
})

it('finds a composite view by its authored member without invoking the default opener again', async () => {
  const f = routingFixture()
  const opened = vi.fn()
  const restoreEditors = replaceEditors([
    openingEditor(
      'already-open-composite',
      {
        label: 'Test',
        opensByDefault: ({ path }) => path.endsWith('.probe'),
        open: opened
      },
      async () => ({})
    )
  ])
  try {
    const tab = f.documents.openEditorTab(
      createFeatureCompositeProbe({
        path: 'RP/entity/cow.json',
        memberSource: 'walk.probe',
        preview: true
      })
    ).tab
    const owner = f.documents.focusedGroupId()
    groupWithContext(f.documents, tab.id)
    const other = f.documents.createGroupBeside(owner, 'after')!
    f.documents.focusGroup(other)
    f.documents.open({ path: 'unrelated.txt', content: 'unrelated', preview: false })
    await f.openers.openExplorerFile('walk.probe', { preview: false })
    expect(f.documents.activeTab()?.id).toBe(tab.id)
    expect(f.documents.focusedGroupId()).toBe(owner)
    expect(tab.preview).toBe(false)
    expect(tab.memberSource).toBe('walk.probe')
    expect(opened).not.toHaveBeenCalled()
    expect(f.readText).not.toHaveBeenCalled()
  } finally {
    restoreEditors()
    await f.documents.dispose()
  }
})

it('honors an explicit side open even when that file already belongs to a tab group', async () => {
  const f = routingFixture()
  try {
    const first = f.documents.open({
      path: 'group/file.txt',
      content: 'canonical source',
      preview: false
    }).tab
    const owner = f.documents.focusedGroupId()
    groupWithContext(f.documents, first.id)
    await f.openers.openExplorerFile(first.path, {
      preview: false,
      beside: { groupId: owner, side: 'after' }
    })
    expect(f.documents.focusedGroupId()).not.toBe(owner)
    expect(f.documents.activeTab()?.id).not.toBe(first.id)
    expect(f.documents.activeTab()?.path).toBe(first.path)
    expect(f.documents.groupStore.getGroup(owner)?.tabIds).toContain(first.id)
    expect(
      f.documents.tabs().filter(tab => tab.kind === 'file' && tab.path === first.path)
    ).toHaveLength(2)
  } finally {
    await f.documents.dispose()
  }
})

it('preserves explicit Open With placement while ordinary text navigation reuses the grouped view', async () => {
  const f = routingFixture()
  const restoreEditors = replaceEditors([
    openingEditor(
      'explicit-text-routing',
      {
        label: 'Text',
        open: (request, host) => host.openText(request.path, { preview: false })
      },
      async () => ({})
    )
  ])
  try {
    const first = f.documents.open({
      path: 'group/file.txt',
      content: 'canonical source',
      preview: false
    }).tab
    const owner = f.documents.focusedGroupId()
    groupWithContext(f.documents, first.id)
    const other = f.documents.createGroupBeside(owner, 'after')!
    f.documents.focusGroup(other)
    await f.openers.openWith('explicit-text-routing', first.path)
    const independent = f.documents.activeTab()!
    expect(f.documents.focusedGroupId()).toBe(other)
    expect(independent.id).not.toBe(first.id)
    expect(independent.path).toBe(first.path)
    expect(f.documents.groupStore.getGroup(owner)?.tabIds).toContain(first.id)
  } finally {
    restoreEditors()
    await f.documents.dispose()
  }
})

it('activates a group created while a source read was pending without replacing its newer draft', async () => {
  const f = routingFixture()
  let finish!: (source: string) => void
  f.readText.mockReturnValueOnce(
    new Promise<string>(resolve => {
      finish = resolve
    })
  )
  try {
    const originalPane = f.documents.focusedGroupId()
    f.documents.open({ path: 'unrelated.txt', content: 'unrelated', preview: false })
    const asked = vi.spyOn(f.documents, 'readResourceSource')
    const pending = f.openers.openExplorerFile('connected.txt', { preview: false })
    // The read starts at once. The open waits for it when it has found no newer source.
    await vi.waitFor(() => expect(asked).toHaveBeenCalledWith('connected.txt'))
    expect(f.readText).toHaveBeenCalledWith('connected.txt')
    await asked.mock.results[0]!.value
    const owner = f.documents.createGroupBeside(originalPane, 'after')!
    f.documents.focusGroup(owner)
    const connected = f.documents.open({
      path: 'connected.txt',
      content: 'newer source',
      preview: false
    }).tab
    groupWithContext(f.documents, connected.id)
    await f.documents.getResource(connected.path)!.commit('newer draft')
    f.documents.focusGroup(originalPane)
    finish('stale disk source')
    await pending
    expect(f.documents.activeTab()?.id).toBe(connected.id)
    expect(f.documents.focusedGroupId()).toBe(owner)
    expect(f.documents.getResource(connected.path)?.source.value).toBe('newer draft')
    expect(f.documents.tabs().filter(tab => tab.path === connected.path)).toHaveLength(1)
  } finally {
    finish?.('')
    await f.documents.dispose()
  }
})

it('forwards an explicit Open Here pane through editor file navigation', async () => {
  const f = routingFixture()
  try {
    const first = f.documents.open({
      path: 'group/file.txt',
      content: 'canonical source',
      preview: false
    }).tab
    const owner = f.documents.focusedGroupId()
    groupWithContext(f.documents, first.id)
    const target = f.documents.createGroupBeside(owner, 'after')!
    f.documents.focusGroup(owner)
    f.openers.openExplorerFileFromEditor({
      path: first.path,
      preview: false,
      targetGroupId: target
    })
    await vi.waitFor(() => expect(f.documents.groupStore.getGroup(target)?.tabIds).toHaveLength(1))
    expect(f.documents.focusedGroupId()).toBe(target)
    expect(f.documents.activeTab()?.id).not.toBe(first.id)
    expect(f.documents.activeTab()?.path).toBe(first.path)
    expect(f.documents.groupStore.getGroup(owner)?.tabIds).toContain(first.id)
  } finally {
    await f.documents.dispose()
  }
})

it.each(['text', 'contributed'] as const)(
  'adds a fresh %s view without transient selection or editor focus',
  async kind => {
    const documents = createWorkspaceDocuments()
    const anchor = documents.open({ path: 'anchor.txt', content: 'anchor', preview: false }).tab
    const groupId = documents.focusedGroupId()
    const selected: Array<string | null | undefined> = []
    const stop = createRoot(dispose => {
      let _initialized = false
      createEffect(
        () => (() => documents.groupStore.getGroup(groupId)?.activeTabId)(),
        (_next, _previous) => {
          if (!_initialized) {
            _initialized = true
            return
          }
          ;(() => {
            const id = _next
            selected.push(id)
          })()
        }
      )
      return dispose
    })
    const focusEditor = vi.fn()
    const project = createTestProjectWorkspace({
      id: 'background-open',
      fs: { readText: vi.fn(async () => 'fresh source') }
    })
    const path = kind === 'text' ? 'fresh.txt' : 'fresh.probe'
    const restoreEditors = replaceEditors(
      kind === 'text'
        ? []
        : [
            openingEditor(
              'background-probe',
              {
                label: 'Probe',
                icon: 'file',
                opensByDefault: ({ path }) => path.endsWith('.probe'),
                open: async (request: FileOpenRequest, host: FileOpenerHost) => {
                  host.placeEditor({})
                  host.documents.openEditorTab(
                    createFeatureCompositeProbe({
                      path: 'RP/entity/cow.json',
                      memberSource: request.path,
                      preview: false
                    })
                  )
                  await whenSettled()
                }
              },
              async () => ({})
            )
          ]
    )
    const openers = fileOpeners(project, documents, { editor: { focusEditor } })
    try {
      const id = await openers.openExplorerFileInGroup(path, groupId, () => true, undefined, {
        activate: false
      })
      await whenSettled()
      expect(id).toBeTruthy()
      expect(id).not.toBe(anchor.id)
      expect(documents.groupStore.getGroup(groupId)?.tabIds).toContain(id)
      expect(documents.groupStore.getGroup(groupId)?.activeTabId).toBe(anchor.id)
      expect(documents.activeTab()?.id).toBe(anchor.id)
      expect(selected).toEqual([])
      expect(focusEditor).not.toHaveBeenCalled()
    } finally {
      stop()
      restoreEditors()
      await documents.dispose()
    }
  }
)

it.each([true, false])(
  'routes saved groups before global reuse with the editor preference enabled=%s',
  async enabled => {
    const preferences = createPreferenceStore(null)
    // The composition's ordinary state comes from the preference's declared default.
    expect(preferences.values.openSavedGroupForFile()).toBe(true)
    if (!enabled) preferences.update('openSavedGroupForFile', false)
    const openForFile = vi.fn<NonNullable<FileOpenersOptions['savedGroups']>['openForFile']>()
    const f = routingFixture({
      savedGroups: { enabled: () => preferences.snapshot().openSavedGroupForFile, openForFile }
    })
    try {
      const original = f.documents.open({
        path: 'shared.txt',
        content: 'canonical',
        preview: false
      }).tab
      const originalPane = f.documents.focusedGroupId()
      const savedPane = f.documents.createGroupBeside(originalPane, 'after')!
      const member = f.documents.open({
        path: original.path,
        content: 'canonical',
        preview: false,
        reuseAcrossGroups: false
      }).tab
      const context = f.documents.open({
        path: 'saved/context.txt',
        content: 'context',
        preview: false
      }).tab
      expect(f.documents.tabGroups.merge(member.id, context.id)).toBe(true)
      expect(member.id).not.toBe(original.id)
      f.documents.focusGroup(originalPane)
      openForFile.mockImplementation(async (path, current) => {
        expect(path).toBe(original.path)
        expect(current()).toBe(true)
        f.documents.setActiveTab(savedPane, member.id)
        f.documents.focusGroup(savedPane)
        return member.id
      })
      const activatePath = vi.spyOn(f.documents.tabGroups, 'activatePath')
      await f.openers.openExplorerFile(original.path, { preview: false })
      expect(f.documents.activeTab()?.id).toBe(enabled ? member.id : original.id)
      expect(f.documents.focusedGroupId()).toBe(enabled ? savedPane : originalPane)
      expect(openForFile).toHaveBeenCalledTimes(enabled ? 1 : 0)
      expect(activatePath).toHaveBeenCalledTimes(enabled ? 0 : 1)
      expect(f.documents.tabs()).toHaveLength(3)
      expect(f.readText).not.toHaveBeenCalled()
    } finally {
      preferences.dispose()
      await f.documents.dispose()
    }
  }
)

it.each(['text', 'beside', 'target', 'duplicate', 'background', 'connected', 'split'] as const)(
  'bypasses saved-group routing for explicit %s placement',
  async mode => {
    const openForFile = vi.fn(async () => null)
    const f = routingFixture({ savedGroups: { enabled: () => true, openForFile } })
    let restoreEditors: (() => void) | undefined
    try {
      const anchor = f.documents.open({ path: 'anchor.txt', content: 'anchor', preview: false }).tab
      const originalPane = f.documents.focusedGroupId()
      const target = f.documents.createGroupBeside(originalPane, 'after')!
      f.documents.focusGroup(originalPane)
      const path = 'explicit.txt'
      if (mode === 'text') await f.openers.openExplorerFileAsText(path)
      else if (mode === 'beside')
        await f.openers.openExplorerFile(path, { beside: { groupId: originalPane, side: 'after' } })
      else if (mode === 'target') await f.openers.openExplorerFile(path, { targetGroupId: target })
      else if (mode === 'duplicate')
        await f.openers.openExplorerFile(path, { reuseExisting: false })
      else if (mode === 'background') await f.openers.openExplorerFile(path, { activate: false })
      else if (mode === 'connected')
        await f.openers.openExplorerFileInGroup(path, target, () => true, [anchor.path])
      else {
        restoreEditors = replaceEditors([
          openingEditor(
            'saved-route-split',
            {
              label: 'Text',
              open: async (request, host) => {
                host.placeEditor(request)
                await host.openText(request.path)
              }
            },
            async () => ({})
          )
        ])
        await f.openers.openWith('saved-route-split', path, { split: true })
      }
      expect(openForFile).not.toHaveBeenCalled()
      expect(f.documents.tabs().some(tab => tab.path === path)).toBe(true)
      if (mode === 'target' || mode === 'connected' || mode === 'split')
        expect(f.documents.focusedGroupId()).toBe(target)
      if (mode === 'beside') expect(f.documents.focusedGroupId()).not.toBe(originalPane)
      if (mode === 'background') {
        expect(f.documents.activeTab()?.id).toBe(anchor.id)
        expect(f.focusEditor).not.toHaveBeenCalled()
      }
    } finally {
      restoreEditors?.()
      await f.documents.dispose()
    }
  }
)

it('falls through to the regular file opener when no saved group matches', async () => {
  const openForFile = vi.fn(async () => null)
  const f = routingFixture({ savedGroups: { enabled: () => true, openForFile } })
  try {
    await f.openers.openExplorerFile('unmatched.txt')
    expect(openForFile).toHaveBeenCalledOnce()
    expect(f.documents.activeTab()?.path).toBe('unmatched.txt')
    expect(f.readText).toHaveBeenCalledWith('unmatched.txt')
  } finally {
    await f.documents.dispose()
  }
})

it('reveals a diagnostic location only after the requested saved-group member is active', async () => {
  const openForFile = vi.fn(async (_path: string, current: () => boolean) => {
    await whenSettled()
    expect(current()).toBe(true)
    f.documents.setActiveTab(savedPane, requested.id)
    f.documents.focusGroup(savedPane)
    return requested.id
  })
  const f = routingFixture({ savedGroups: { enabled: () => true, openForFile } })
  const requested = f.documents.open({
    path: 'diagnostic.txt',
    content: 'text',
    preview: false
  }).tab
  const savedPane = f.documents.focusedGroupId()
  const context = f.documents.open({ path: 'context.txt', content: 'text', preview: false }).tab
  f.documents.tabGroups.merge(requested.id, context.id)
  try {
    f.revealPath.mockImplementation(() => {
      expect(f.documents.activeTab()?.id).toBe(requested.id)
    })
    await f.openers.openDiagnostic({
      path: requested.path,
      line: 7,
      column: 3,
      message: 'problem',
      severity: 'error'
    } as never)
    expect(openForFile).toHaveBeenCalledWith(requested.path, expect.any(Function))
    expect(f.revealPath).toHaveBeenCalledOnce()
    expect(f.revealPath).toHaveBeenCalledWith(
      requested.path,
      7,
      3,
      requested.id,
      expect.any(Function)
    )
  } finally {
    await f.documents.dispose()
  }
})

it('does not reveal an obsolete diagnostic after a newer file open supersedes its saved-group request', async () => {
  const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
  const openForFile = vi.fn(async (path: string, current: () => boolean) => {
    if (path === 'old-diagnostic.txt') {
      await gate
      expect(current()).toBe(false)
    }
    return null
  })
  const f = routingFixture({ savedGroups: { enabled: () => true, openForFile } })
  try {
    const old = f.openers.openDiagnostic({
      path: 'old-diagnostic.txt',
      line: 9,
      column: 2
    } as never)
    await vi.waitFor(() =>
      expect(openForFile).toHaveBeenCalledWith('old-diagnostic.txt', expect.any(Function))
    )
    await f.openers.openExplorerFile('newer.txt')
    finish()
    await old
    expect(f.documents.activeTab()?.path).toBe('newer.txt')
    expect(f.revealPath).not.toHaveBeenCalled()
    expect(f.readText).not.toHaveBeenCalledWith('old-diagnostic.txt')
  } finally {
    finish()
    await f.documents.dispose()
  }
})

it('reveals a diagnostic after a contributed opener delegates to the text fallback', async () => {
  const openForFile = vi.fn(async () => null)
  const f = routingFixture({ savedGroups: { enabled: () => true, openForFile } })
  const restoreEditors = replaceEditors([
    openingEditor(
      'diagnostic-text-fallback',
      {
        label: 'Text',
        opensByDefault: ({ path }) => path.endsWith('.probe'),
        open: (request, host) => host.openText(request.path, { preview: false })
      },
      async () => ({})
    )
  ])
  try {
    await f.openers.openDiagnostic({ path: 'fallback.probe', line: 8, column: 4 } as never)
    expect(f.documents.activeTab()?.path).toBe('fallback.probe')
    expect(openForFile).toHaveBeenCalledOnce()
    expect(f.revealPath).toHaveBeenCalledOnce()
    expect(f.revealPath).toHaveBeenCalledWith(
      'fallback.probe',
      8,
      4,
      f.documents.activeTab()?.id,
      expect.any(Function)
    )
  } finally {
    restoreEditors()
    await f.documents.dispose()
  }
})

it.each(['before', 'during'] as const)(
  'keeps file-location navigation inert when its caller expires %s opening',
  async when => {
    const f = routingFixture()
    let current = when !== 'before'
    let finish: ((source: string) => void) | undefined
    f.readText.mockReturnValueOnce(
      new Promise<string>(resolve => {
        finish = resolve
      })
    )
    try {
      const pending = f.openers.openFileLocation('expired.txt', 6, 2, () => current)
      if (when === 'during') {
        await vi.waitFor(() => expect(f.readText).toHaveBeenCalledWith('expired.txt'))
        current = false
      }
      finish?.('late source')
      await pending
      expect(f.documents.tabs()).toEqual([])
      expect(f.focusEditor).not.toHaveBeenCalled()
      expect(f.revealPath).not.toHaveBeenCalled()
      if (when === 'before') expect(f.readText).not.toHaveBeenCalled()
    } finally {
      finish?.('late source')
      await f.documents.dispose()
    }
  }
)

it.each(['text', 'audio'] as const)(
  'does not admit a delayed unmatched %s file after a newer open wins',
  async kind => {
    const openForFile = vi.fn(async () => null)
    const f = routingFixture({ savedGroups: { enabled: () => true, openForFile } })
    const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
    const path = kind === 'text' ? 'obsolete.txt' : 'obsolete.ogg'
    if (kind === 'text') f.readText.mockReturnValueOnce(gate.then(() => 'obsolete source'))
    else f.readBytes.mockReturnValueOnce(gate.then(() => new Uint8Array([1])))
    try {
      const old = f.openers.openExplorerFile(path)
      await vi.waitFor(() =>
        expect(kind === 'text' ? f.readText : f.readBytes).toHaveBeenCalledWith(path)
      )
      await f.openers.openExplorerFile('newer.txt')
      finish()
      await old
      expect(f.documents.tabs().map(tab => tab.path)).toEqual(['newer.txt'])
      expect(f.documents.activeTab()?.path).toBe('newer.txt')
      expect(f.focusEditor).toHaveBeenCalledOnce()
    } finally {
      finish()
      await f.documents.dispose()
    }
  }
)

it('finishes a background contributed text fallback after newer foreground navigation without stealing selection or focus', async () => {
  const f = routingFixture()
  const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
  const opening = vi.fn(async (request: FileOpenRequest, host: FileOpenerHost) => {
    await gate
    await host.openText(request.path, { preview: false })
  })
  const restoreEditors = replaceEditors([
    openingEditor(
      'background-text-fallback',
      {
        label: 'Text',
        opensByDefault: ({ path }) => path.endsWith('.probe'),
        open: opening
      },
      async () => ({})
    )
  ])
  try {
    const anchor = f.documents.open({ path: 'anchor.txt', content: 'anchor', preview: false }).tab
    const target = f.documents.focusedGroupId()
    const foregroundPane = f.documents.createGroupBeside(target, 'after')!
    f.documents.focusGroup(target)
    const background = f.openers.openExplorerFileInGroup(
      'background.probe',
      target,
      () => true,
      undefined,
      { activate: false }
    )
    await vi.waitFor(() => expect(opening).toHaveBeenCalledOnce())
    await f.openers.openExplorerFile('foreground.txt', { targetGroupId: foregroundPane })
    const foreground = f.documents.activeTab()!
    expect(foreground.path).toBe('foreground.txt')
    finish()
    const id = await background
    expect(id).toBeTruthy()
    expect(f.documents.groupStore.getGroup(target)?.tabIds).toContain(id)
    expect(f.documents.groupStore.getTab(id!)?.path).toBe('background.probe')
    expect(f.documents.groupStore.getGroup(target)?.activeTabId).toBe(anchor.id)
    expect(f.documents.focusedGroupId()).toBe(foregroundPane)
    expect(f.documents.activeTab()?.id).toBe(foreground.id)
    expect(f.focusEditor).toHaveBeenCalledOnce()
  } finally {
    finish()
    restoreEditors()
    await f.documents.dispose()
  }
})

it('resolves cold editor choices without reading files and admits an explicit background variant after newer foreground navigation', async () => {
  const { promise: entered, resolve: enter } = Promise.withResolvers<void>()
  const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
  const typed = vi.fn(async (request: FileOpenRequest, host: FileOpenerHost) => {
    enter()
    await gate
    if (!request.isCurrent?.()) return
    host.placeEditor({ split: true })
    host.documents.openEditorTab(
      createFeatureCompositeProbe({
        path: 'RP/models/base.geo.json',
        memberSource: request.path,
        preview: false
      })
    )
  })
  const restoreEditors = replaceEditors([
    openingEditor(
      'typed',
      { label: 'Typed Studio', icon: 'box', open: typed },
      undefined,
      'feature-composite-probe'
    )
  ])
  const documents = createWorkspaceDocuments()
  const anchor = documents.open({ path: 'anchor.txt', content: 'anchor', preview: false }).tab
  const left = documents.focusedGroupId()
  const right = documents.createGroupBeside(left, 'after')!
  documents.focusGroup(right)
  const front = documents.open({ path: 'right.txt', content: 'right', preview: false }).tab
  const project = createTestProjectWorkspace({
    fs: {
      readText: vi.fn(async () => 'foreground source'),
      readBytes: vi.fn(async () => new Uint8Array())
    }
  })
  const openers = fileOpeners(project, documents)
  try {
    for (let index = 0; index < 100; index++)
      expect(openers.fileEditorChoices(`BP/file-${index}.probe`)).toEqual([
        {
          id: 'typed',
          label: 'Typed Studio',
          icon: 'box',
          editorKind: 'feature-composite-probe'
        }
      ])
    expect(project.projectNow().fs.readText).not.toHaveBeenCalled()
    const opening = openers.openExplorerFileInGroup('BP/asset.probe', left, () => true, [], {
      activate: false,
      editorType: 'typed'
    })
    await entered
    await openers.openExplorerFile('new.txt', {
      forceText: true,
      preview: false
    })
    const selected = documents.activeTab()?.id
    expect(selected).not.toBe(front.id)
    finish()
    const id = await opening
    expect(id).toBeTruthy()
    expect(typed.mock.calls[0]?.[0]).toMatchObject({
      intent: 'explicit',
      reuseAcrossGroups: false,
      path: 'BP/asset.probe'
    })
    expect(documents.groupStore.getGroup(left)?.activeTabId).toBe(anchor.id)
    expect(documents.focusedGroupId()).toBe(right)
    expect(documents.activeTab()?.id).toBe(selected)
    expect(documents.groups()).toHaveLength(2)
    expect(documents.groupStore.getGroup(left)?.tabIds).toContain(id)
  } finally {
    finish()
    restoreEditors()
    await documents.dispose()
  }
})

it('rejects unsupported explicit group editors and preserves a separate text view when a composite already represents its source', async () => {
  const unsupported = vi.fn()
  const restoreEditors = replaceEditors([
    openingEditor('picker-unsupported', {
      id: 'unsupported',
      actionId: 'unsupported.open',
      label: 'Unsupported',
      icon: 'box',
      supports: () => false,
      open: unsupported
    })
  ])
  const documents = createWorkspaceDocuments()
  const studio = documents.openEditorTab(
    createFeatureCompositeProbe({ path: 'base.json', memberSource: 'member.json', preview: false })
  ).tab
  const pane = documents.focusedGroupId()
  const project = createTestProjectWorkspace({
    fs: { readText: vi.fn(async () => '{}'), readBytes: vi.fn(async () => new Uint8Array()) }
  })
  const openers = fileOpeners(project, documents)
  try {
    expect(
      await openers.openExplorerFileInGroup('member.json', pane, () => true, undefined, {
        activate: false,
        editorType: 'unsupported'
      })
    ).toBeNull()
    expect(unsupported).not.toHaveBeenCalled()
    const id = await openers.openExplorerFileInGroup('member.json', pane, () => true, undefined, {
      activate: false,
      editorType: 'text'
    })
    expect(documents.tabs().find(tab => tab.id === id)).toMatchObject({
      kind: 'file',
      path: 'member.json'
    })
    expect(id).not.toBe(studio.id)
    expect(documents.groupStore.getGroup(pane)?.activeTabId).toBe(studio.id)
  } finally {
    restoreEditors()
    await documents.dispose()
  }
})

it('returns an activation-only contributed view without substituting an unsupported existing editor', async () => {
  const documents = createWorkspaceDocuments()
  const studio = documents.openEditorTab(
    createFeatureCompositeProbe({ path: 'model.json', memberSource: 'clip.probe', preview: false })
  ).tab
  const paneId = documents.focusedGroupId()
  const text = documents.open({ path: 'clip.probe', content: 'clip', preview: false }).tab
  const open = vi.fn(async (_request: FileOpenRequest, host: FileOpenerHost) => {
    host.documents.setActiveTab(paneId, studio.id)
  })
  const restoreEditors = replaceEditors([
    openingEditor(
      'activation-only',
      { label: 'Studio', icon: 'box', open },
      undefined,
      'feature-composite-probe'
    )
  ])
  const project = createTestProjectWorkspace({ fs: { readText: vi.fn() } })
  const openers = fileOpeners(project, documents)
  try {
    expect(
      await openers.openExplorerFileInGroup('clip.probe', paneId, undefined, undefined, {
        editorType: 'activation-only'
      })
    ).toBe(studio.id)
    expect(documents.tabs()).toHaveLength(2)
    expect(documents.activeTab()?.id).toBe(studio.id)
    open.mockImplementation(async (_request, host) => {
      host.documents.setActiveTab(paneId, text.id)
    })
    expect(
      await openers.openExplorerFileInGroup('clip.probe', paneId, undefined, undefined, {
        editorType: 'activation-only'
      })
    ).toBeNull()
  } finally {
    restoreEditors()
    await documents.dispose()
  }
})

it('returns admitted views while a feature group is waiting to reveal its tabs', async () => {
  const f = routingFixture()
  const pane = f.documents.groupStore.getFocusedGroupId()
  const reveal = f.documents.groupStore.deferNewTabPresentation(pane, () => true)
  try {
    const id = await f.openers.openExplorerFileInGroup('member.txt', pane, () => true, [], {
      activate: false
    })
    expect(id).toBeTruthy()
    expect(f.documents.groupStore.getTab(id!)?.path).toBe('member.txt')
    await whenSettled()
    expect(f.documents.tabs()).toHaveLength(0)
    expect(f.documents.activeTab()).toBeNull()
    reveal()
    await whenSettled()
    expect(f.documents.tabs()).toHaveLength(1)
  } finally {
    reveal()
    await f.documents.dispose()
  }
})

it('restores cross-file source positions through canonical navigation without duplicating views', async () => {
  const f = routingFixture()
  try {
    const first = f.documents.open({
      path: 'a.txt',
      content: 'first\nsecond line',
      preview: false
    }).tab
    f.documents.tabState.set(first.id, {
      textSelection: { ranges: [{ anchor: 9, head: 9 }], main: 0 }
    })
    await f.openers.openFileLocation('b.txt', 4, 2)
    expect(f.openers.navigation.canGo(-1)).toBe(true)
    const count = f.documents.groupStore.listTabs().length
    expect(await f.openers.navigation.go(-1)).toBe(true)
    expect(f.documents.groupStore.getActiveTab()?.path).toBe('a.txt')
    expect(f.revealPath).toHaveBeenLastCalledWith('a.txt', 2, 4, first.id, expect.any(Function))
    expect(await f.openers.navigation.go(1)).toBe(true)
    expect(f.revealPath).toHaveBeenLastCalledWith(
      'b.txt',
      4,
      2,
      f.documents.groupStore.getActiveTab()?.id,
      expect.any(Function)
    )
    expect(f.documents.groupStore.listTabs()).toHaveLength(count)
    f.project.select({ id: 'replacement', fs: { readText: f.readText, readBytes: f.readBytes } })
    expect(f.openers.navigation.canGo(-1)).toBe(false)
  } finally {
    await f.documents.dispose()
  }
})

it('records tab selection and the retained position of an existing file', async () => {
  const f = routingFixture()
  try {
    const a = f.documents.open({ path: 'a.txt', content: 'first\nsecond', preview: false }).tab
    const b = f.documents.open({ path: 'b.txt', content: 'first\nsecond', preview: false }).tab
    f.documents.tabState.set(b.id, { textSelection: { ranges: [{ anchor: 8, head: 8 }], main: 0 } })
    f.openers.selectTab(() => f.documents.setActiveTab(f.documents.focusedGroupId(), a.id))
    expect(await f.openers.navigation.go(-1)).toBe(true)
    expect(f.revealPath).toHaveBeenLastCalledWith('b.txt', 2, 3, b.id, expect.any(Function))
    await f.openers.openExplorerFile('a.txt', { preview: false })
    await f.openers.openExplorerFile('b.txt', { preview: false })
    expect(await f.openers.navigation.go(-1)).toBe(true)
    expect(await f.openers.navigation.go(1)).toBe(true)
    expect(f.revealPath).toHaveBeenLastCalledWith('b.txt', 2, 3, b.id, expect.any(Function))
  } finally {
    await f.documents.dispose()
  }
})

it('goes back to the focused tab after selecting another tab in a different group', async () => {
  const f = routingFixture()
  try {
    const { documents } = f
    const open = (path: string) => documents.open({ path, content: '', preview: false }).tab
    const a = open('a.txt')
    open('b.txt')
    const left = documents.focusedGroupId()
    documents.createGroupBeside(left, 'after')
    const c = open('c.txt')
    f.openers.selectTab(() => documents.setActiveTab(left, a.id))
    expect(documents.groupStore.getActiveTab()).toBe(a)
    expect(await f.openers.navigation.go(-1)).toBe(true)
    expect(documents.groupStore.getActiveTab()).toBe(c)
  } finally {
    await f.documents.dispose()
  }
})

it('restores the exact view when the same file is open in two groups', async () => {
  const f = routingFixture()
  try {
    const first = f.documents.open({
      path: 'same.txt',
      content: 'first\nsecond',
      preview: false
    }).tab
    const left = f.documents.focusedGroupId()
    const right = f.documents.createGroupBeside(left, 'after')!
    await f.openers.openExplorerFile('same.txt', {
      targetGroupId: right,
      reuseExisting: false,
      preview: false
    })
    const second = f.documents.groupStore.getActiveTab()!
    expect(second.id).not.toBe(first.id)
    f.documents.tabState.set(first.id, { textSelection: { ranges: [{ head: 2 }], main: 0 } })
    f.documents.tabState.set(second.id, { textSelection: { ranges: [{ head: 8 }], main: 0 } })
    f.openers.selectTab(() => f.documents.focusGroup(left))
    expect(await f.openers.navigation.go(-1)).toBe(true)
    expect(f.documents.focusedGroupId()).toBe(right)
    expect(f.revealPath).toHaveBeenLastCalledWith('same.txt', 2, 3, second.id, expect.any(Function))
    expect(await f.openers.navigation.go(1)).toBe(true)
    expect(f.documents.focusedGroupId()).toBe(left)
    expect(f.revealPath).toHaveBeenLastCalledWith('same.txt', 1, 3, first.id, expect.any(Function))
  } finally {
    await f.documents.dispose()
  }
})

it('restores members without breaking their authored tab group', async () => {
  const f = routingFixture()
  try {
    const first = f.documents.open({ path: 'first.txt', content: 'first', preview: false }).tab
    const second = f.documents.open({ path: 'second.txt', content: 'second', preview: false }).tab
    expect(f.documents.tabGroups.merge(first.id, second.id)).toBe(true)
    const group = f.documents.tabGroups.groupForTab(first.id)!
    f.documents.setActiveTab(f.documents.focusedGroupId(), second.id)
    f.openers.selectTab(() => {
      expect(f.documents.tabGroups.activateMember(second.id, first.id)).toBe(true)
    })
    expect(await f.openers.navigation.go(-1)).toBe(true)
    expect(f.documents.activeTab()?.id).toBe(second.id)
    expect(await f.openers.navigation.go(1)).toBe(true)
    expect(f.documents.activeTab()?.id).toBe(first.id)
    expect(f.documents.tabGroups.groupForTab(first.id)?.id).toBe(group.id)
    expect(f.documents.tabGroups.groupForTab(second.id)?.id).toBe(group.id)
  } finally {
    await f.documents.dispose()
  }
})

it.each(['new', 'open'] as const)(
  'previews a %s file without moving focus, and pinning it focuses the editor',
  async state => {
    const f = routingFixture()
    try {
      if (state === 'open')
        f.documents.open({ path: 'a.txt', content: 'a', preview: false, activate: false })
      const preview = f.openers.openExplorerFile('a.txt', { preview: true, preserveFocus: true })
      expect(f.openers.preservesFocus()).toBe(true)
      await preview
      expect(f.documents.activeTab()?.path).toBe('a.txt')
      expect(f.focusEditor).not.toHaveBeenCalled()
      expect(f.openers.preservesFocus()).toBe(false)
      await f.openers.openExplorerFile('a.txt', { preview: false })
      expect(f.focusEditor).toHaveBeenCalledOnce()
    } finally {
      await f.documents.dispose()
    }
  }
)

it('stops preserving focus once a later open or tab choice supersedes the preview', async () => {
  const f = routingFixture()
  try {
    const first = f.openers.openExplorerFile('a.txt', { preserveFocus: true })
    const second = f.openers.openExplorerFile('b.txt', { preview: false })
    expect(f.openers.preservesFocus()).toBe(false)
    await Promise.all([first, second])
    expect(f.focusEditor).toHaveBeenCalledOnce()
    const third = f.openers.openExplorerFile('c.txt', { preserveFocus: true })
    f.openers.selectTab(() => {})
    expect(f.openers.preservesFocus()).toBe(false)
    await third
  } finally {
    await f.documents.dispose()
  }
})

it.each(['new', 'open'] as const)(
  'leaves the focus where the user went while a %s file was read',
  async state => {
    const f = routingFixture()
    user.place = 'tab'
    try {
      if (state === 'open')
        f.documents.open({ path: 'a.txt', content: 'a', preview: false, activate: false })
      const opening = f.openers.openExplorerFile('a.txt', { preview: false })
      expect(f.openers.preservesFocus()).toBe(false)
      user.place = 'palette'
      f.openers.selectTab(() => {}, 'focus')
      expect(f.openers.preservesFocus()).toBe(true)
      await opening
      expect(f.documents.activeTab()?.path).toBe('a.txt')
      expect(f.focusEditor).not.toHaveBeenCalled()
      // Afterwards nothing is held any more, so choosing a tab takes the focus as always.
      expect(f.openers.preservesFocus()).toBe(false)
    } finally {
      await f.documents.dispose()
    }
  }
)

it.each([true, false])(
  'jumps to a line, and takes the focus if the user stayed: %s',
  async stays => {
    const f = routingFixture()
    user.place = 'problems'
    try {
      const jump = f.openers.openFileLocation('a.txt', 4, 2)
      if (!stays) user.place = 'palette'
      expect(await jump).toBe(true)
      expect(f.revealPath).toHaveBeenCalledOnce()
      expect(f.revealPath.mock.calls[0]!.slice(0, 3)).toEqual(['a.txt', 4, 2])
      expect(f.focusEditor.mock.calls.length > 0).toBe(stays)
    } finally {
      await f.documents.dispose()
    }
  }
)

it.each(['renamed', 'deleted'])('opens no file that is %s meanwhile', async how => {
  const f = routingFixture()
  try {
    const read = Promise.withResolvers<string>()
    f.readText.mockReturnValueOnce(read.promise)
    const pending = f.openers.openExplorerFile('folder/a.txt', { preview: false })
    await vi.waitFor(() => expect(f.readText).toHaveBeenCalled())
    if (how === 'renamed') f.documents.remapPath('folder', 'other')
    else f.documents.closeDeleted('folder')
    read.resolve('old')
    await pending
    expect(f.documents.tabs()).toEqual([])
    await f.openers.openExplorerFile('folder/a.txt', { preview: false })
    expect(f.documents.tabs()).toHaveLength(1)
  } finally {
    await f.documents.dispose()
  }
})

it('keeps the tab chosen while another file was opening', async () => {
  const f = routingFixture()
  try {
    const chosen = f.documents.open({ path: 'a.txt', content: 'a', preview: false }).tab
    f.documents.open({ path: 'b.txt', content: 'b', preview: false })
    const pending = f.openers.openExplorerFile('c.txt', { preview: false })
    f.openers.selectTab(() => f.documents.setActiveTab(f.documents.focusedGroupId(), chosen.id))
    await pending
    expect(f.documents.activeTab()?.path).toBe('a.txt')
    expect(f.focusEditor).not.toHaveBeenCalled()
  } finally {
    await f.documents.dispose()
  }
})

it('gives the focus only to the newest of two files that open at once', async () => {
  const f = routingFixture()
  try {
    const first = f.openers.openExplorerFile('a.txt', { preview: false })
    // The user goes on and opens another one from there: the first no longer counts.
    user.place = 'explorer'
    const second = f.openers.openExplorerFile('b.txt', { preview: false })
    expect(f.openers.preservesFocus()).toBe(false)
    await Promise.all([first, second])
    expect(f.documents.activeTab()?.path).toBe('b.txt')
    expect(f.focusEditor).toHaveBeenCalledOnce()
  } finally {
    await f.documents.dispose()
  }
})

it('preserves focus while an extension opens the previewed file', async () => {
  const f = routingFixture()
  let finish!: (opened: boolean) => void
  const unbind = bindUiFileContributions({
    defaultFileOpener: () => ({ id: 'extension.test' }),
    openFile: () => new Promise<boolean>(resolve => (finish = resolve))
  } as never)
  try {
    const preview = f.openers.openExplorerFile('a.txt', { preserveFocus: true })
    expect(f.openers.preservesFocus()).toBe(true)
    finish(true)
    await preview
    expect(f.openers.preservesFocus()).toBe(false)
    const superseded = f.openers.openExplorerFile('a.txt', { preserveFocus: true })
    const finishFirst = finish
    const pinned = f.openers.openExplorerFile('a.txt', { preview: false })
    expect(f.openers.preservesFocus()).toBe(false)
    finishFirst(true)
    finish(true)
    await Promise.all([superseded, pinned])
  } finally {
    unbind()
    await f.documents.dispose()
  }
})

it.each(['a.txt', 'b.txt'])(
  'opens a definition in a persistent view without replacing the preview source (%s)',
  async path => {
    const f = routingFixture()
    try {
      const first = f.documents.open({ path: 'a.txt', content: 'abc', preview: true }).tab
      await f.openers.openFileLocation(path, 1, 2, undefined, { inTab: true })
      const target = f.documents.groupStore.getActiveTab()!
      expect(target.id).not.toBe(first.id)
      expect(target.preview).toBe(false)
      expect(f.documents.groupStore.getTab(first.id)).toBeDefined()
      expect(f.revealPath).toHaveBeenCalledWith(path, 1, 2, target.id, expect.any(Function))
    } finally {
      await f.documents.dispose()
    }
  }
)

it.each([
  ['text', undefined],
  ['a contributed editor', 'form-test']
] as const)(
  'reads an unrecognised file once for its type and for %s',
  async (_name, editorType) => {
    const { known, resolve } = fileTypes
    const gate = Promise.withResolvers<void>()
    const asked: (string | undefined)[] = []
    fileTypes.known = () => undefined
    fileTypes.resolve = async (_path, source) => {
      asked.push(source)
      if (source === undefined) await gate.promise
      return source === undefined ? null : 'probe'
    }
    const opened = vi.fn(async (request: FileOpenRequest) => void (await request.readText!()))
    const restoreEditors = replaceEditors([
      openingEditor('form-test', { label: 'Test', readsText: true, open: opened })
    ])
    const f = routingFixture()
    f.readText.mockResolvedValue('{"a":1}')
    try {
      const opening = editorType
        ? f.openers.openWith(editorType, 'BP/unknown.json')
        : f.openers.openExplorerFile('BP/unknown.json')
      // Both have started before either has an answer.
      await vi.waitFor(() => expect(asked).toEqual([undefined]))
      expect(f.readText).toHaveBeenCalledTimes(1)
      gate.resolve()
      await opening
      expect(asked).toEqual([undefined, '{"a":1}'])
      expect(f.readText).toHaveBeenCalledTimes(1)
      if (editorType) expect(opened).toHaveBeenCalledOnce()
      else expect(f.documents.getResource('BP/unknown.json')?.source.value).toBe('{"a":1}')
    } finally {
      Object.assign(fileTypes, { known, resolve })
      restoreEditors()
      await f.documents.dispose()
    }
  }
)

it('leaves the text to an editor that loads the file by itself', async () => {
  const open = vi.fn()
  const restoreEditors = replaceEditors([
    openingEditor('own-test', { label: 'Test', opensByDefault: () => true, open })
  ])
  const f = routingFixture()
  try {
    await f.openers.openExplorerFile('BP/known.js')
    expect(open).toHaveBeenCalledOnce()
    expect(f.readText).not.toHaveBeenCalled()
  } finally {
    restoreEditors()
    await f.documents.dispose()
  }
})

it('reports a file that cannot be read once', async () => {
  toastAdd.mockClear()
  const f = routingFixture()
  f.readText.mockRejectedValue(new Error('gone'))
  try {
    await f.openers.openExplorerFile('BP/gone.txt')
    expect(toastAdd).toHaveBeenCalledOnce()
    expect(f.documents.resources.documents()).toEqual([])
  } finally {
    await f.documents.dispose()
  }
})

it('offers and opens jigsaw previews under the configured behavior pack', async () => {
  const documents = createWorkspaceDocuments()
  const project = createTestProjectWorkspace({
    id: 'custom-root',
    fs: { readText: async () => '{}' }
  })
  const openers = fileOpeners(project, documents, { structureRoot: () => 'packs/main' })
  const path = 'packs/main/worldgen/structures/foo.json'
  try {
    await openers.openExplorerFile(path)
    expect(documents.groupStore.getActiveTab()).toMatchObject({
      kind: 'structure',
      mode: 'preview',
      path
    })
    expect(openers.fileEditorChoices(path).map(choice => choice.id)).toContain('structure-preview')
    expect(
      openers.fileEditorChoices('BP/worldgen/structures/foo.json').map(choice => choice.id)
    ).not.toContain('structure-preview')
  } finally {
    await documents.dispose()
  }
})

it('keeps the recent files of projects with the same location apart, and forgets a missing one', async () => {
  const stored = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key)
  })
  const documents = createWorkspaceDocuments()
  const fs = { readText: vi.fn(() => Promise.reject(new Error('missing'))) }
  const project = createTestProjectWorkspace(
    { id: 'first', locationKey: 'fsa:pack', fs },
    documents
  )
  try {
    documents.recentFiles.add('BP/kept.txt')
    documents.recentFiles.add('BP/gone.txt')
    project.select(() => ({ id: 'second', locationKey: 'fsa:pack', fs }))
    await whenSettled()
    expect(documents.recentFiles.paths()).toEqual([])
    project.select(() => ({ id: 'first', locationKey: 'fsa:pack', fs }))
    await whenSettled()
    await fileOpeners(project, documents).openExplorerFile('BP/gone.txt', { forceText: true })
    await whenSettled()
    expect(documents.recentFiles.paths()).toEqual(['BP/kept.txt'])
  } finally {
    await documents.dispose()
    vi.unstubAllGlobals()
  }
})
