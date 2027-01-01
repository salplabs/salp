import { createProjectLifetime } from '~/utils/projectOperation'
import { taskProgress } from '~/shared/taskProgress'
import { whenSettled } from '~/runtime/settled'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createLifetime } from '~/runtime/owner'
import { createSignal, flush, OBSERVE } from '@solidjs/signals'

import { describe, expect, it, vi } from 'vite-plus/test'
import {
  requestDocumentSymbols,
  requestWorkspaceSymbols,
  createProjectSearch,
  downloadBytes,
  exportProject,
  importProjectMcaddon,
  parseIdeProjectConfig,
  type SearchDocument
} from '@salplabs/ide-runtime/browser'
import { resolveWebProjectDirectoryHandle } from '@salplabs/ide-runtime/browser/hub'
import type { ExportFormat } from '@salplabs/ide-runtime/protocol'
import { createDocumentServices } from '../../test/documentServices'
import { useProjectConfig } from './useProjectConfig'
import { useExportStatus } from './useExportStatus'
import { useIdeProjectCommands } from './useIdeProjectCommands'
import { pickBrowserFile } from '~/utils/pickBrowserFile'
import { useSidebarRequests } from './useSidebarRequests'
import { useIdeSidebarHost } from './useIdeSidebarHost'
import { createSearch } from '../../solid/runtime/panels/search'
import { createIdeDocuments } from './useIdeDocuments'
import { createToastQueue } from './useToast'
import { createNotifications } from '../../solid/runtime/notifications'

vi.mock('@salplabs/ide-runtime/browser', () => ({
  requestDocumentSymbols: vi.fn(async () => []),
  requestWorkspaceSymbols: vi.fn(async () => []),
  createProjectSearch: vi.fn(),
  downloadBytes: vi.fn(),
  exportProject: vi.fn(),
  importProjectMcaddon: vi.fn(),
  parseIdeProjectConfig: vi.fn(async (source: string) => JSON.parse(source))
}))
vi.mock('@salplabs/ide-runtime/browser/hub', () => ({
  resolveWebProjectDirectoryHandle: vi.fn()
}))
vi.mock('~/utils/pickBrowserFile', () => ({ pickBrowserFile: vi.fn() }))

const ALLOCATION = {
  identity: { channel: 'release-authority', version: [1, 0, 1] as [number, number, number] },
  authority: 'authority',
  label: 'release',
  project: 'project',
  authoredVersion: [1, 0, 0] as [number, number, number],
  sequence: 1,
  sourceDigest: 'hash'
}
function exported(bytes: Uint8Array, format: ExportFormat = 'mcaddon', name = `demo.${format}`) {
  return {
    archives: [{ name, bytes }],
    report: { archives: [], packs: [], largest: [], warnings: [] },
    format,
    version: ALLOCATION.identity.version,
    allocation: ALLOCATION
  }
}

function deferExport(
  setFinish: (finish: (bytes: Uint8Array) => void) => void,
  format: ExportFormat = 'mcaddon'
) {
  vi.mocked(exportProject).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        setFinish(bytes => resolve([exported(bytes, format)]))
      })
  )
}

function setup() {
  const documents = createIdeDocuments()
  const readText = vi.fn(async () => '{"old":true}')
  const writeText = vi.fn(async () => {})
  const publishOverlay = vi.fn()
  documents.resources.bindServices({ readExternalText: readText, publishOverlay })
  const opened = createTestProjectWorkspace({
    id: 'project',
    name: 'demo',
    origin: 'native',
    locationKey: '/tmp/demo',
    fs: { readText, writeText },
    session: { applyChanges: vi.fn(async () => {}) }
  })
  const search = {
    planReplace: vi.fn(async (_query: unknown, replacement: string, docs: SearchDocument[]) =>
      docs.map(doc => ({
        path: doc.path,
        before: doc.source,
        after: doc.source.replaceAll('old', replacement),
        replacements: 1
      }))
    ),
    dispose: vi.fn(async () => {}),
    find: vi.fn(async () => [])
  }
  vi.mocked(createProjectSearch).mockResolvedValue(search)
  const [connection, setConnection] = createSignal<{ toFileUri: (path: string) => string } | null>(
    null
  )
  const [activeFilePath, setActiveFilePath] = createSignal<string | null>(null)
  const [commandBarOpen, setCommandBarOpen] = createSignal(false)
  const listProjectFiles = vi.fn(async () => [] as string[])
  const beforeExport = vi.fn(async () => {
    await documents.controller.waitForWrites()
  })
  const toast = { add: vi.fn() }
  vi.mocked(exportProject)
    .mockReset()
    .mockImplementation(async options => {
      const format = options.format ?? 'mcaddon'
      const bytes = {
        mcaddon: [1, 2, 3],
        mcpack: [1, 2, 3],
        mctemplate: [4, 5, 6],
        mcworld: [7, 8, 9]
      }
      return [exported(new Uint8Array(bytes[format]), format)]
    })
  vi.mocked(downloadBytes).mockReset()
  const scope = createLifetime()
  const lifetime = createProjectLifetime(opened as never, documents)
  const config = scope.run(() => useProjectConfig({ workspace: opened as never, lifetime }))
  const commands = scope.run(() =>
    useIdeProjectCommands({
      workspace: {
        ...opened,
        buildMode: () => 'debug',
        buildProfile: () => 'dev'
      } as never,
      lifetime,
      documents,
      languageService: { connection } as never,
      buildProfiles: config.buildProfiles,
      editor: () => null,
      toast,
      commandBarOpen,
      listProjectFiles,
      activeFilePath,
      markProjectIndexDirty: vi.fn(),
      openExplorerFile: vi.fn(),
      beforeExport,
      exportSourceRevision: () => documents.controller.storageRevision,
      exportStatus: useExportStatus({ scope: () => 'dev', resources: documents.resources })
    })
  )!
  return {
    documents,
    commands,
    config,
    readText,
    writeText,
    search,
    scope,
    opened,
    connection,
    setConnection,
    setActiveFilePath,
    setCommandBarOpen,
    listProjectFiles,
    beforeExport,
    toast
  }
}

const query = { pattern: 'old', caseSensitive: false, regex: false }

describe('saved-content project export', () => {
  it('shows canonical export progress and removes it on success or owner retirement', async () => {
    const f = setup(),
      queue = createToastQueue()
    const toast = f.toast as typeof f.toast & { remove?: typeof queue.remove }
    toast.add.mockImplementation(queue.add)
    toast.remove = queue.remove
    try {
      let resolve!: (bytes: Uint8Array) => void
      deferExport(done => (resolve = done))
      const pending = f.commands.exportPackAction('mcaddon')
      await vi.waitFor(() => expect(exportProject).toHaveBeenCalledOnce())
      await vi.waitFor(() => {
        flush()
        expect(taskProgress.tasks().find(task => task.label === 'Export .mcaddon')).toMatchObject({
          detail: 'Building saved files and packaging'
        })
      })
      expect(queue.snapshot().some(notice => notice.title === 'Preparing export…')).toBe(false)
      resolve(new Uint8Array([1]))
      await pending
      flush()
      expect(taskProgress.tasks().some(task => task.label === 'Export .mcaddon')).toBe(false)
      expect(queue.snapshot().some(notice => notice.color === 'success')).toBe(true)
      queue.clear()
      vi.mocked(exportProject).mockClear()
      deferExport(done => (resolve = done))
      const retired = f.commands.exportPackAction('mcaddon')
      await vi.waitFor(() => expect(exportProject).toHaveBeenCalledOnce())
      f.scope.dispose()
      flush()
      expect(taskProgress.tasks().some(task => task.label === 'Export .mcaddon')).toBe(false)
      expect(queue.snapshot()).toEqual([])
      resolve(new Uint8Array([2]))
      await retired
      expect(queue.snapshot()).toEqual([])
    } finally {
      f.scope.dispose()
    }
  })
  it('exposes the allocated version and re-downloads retained bytes without consuming another export', async () => {
    const f = setup()
    vi.mocked(exportProject).mockImplementationOnce(async () => [
      {
        ...exported(new Uint8Array([8, 9])),
        version: [1, 0, 8],
        allocation: {
          ...ALLOCATION,
          identity: { channel: 'local-authority', version: [1, 0, 8] },
          sequence: 8
        }
      }
    ])
    try {
      await f.commands.exportPackAction('mcaddon')
      const notice = vi
        .mocked(f.toast.add)
        .mock.calls.find(([notice]) => notice.color === 'success')![0] as {
        description: string
        actions: Array<{ label: string; onClick(): void }>
      }
      expect(notice.description).toBe(
        'Version 1.0.8, 2 B. Open the file to import it into Minecraft.'
      )
      notice.actions.find(action => action.label === 'Download again')!.onClick()
      expect(exportProject).toHaveBeenCalledOnce()
      expect(downloadBytes).toHaveBeenCalledTimes(2)
      expect(vi.mocked(downloadBytes).mock.calls[0]).toEqual(vi.mocked(downloadBytes).mock.calls[1])
      f.scope.dispose()
      const notices = f.toast.add.mock.calls.length
      notice.actions[0]!.onClick()
      expect(downloadBytes).toHaveBeenCalledTimes(2)
      expect(f.toast.add).toHaveBeenCalledTimes(notices)
    } finally {
      f.scope.dispose()
    }
  })
  it('retires retained artifact actions synchronously when the project switches', async () => {
    const f = setup()
    try {
      await f.commands.exportPackAction('mcaddon')
      const notice = f.toast.add.mock.calls.find(([notice]) => notice.color === 'success')![0] as {
        actions: Array<{ label: string; onClick(): void }>
      }
      const notices = f.toast.add.mock.calls.length
      f.opened.select(previous => ({ ...previous, id: 'another-project' }))
      notice.actions.find(action => action.label === 'Download again')!.onClick()
      expect(downloadBytes).toHaveBeenCalledOnce()
      expect(f.toast.add).toHaveBeenCalledTimes(notices)
    } finally {
      f.scope.dispose()
    }
  })

  it('keeps the retained artifact accessible past timeout and repeated notification actions', async () => {
    const f = setup(),
      queue = createToastQueue()
    const toast = f.toast as typeof f.toast & { remove?: typeof queue.remove }
    toast.add.mockImplementation(queue.add)
    toast.remove = queue.remove
    vi.stubGlobal('MouseEvent', class extends Event {})
    const bridge = f.scope.run(() => createNotifications(queue, vi.fn()))!
    try {
      await f.commands.exportPackAction('mcaddon')
      await whenSettled()
      const result = queue.snapshot().find(notice => notice.color === 'success')!
      expect(result.duration).toBe(0)
      vi.useFakeTimers()
      vi.advanceTimersByTime(6000)
      expect(queue.snapshot().some(notice => notice.id === result.id)).toBe(true)
      bridge.action(result.id, '0:Download again')
      bridge.action(result.id, '0:Download again')
      expect(downloadBytes).toHaveBeenCalledTimes(3)
      expect(exportProject).toHaveBeenCalledOnce()
      expect(queue.snapshot().some(notice => notice.id === result.id)).toBe(true)
      f.opened.select(previous => ({ ...previous, id: 'another-project' }))
      expect(queue.snapshot()).toEqual([])
    } finally {
      f.scope.dispose()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it.each(['cancel', 'retired failure'] as const)(
    'keeps share delivery reusable and suppresses a %s after retirement',
    async mode => {
      const f = setup()
      let rejectShare!: (cause: Error) => void
      const share = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectShare = reject
          })
      )
      vi.stubGlobal('navigator', { share, canShare: () => true })
      vi.stubGlobal('MouseEvent', class extends Event {})
      try {
        await f.commands.exportPackAction('mcaddon')
        const notice = f.toast.add.mock.calls.find(
          ([notice]) => notice.color === 'success'
        )![0] as { actions: Array<{ label: string; onClick(event: MouseEvent): Promise<void> }> }
        const event = new MouseEvent('click', { cancelable: true })
        const pending = notice.actions
          .find(action => action.label === 'Share / open with…')!
          .onClick(event)
        expect(event.defaultPrevented).toBe(true)
        expect(share).toHaveBeenCalledOnce()
        const notices = f.toast.add.mock.calls.length
        if (mode === 'retired failure')
          f.opened.select(previous => ({ ...previous, id: 'another-project' }))
        rejectShare(
          mode === 'cancel'
            ? new DOMException('Cancelled', 'AbortError')
            : new Error('Share target failed')
        )
        await pending
        expect(f.toast.add).toHaveBeenCalledTimes(notices)
        expect(exportProject).toHaveBeenCalledOnce()
      } finally {
        f.scope.dispose()
        vi.unstubAllGlobals()
      }
    }
  )

  it('makes every export a profile lists and delivers them together', async () => {
    const f = setup()
    const beta = {
      name: 'beta',
      mode: 'production',
      targets: [],
      preview: false,
      configured: true,
      exports: [{ format: 'mcaddon' }, { format: 'mcaddon', packs: ['resourcePack'] }],
      server: {}
    }
    f.readText.mockResolvedValue(JSON.stringify({ profiles: [beta] }))
    vi.mocked(exportProject).mockImplementation(async () =>
      [0, 1].map(item => ({
        ...exported(new Uint8Array([item]), 'mcaddon'),
        report: {
          archives: [],
          packs: [],
          largest: [],
          warnings: item === 1 ? ['`RP/big.png` is 5.0 MiB.'] : []
        }
      }))
    )
    try {
      await f.config.refreshProjectContext()
      await f.commands.exportProfileAction('beta')
      // One request makes both.
      expect(vi.mocked(exportProject).mock.calls.map(([options]) => options)).toEqual([
        { rootPath: '/tmp/demo', directoryHandle: undefined, profile: 'beta' }
      ])
      // Both archives are named alike, so the second download gets a number.
      expect(vi.mocked(downloadBytes).mock.calls.map(([name]) => name)).toEqual([
        'demo.mcaddon',
        'demo-2.mcaddon'
      ])
      const notices = f.toast.add.mock.calls.map(([notice]) => notice)
      expect(notices).toContainEqual(
        expect.objectContaining({ title: 'Exported 2 archives', color: 'success' })
      )
      expect(notices).toContainEqual(
        expect.objectContaining({
          title: 'Large files in this export',
          description: '`RP/big.png` is 5.0 MiB.'
        })
      )
    } finally {
      f.scope.dispose()
    }
  })
  it('excludes unsaved text, config and binary overlays without saving sources', async () => {
    const f = setup()
    f.documents.openInBackground({ path: 'config.json', content: '{"namespace":"saved"}' })
    f.documents.openInBackground({ path: 'RP/a.json', content: '{"saved":true}' })
    const config = '{"namespace":"draft","packs":{"resourcePack":"custom/RP"}}'
    const source = '{"unsaved":true}'
    await f.documents.getResource('config.json')!.commit(config)
    await f.documents.getResource('RP/a.json')!.commit(source)
    f.documents.controller.sources.set('RP/textures/draft.png', new Uint8Array([9, 8, 7]))
    const flush = vi.spyOn(f.documents.getResource('RP/a.json')!, 'flush')
    try {
      await f.commands.exportPackAction('mcaddon')
      expect(exportProject).toHaveBeenCalledWith({
        rootPath: '/tmp/demo',
        directoryHandle: undefined,
        format: 'mcaddon'
      })
      expect(downloadBytes).toHaveBeenCalledWith('demo.mcaddon', new Uint8Array([1, 2, 3]))
      expect(f.writeText).not.toHaveBeenCalled()
      expect(flush).not.toHaveBeenCalled()
      expect(f.documents.getResource('config.json')!.dirty.value).toBe(true)
      expect(f.documents.getResource('RP/a.json')!.dirty.value).toBe(true)
      expect(f.commands.exportBusy()).toBe(false)
    } finally {
      f.scope.dispose()
    }
  })

  it('reports a failed build and never downloads an archive', async () => {
    const f = setup()
    vi.mocked(exportProject).mockRejectedValueOnce(
      new Error('Invalid config.json: missing pack root')
    )
    try {
      await f.commands.exportPackAction('mcaddon')
      expect(downloadBytes).not.toHaveBeenCalled()
      expect(f.toast.add).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Export failed',
          description: 'Invalid config.json: missing pack root',
          color: 'error'
        })
      )
      expect(f.commands.exportBusy()).toBe(false)
    } finally {
      f.scope.dispose()
    }
  })

  it('does not start export when pending storage work fails', async () => {
    const f = setup()
    f.beforeExport.mockRejectedValueOnce(new Error('Could not complete pending save'))
    try {
      await f.commands.exportPackAction('mcaddon')
      expect(exportProject).not.toHaveBeenCalled()
      expect(downloadBytes).not.toHaveBeenCalled()
      expect(f.toast.add).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'Could not complete pending save' })
      )
      expect(f.commands.exportBusy()).toBe(false)
    } finally {
      f.scope.dispose()
    }
  })

  it('discards an archive when the project switches during its build', async () => {
    const f = setup()
    let finish!: (bytes: Uint8Array) => void
    deferExport(done => (finish = done))
    const exporting = f.commands.exportPackAction('mcaddon')
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      f.opened.select(() => ({ ...f.opened.projectNow(), id: 'another-project' }))
      finish(new Uint8Array([10]))
      await exporting
      expect(downloadBytes).not.toHaveBeenCalled()
      expect(f.toast.add).not.toHaveBeenCalled()
      expect(f.commands.exportBusy()).toBe(false)
    } finally {
      f.scope.dispose()
    }
  })

  it('prevents repeated pack and world archive exports while an export is running', async () => {
    const f = setup()
    let finish!: (bytes: Uint8Array) => void
    deferExport(done => (finish = done))
    const exporting = f.commands.exportPackAction('mcaddon')
    try {
      await f.commands.exportPackAction('mcaddon')
      await f.commands.exportTemplateAction({
        name: 'Test world',
        path: 'worlds/test',
        location: 'project'
      })
      await f.commands.exportWorldAction({
        name: 'Test world',
        path: 'worlds/test',
        location: 'project'
      })
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      expect(exportProject).toHaveBeenCalledOnce()
      finish(new Uint8Array([10]))
      await exporting
      expect(downloadBytes).toHaveBeenCalledOnce()
      expect(f.commands.exportBusy()).toBe(false)
    } finally {
      f.scope.dispose()
    }
  })

  it('allows draft edits during a saved-content export without saving them', async () => {
    const f = setup()
    f.documents.openInBackground({ path: 'RP/a.json', content: '{"before":true}' })
    let finish!: (bytes: Uint8Array) => void
    deferExport(done => (finish = done))
    const exporting = f.commands.exportPackAction('mcaddon')
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      await f.documents.getResource('RP/a.json')!.commit('{"after":true}')
      finish(new Uint8Array([10]))
      await exporting
      expect(downloadBytes).toHaveBeenCalledWith('demo.mcaddon', new Uint8Array([10]))
      expect(f.writeText).not.toHaveBeenCalled()
      expect(f.documents.getResource('RP/a.json')!.dirty.value).toBe(true)
    } finally {
      f.scope.dispose()
    }
  })

  it('waits for pending saves before checking the saved revision for download', async () => {
    const f = setup()
    f.documents.openInBackground({ path: 'config.json', content: '{"namespace":"before"}' })
    f.beforeExport
      .mockImplementationOnce(async () => {
        await f.documents.controller.waitForWrites()
      })
      .mockImplementationOnce(async () => {
        await f.documents.controller.write('config.json', f.writeText)
        await f.documents.controller.waitForWrites()
      })
    try {
      await f.commands.exportPackAction('mcaddon')
      expect(exportProject).toHaveBeenCalledOnce()
      expect(downloadBytes).not.toHaveBeenCalled()
      expect(f.toast.add).toHaveBeenCalledWith(
        expect.objectContaining({ description: expect.stringContaining('changed during export') })
      )
    } finally {
      f.scope.dispose()
    }
  })

  it.each(['mctemplate', 'mcworld'] as const)(
    'allows unsaved binary changes during a %s export without including overlays',
    async format => {
      const f = setup()
      f.documents.controller.sources.set('RP/textures/draft.png', new Uint8Array([1]))
      let finish!: (bytes: Uint8Array) => void
      deferExport(done => (finish = done), format)
      const exportAction =
        format === 'mcworld' ? f.commands.exportWorldAction : f.commands.exportTemplateAction
      const exporting = exportAction({
        name: 'Test world',
        path: 'worlds/test',
        location: 'project'
      })
      try {
        await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
        f.documents.controller.sources.set('RP/textures/draft.png', new Uint8Array([2]))
        expect(vi.mocked(exportProject).mock.calls[0]![0]).not.toHaveProperty('changes')
        finish(new Uint8Array([10]))
        await exporting
        expect(downloadBytes).toHaveBeenCalledWith(
          `test-world-v1_0_1.${format}`,
          new Uint8Array([10])
        )
        expect(f.writeText).not.toHaveBeenCalled()
      } finally {
        f.scope.dispose()
      }
    }
  )

  it.each(['mctemplate', 'mcworld'] as const)(
    'builds a %s world archive from saved files using the same path as pack export',
    async format => {
      const f = setup()
      f.documents.openInBackground({ path: 'RP/a.json', content: '{"draft":true}', dirty: true })
      try {
        const exportAction =
          format === 'mcworld' ? f.commands.exportWorldAction : f.commands.exportTemplateAction
        await exportAction({ name: 'Test world', path: 'worlds/test', location: 'project' })
        expect(exportProject).toHaveBeenCalledWith({
          rootPath: '/tmp/demo',
          directoryHandle: undefined,
          format,
          worldPath: 'worlds/test'
        })
        expect(downloadBytes).toHaveBeenCalledWith(
          `test-world-v1_0_1.${format}`,
          new Uint8Array(format === 'mcworld' ? [7, 8, 9] : [4, 5, 6])
        )
        expect(f.writeText).not.toHaveBeenCalled()
      } finally {
        f.scope.dispose()
      }
    }
  )

  it('exports an installed world as mcworld with a safe filename', async () => {
    const f = setup()
    try {
      vi.mocked(exportProject).mockResolvedValueOnce([
        { ...exported(new Uint8Array([7, 8, 9]), 'mcworld'), label: 'dev' }
      ])
      await f.commands.exportWorldAction({
        name: 'World: Demo/Copy',
        path: '/com.mojang/minecraftWorlds/test',
        location: 'minecraft'
      })
      expect(exportProject).toHaveBeenCalledWith({
        rootPath: '/tmp/demo',
        directoryHandle: undefined,
        format: 'mcworld',
        worldPath: '/com.mojang/minecraftWorlds/test'
      })
      expect(downloadBytes).toHaveBeenCalledWith(
        'world-demo-copy-dev-v1_0_1.mcworld',
        new Uint8Array([7, 8, 9])
      )
    } finally {
      f.scope.dispose()
    }
  })

  it('keeps the name a profile’s fileName gives a world', async () => {
    const f = setup()
    const release = {
      name: 'release',
      mode: 'production',
      targets: [],
      preview: false,
      configured: true,
      exports: [{ format: 'mcworld', fileName: '[project]-[world]' }],
      server: {}
    }
    f.readText.mockResolvedValue(JSON.stringify({ profiles: [release] }))
    vi.mocked(exportProject).mockResolvedValueOnce([
      exported(new Uint8Array([1]), 'mcworld', 'Demo-Lobby.mcworld')
    ])
    try {
      await f.config.refreshProjectContext()
      await f.commands.exportWorldAction({
        name: 'Lobby',
        path: 'worlds/Lobby',
        location: 'project'
      })
      expect(vi.mocked(downloadBytes).mock.calls.map(([name]) => name)).toEqual([
        'Demo-Lobby.mcworld'
      ])
    } finally {
      f.scope.dispose()
    }
  })

  it('discards a mcworld archive when saved content changes during export', async () => {
    const f = setup()
    f.beforeExport
      .mockImplementationOnce(async () => {})
      .mockImplementationOnce(async () => {
        await f.documents.controller.write('config.json', f.writeText)
      })
    try {
      await f.commands.exportWorldAction({
        name: 'Test world',
        path: 'worlds/test',
        location: 'project'
      })
      expect(exportProject).toHaveBeenCalledOnce()
      expect(downloadBytes).not.toHaveBeenCalled()
      expect(f.toast.add).toHaveBeenCalledWith(
        expect.objectContaining({ description: expect.stringContaining('changed during export') })
      )
      expect(f.commands.exportBusy()).toBe(false)
    } finally {
      f.scope.dispose()
    }
  })

  it('waits for an admitted pack import before rebuilding saved files for export', async () => {
    const f = setup()
    vi.mocked(pickBrowserFile).mockResolvedValueOnce(new File([new Uint8Array(3)], 'pack.mcaddon'))
    let finish!: () => void
    vi.mocked(importProjectMcaddon).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = () => resolve([])
        })
    )
    try {
      const revision = f.documents.controller.storageRevision
      const importing = f.commands.importPackAction('mcaddon')
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      expect(f.documents.controller.storageRevision).toBeGreaterThan(revision)
      const exporting = f.commands.exportPackAction('mcaddon')
      expect(exportProject).not.toHaveBeenCalled()
      finish()
      await Promise.all([importing, exporting])
      expect(exportProject).toHaveBeenCalledOnce()
      expect(downloadBytes).toHaveBeenCalledOnce()
    } finally {
      f.scope.dispose()
      vi.unstubAllGlobals()
    }
  })

  it.each([false, true])(
    'drains an admitted import after retirement without publishing into the next project (failure: %s)',
    async fails => {
      const f = setup()
      vi.mocked(pickBrowserFile).mockResolvedValueOnce(
        new File([new Uint8Array(3)], 'pack.mcaddon')
      )
      const report = vi.spyOn(console, 'error').mockImplementation(() => {})
      let resolve!: () => void, reject!: (error: Error) => void
      const failure = new Error('Archive import failed on disk')
      vi.mocked(importProjectMcaddon).mockImplementationOnce(
        () =>
          new Promise((done, fail) => {
            resolve = () => done([])
            reject = fail
          })
      )
      try {
        let settled = false
        const importing = f.commands.importPackAction('mcaddon').then(() => {
          settled = true
        })
        await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
        await f.documents.clear()
        expect(settled).toBe(false)
        if (fails) reject(failure)
        else resolve()
        await importing
        expect(f.toast.add).not.toHaveBeenCalled()
        if (fails)
          expect(report).toHaveBeenCalledExactlyOnceWith(
            '[salp] Retired project import failed',
            failure
          )
        else expect(report).not.toHaveBeenCalled()
      } finally {
        report.mockRestore()
        f.scope.dispose()
        vi.unstubAllGlobals()
      }
    }
  )

  it('asks for an archive of the format and does nothing when the picker is cancelled', async () => {
    const f = setup()
    vi.mocked(pickBrowserFile).mockResolvedValueOnce(null)
    vi.mocked(importProjectMcaddon).mockClear()
    try {
      await f.commands.importPackAction('mcaddon')
      expect(pickBrowserFile).toHaveBeenLastCalledWith('.mcaddon,.zip')
      expect(importProjectMcaddon).not.toHaveBeenCalled()
      expect(f.toast.add).not.toHaveBeenCalled()
    } finally {
      f.scope.dispose()
    }
  })

  it('says when a release changed without a new version', async () => {
    const f = setup()
    vi.mocked(exportProject).mockImplementationOnce(async () => [
      { ...exported(new Uint8Array([1])), allocation: undefined, versionReused: true }
    ])
    try {
      await f.commands.exportPackAction('mcaddon')
      expect(f.toast.add).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Raise the version before you publish',
          description: expect.stringContaining('the last 1.0.1 export')
        })
      )
    } finally {
      f.scope.dispose()
    }
  })

  it('downloads one archive per pack for .mcpack', async () => {
    const f = setup()
    vi.mocked(exportProject).mockImplementationOnce(async () => [
      {
        archives: [
          { name: 'demo-behaviorPack.mcpack', bytes: new Uint8Array([1]) },
          { name: 'demo-resourcePack.mcpack', bytes: new Uint8Array([2]) }
        ],
        format: 'mcpack',
        report: { archives: [], packs: [], largest: [], warnings: [] },
        version: ALLOCATION.identity.version,
        allocation: ALLOCATION
      }
    ])
    try {
      await f.commands.exportPackAction('mcpack')
      expect(exportProject).toHaveBeenCalledWith(expect.objectContaining({ format: 'mcpack' }))
      expect(vi.mocked(downloadBytes).mock.calls).toEqual([
        ['demo-behaviorPack.mcpack', new Uint8Array([1])],
        ['demo-resourcePack.mcpack', new Uint8Array([2])]
      ])
      expect(f.toast.add).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Exported 2 .mcpack files', color: 'success' })
      )
    } finally {
      f.scope.dispose()
    }
  })

  it('exports the live session on the dev profile for Development Export', async () => {
    const f = setup()
    try {
      await f.commands.developmentExportAction()
      expect(exportProject).toHaveBeenCalledWith({
        rootPath: '/tmp/demo',
        directoryHandle: undefined,
        session: f.opened.projectNow()!.session,
        profile: 'dev',
        format: 'mcaddon'
      })
    } finally {
      f.scope.dispose()
    }
  })

  it('exports the profile Build uses from the live session, as Development Export does', async () => {
    const f = setup()
    try {
      await f.commands.exportProfileAction('dev')
      expect(exportProject).toHaveBeenCalledWith({
        rootPath: '/tmp/demo',
        directoryHandle: undefined,
        session: f.opened.projectNow()!.session,
        profile: 'dev'
      })
    } finally {
      f.scope.dispose()
    }
  })

  it('says when a profile has nothing to export instead of doing nothing', async () => {
    const f = setup()
    const empty = {
      name: 'empty',
      mode: 'production',
      targets: [],
      preview: false,
      configured: true,
      exports: [],
      server: {}
    }
    f.readText.mockResolvedValue(JSON.stringify({ profiles: [empty] }))
    try {
      await f.config.refreshProjectContext()
      await f.commands.exportProfileAction('empty')
      expect(exportProject).not.toHaveBeenCalled()
      expect(f.toast.add).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'empty has no exports', color: 'warning' })
      )
      // A browser's Build always has something to play.
      expect(await f.commands.exportBuildAction('empty')).toBe(true)
      expect(exportProject).toHaveBeenCalledWith(expect.objectContaining({ profile: 'empty' }))
    } finally {
      f.scope.dispose()
    }
  })

  it('closes the Export window on success and keeps it open with the error on failure', async () => {
    const f = setup()
    try {
      f.commands.openExportDialog()
      vi.mocked(exportProject).mockRejectedValueOnce(
        new Error('pack `behaviorPack` depends on `resourcePack`')
      )
      await f.commands.exportFromDialog({ format: 'mcaddon', packs: ['behaviorPack'] })
      expect(f.commands.exportDialogOpen()).toBe(true)
      expect(f.commands.exportError()).toContain('depends on')
      await f.commands.exportFromDialog({
        format: 'mcpack',
        packs: ['behaviorPack', 'resourcePack'],
        channel: 'beta'
      })
      expect(exportProject).toHaveBeenLastCalledWith(
        expect.objectContaining({
          format: 'mcpack',
          packs: ['behaviorPack', 'resourcePack'],
          channel: 'beta'
        })
      )
      expect(f.commands.exportDialogOpen()).toBe(false)
      expect(f.commands.exportError()).toBeNull()
    } finally {
      f.scope.dispose()
    }
  })
})

describe('project config persistence', () => {
  it('ignores an old project refresh that finishes after the new project loads', async () => {
    const { config, opened, readText, scope } = setup()
    let finishParse!: (config: ReturnType<typeof JSON.parse>) => void
    vi.mocked(parseIdeProjectConfig).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishParse = resolve
        })
    )
    const oldRefresh = config.refreshProjectContext('{"namespace":"old"}')
    try {
      readText.mockResolvedValue('{"namespace":"new","packs":{"resourcePack":"new/RP"}}')
      opened.select(() => ({ ...opened.projectNow(), id: 'next-project' }))
      await vi.waitFor(() => expect(config.projectNamespace()).toBe('new'))
      finishParse({ namespace: 'old', packs: { behaviorPack: 'old/BP' } })
      await oldRefresh
      expect(config.projectNamespace()).toBe('new')
      expect(config.packRoots()).toEqual({ resourcePack: 'new/RP' })
    } finally {
      scope.dispose()
    }
  })

  it('finishes a queued config save and refreshes namespace and pack roots', async () => {
    const { documents, config, opened, writeText, scope } = setup()
    const { saves } = scope.run(() =>
      createDocumentServices({
        lifetime: createProjectLifetime(opened as never, documents),
        documents,
        editor: () => null,
        refreshProjectContext: config.refreshProjectContext
      })
    )
    documents.resources.bindServices({ saveText: saves.saveText })
    documents.openInBackground({ path: 'config.json', content: '{"old":true}' })
    const resource = documents.getResource('config.json')!
    const source = '{"namespace":"updated","packs":{"behaviorPack":"./behavior/"},"indentSpaces":2}'
    await resource.commit(source)
    let saved: boolean | undefined
    const saving = resource.save().then(result => {
      saved = result
    })
    try {
      await vi.waitFor(() => expect(saved).toBe(true))
      await saving
      expect(writeText).toHaveBeenCalledWith('config.json', source)
      expect(parseIdeProjectConfig).toHaveBeenCalledWith(source)
      expect(config.projectNamespace()).toBe('updated')
      expect(config.indentSpaces()).toBe(2)
      expect(config.packRoots()).toEqual({ behaviorPack: 'behavior' })
      expect(resource.dirty.value).toBe(false)
      expect(resource.saving.value).toBe(false)
    } finally {
      scope.dispose()
    }
  })
})

describe('project replacement', () => {
  it('passes the browser directory handle to Rust-backed project search', async () => {
    const { commands, scope, opened } = setup()
    const handle = {} as FileSystemDirectoryHandle
    vi.mocked(resolveWebProjectDirectoryHandle).mockResolvedValue(handle)
    opened.select(() => ({
      ...opened.projectNow(),
      origin: 'opfs',
      locationKey: 'opfs:fixture'
    }))
    await commands.onProjectSearch({ pattern: 'old', caseSensitive: false, regex: false })
    expect(createProjectSearch).toHaveBeenCalledWith(
      expect.objectContaining({ directoryHandle: handle })
    )
    scope.dispose()
  })

  it('refuses grouped undo after an intervening member edit', async () => {
    const { documents, commands, scope } = setup()
    await commands.onProjectReplace(query, 'new', ['RP/a.json', 'RP/b.json'])
    await Promise.all(
      documents.resources.documents().map(file => documents.getResource(file.path)!.flush())
    )
    expect(documents.controller.ownsHistory('undo', 'RP/a.json')).toBe(true)
    expect(documents.controller.ownsHistory('undo', 'RP/unrelated.json')).toBe(false)
    await documents.getResource('RP/b.json')!.commit('{"intervening":true}')
    expect(documents.controller.canUndo).toBe(false)
    await expect(documents.controller.undo()).rejects.toThrow('Document changed')
    expect(documents.getResource('RP/a.json')!.source.value).toBe('{"new":true}')
    expect(documents.getResource('RP/b.json')!.source.value).toBe('{"intervening":true}')
    documents.clear()
    scope.dispose()
  })
  it('preserves unsaved content and provides grouped undo/redo without writing disk', async () => {
    const { documents, commands, writeText, search, scope } = setup()
    documents.openInBackground({ path: 'RP/a.json', content: '{"old":true}', preview: false })
    await documents.getResource('RP/a.json')!.flush()
    await documents.getResource('RP/a.json')!.commit('{"old":true,"unsaved":123}')
    await commands.onProjectReplace(query, 'new', ['RP/a.json', 'RP/b.json'])
    expect(commands.searchError()).toBeNull()
    expect(search.planReplace.mock.calls[0]![2][0]!.source).toContain('unsaved')
    expect(documents.getResource('RP/a.json')!.source.value).toBe('{"new":true,"unsaved":123}')
    expect(documents.getResource('RP/b.json')!.source.value).toBe('{"new":true}')
    expect(documents.dirtyCount()).toBe(2)
    expect(documents.tabs()).toHaveLength(0)
    expect(writeText).not.toHaveBeenCalled()
    await documents.controller.undo()
    expect(documents.getResource('RP/a.json')!.source.value).toBe('{"old":true,"unsaved":123}')
    expect(documents.getResource('RP/b.json')!.source.value).toBe('{"old":true}')
    expect(documents.getResource('RP/a.json')!.dirty.value).toBe(true)
    expect(documents.getResource('RP/b.json')!.dirty.value).toBe(false)
    await documents.controller.redo()
    expect(documents.getResource('RP/a.json')!.source.value).toBe('{"new":true,"unsaved":123}')
    documents.clear()
    scope.dispose()
  })

  it('rejects the entire stale plan without altering another file', async () => {
    const { documents, commands, search, writeText, scope } = setup()
    const original = search.planReplace.getMockImplementation()!
    search.planReplace.mockImplementationOnce(async (...args) => {
      const plan = await original(...args)
      await documents.getResource('RP/b.json')!.commit('{"newerEdit":true}')
      return plan
    })
    await commands.onProjectReplace(query, 'new', ['RP/a.json', 'RP/b.json'])
    expect(commands.searchError()).toContain('Document changed')
    expect(documents.getResource('RP/a.json')!.source.value).toBe('{"old":true}')
    expect(documents.getResource('RP/b.json')!.source.value).toBe('{"newerEdit":true}')
    expect(documents.controller.canUndo).toBe(false)
    expect(writeText).not.toHaveBeenCalled()
    documents.clear()
    scope.dispose()
  })

  it('rejects a plan after the project closes', async () => {
    const { documents, commands, search, scope } = setup()
    const original = search.planReplace.getMockImplementation()!
    let clearing: Promise<void> | undefined
    search.planReplace.mockImplementationOnce(async (...args) => {
      const plan = await original(...args)
      clearing = documents.clear()
      return plan
    })
    await commands.onProjectReplace(query, 'new', ['RP/a.json'])
    await clearing
    // Activation reset invalidates the in-flight command; do not keep a stale
    // error for a workspace that no longer owns the documents.
    expect(documents.resources.documents()).toHaveLength(0)
    expect(documents.controller.canUndo).toBe(false)
    scope.dispose()
  })
})

it('reuses the project search handle and releases it when the project changes', async () => {
  const { commands, opened, search, scope } = setup()
  const before = vi.mocked(createProjectSearch).mock.calls.length
  await commands.onProjectSearch(query)
  await commands.onProjectSearch(query)
  expect(vi.mocked(createProjectSearch).mock.calls.length - before).toBe(1)
  opened.select(() => ({ ...opened.projectNow(), id: 'next-project' }))
  await vi.waitFor(() => expect(search.dispose).toHaveBeenCalledOnce())
  scope.dispose()
  expect(search.dispose).toHaveBeenCalledOnce()
})

it('keeps command file lists owned by the requesting project activation', async () => {
  const f = setup()
  let finish!: (files: string[]) => void
  f.listProjectFiles.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  f.setCommandBarOpen(() => true)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  f.opened.select(() => ({ ...f.opened.projectNow() }))
  f.setCommandBarOpen(() => false)
  await vi.waitFor(() => expect(f.commands.commandFilesLoading()).toBe(false))
  f.listProjectFiles.mockResolvedValue(['BP/current.json'])
  f.setCommandBarOpen(() => true)
  await vi.waitFor(() => expect(f.commands.commandFiles()).toEqual(['BP/current.json']))
  finish(['BP/previous.json'])
  await Promise.resolve()
  expect(f.commands.commandFiles()).toEqual(['BP/current.json'])
  f.scope.dispose()
})

it('discards a delayed project search after the same project resets its document activation', async () => {
  const f = setup()
  let finish!: (matches: never[]) => void
  f.search.find.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const pending = f.commands.onProjectSearch(query)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  f.documents.clear()
  await whenSettled()
  expect(f.commands.searchLoading()).toBe(false)
  finish([{ path: 'RP/retired.json' }] as never[])
  await pending
  expect(f.commands.searchMatches()).toEqual([])
  expect(f.commands.searchError()).toBeNull()
  f.scope.dispose()
})

function searchPanel(f: ReturnType<typeof setup>) {
  const host = f.scope.run(() =>
    useIdeSidebarHost({
      requests: useSidebarRequests(() => {}),
      project: f.opened.project,
      projectNow: f.opened.projectNow,
      subscribeProjectChange: f.opened.subscribeProjectChange,
      lifetime: createProjectLifetime(f.opened as never, f.documents),
      documents: f.documents,
      searchLoading: f.commands.searchLoading,
      searchError: f.commands.searchError,
      searchMatches: f.commands.searchMatches,
      clearSearch: f.commands.clearProjectSearch,
      find: f.commands.onProjectSearch,
      replace: f.commands.onProjectReplace
    } as never)
  )!
  return f.scope.run(() => createSearch({ host, toast: f.toast }))!
}

const shown = (panel: ReturnType<typeof searchPanel>) => ({
  ...panel.settings,
  searched: panel.searched(),
  loading: panel.loading(),
  error: panel.error(),
  rows: panel.rows()
})

it.each(['resolve', 'reject'] as const)(
  'keeps Search cleared after its pending query later %ss',
  async outcome => {
    const f = setup()
    let finish!: (matches: never[]) => void
    let fail!: (reason: Error) => void
    f.search.find.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve
          fail = reject
        })
    )
    const panel = searchPanel(f)
    try {
      panel.update({ query: 'old' })
      panel.search()
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      panel.clear()
      await whenSettled()
      expect(shown(panel)).toMatchObject({
        query: '',
        searched: false,
        loading: false,
        error: null,
        rows: []
      })
      if (outcome === 'resolve')
        finish([
          { path: 'RP/old.json', line: 1, column: 1, endColumn: 4, preview: 'old content' }
        ] as never[])
      else fail(new Error('Old search failed'))
      await Promise.resolve()
      await whenSettled()
      expect(shown(panel)).toMatchObject({
        query: '',
        searched: false,
        loading: false,
        error: null,
        rows: []
      })
      // Search and Agent share the handle; clearing one request must not dispose it.
      expect(f.search.dispose).not.toHaveBeenCalled()
      await f.commands.findProjectMatches(query)
      expect(f.search.find).toHaveBeenLastCalledWith(query)
    } finally {
      f.scope.dispose()
      await f.documents.dispose()
    }
  }
)

it('keeps a new Search pending when Clear and a new query arrive before publication', async () => {
  const f = setup()
  let finishOld!: (matches: never[]) => void
  let finishNew!: (matches: never[]) => void
  f.search.find
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishOld = resolve
        })
    )
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishNew = resolve
        })
    )
  const panel = searchPanel(f)
  try {
    panel.update({ query: 'old' })
    panel.search()
    await vi.waitFor(() => expect(finishOld).toBeTypeOf('function'))
    panel.clear()
    panel.update({ query: 'latest' })
    panel.search()
    await vi.waitFor(() => expect(finishNew).toBeTypeOf('function'))
    finishOld([{ path: 'RP/old.json' }] as never[])
    await Promise.resolve()
    await whenSettled()
    expect(shown(panel)).toMatchObject({
      query: 'latest',
      searched: true,
      loading: true,
      error: null,
      rows: []
    })
    finishNew([
      { path: 'RP/latest.json', line: 1, column: 1, endColumn: 7, preview: 'latest content' }
    ] as never[])
    await vi.waitFor(() => expect(panel.loading()).toBe(false))
    expect(panel.rows().map(row => row.key)).toEqual([
      'f:RP/latest.json',
      'm:RP/latest.json\u00001\u00001'
    ])
  } finally {
    f.scope.dispose()
    await f.documents.dispose()
  }
})

it('clears publication without rolling back an admitted replacement or showing stale success', async () => {
  const f = setup()
  const replace = f.documents.controller.replace.bind(f.documents.controller)
  let release!: () => void
  const completion = new Promise<void>(resolve => {
    release = resolve
  })
  let admitted = false
  vi.spyOn(f.documents.controller, 'replace').mockImplementation(async (...args) => {
    const count = await replace(...args)
    admitted = true
    await completion
    return count
  })
  const replacing = f.commands.onProjectReplace(query, 'new', ['RP/a.json'])
  try {
    await vi.waitFor(() => expect(admitted).toBe(true))
    f.commands.clearProjectSearch()
    release()
    await replacing
    const resource = f.documents.getResource('RP/a.json')!
    expect(resource.source.value).toBe('{"new":true}')
    expect(resource.snapshot().dirty).toBe(true)
    expect(f.commands.searchLoading()).toBe(false)
    expect(f.commands.searchMatches()).toEqual([])
    expect(f.search.find).not.toHaveBeenCalled()
    expect(f.toast.add).not.toHaveBeenCalled()
  } finally {
    release()
    await replacing
    f.scope.dispose()
    await f.documents.dispose()
  }
})

it('keeps accepted results and responsive controls while the next native Search read is pending, then exposes failure and retry', async () => {
  const capture = OBSERVE!.diagnostics.capture()
  const f = setup()
  const accepted = [
    { path: 'RP/old.json', line: 1, column: 1, endColumn: 4, preview: 'old content' }
  ]
  f.search.find.mockResolvedValueOnce(accepted as never[])
  const panel = searchPanel(f)
  try {
    await f.commands.onProjectSearch(query)
    expect(f.commands.searchMatches()).toBe(accepted)
    let reject!: (cause: Error) => void
    f.search.find.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail
        })
    )
    panel.update({ query: 'next' })
    panel.search()
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'))
    // A deferred read keeps both the prior result and independently committed
    // search controls available instead of holding the whole sidebar update.
    panel.update({ replacement: 'editable while searching', showReplace: true })
    await whenSettled()
    expect(shown(panel)).toMatchObject({
      query: 'next',
      replacement: 'editable while searching',
      showReplace: true,
      loading: true,
      error: null
    })
    expect(f.commands.searchMatches()).toBe(accepted)
    reject(new Error('Search index unavailable'))
    await vi.waitFor(() => expect(panel.error()).toBe('Search index unavailable'))
    expect(shown(panel)).toMatchObject({ loading: false, rows: [] })
    const recovered = [
      { path: 'RP/next.json', line: 1, column: 1, endColumn: 5, preview: 'next content' }
    ]
    f.search.find.mockResolvedValueOnce(recovered as never[])
    panel.search()
    await vi.waitFor(() => expect(f.commands.searchMatches()).toBe(recovered))
    expect(shown(panel)).toMatchObject({ loading: false, error: null, query: 'next' })
    expect(
      capture.events.filter(event =>
        [
          'STRICT_READ_UNTRACKED',
          'REACTIVE_WRITE_IN_OWNED_SCOPE',
          'PRIMITIVE_IN_FORBIDDEN_SCOPE'
        ].includes(event.code)
      )
    ).toEqual([])
  } finally {
    f.scope.dispose()
    await f.documents.dispose()
    capture.stop()
  }
})

it('retires the native Search read and settles its caller when the command owner is disposed', async () => {
  const f = setup()
  let reject!: (cause: Error) => void
  f.search.find.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail
      })
  )
  const pending = f.commands.onProjectSearch(query)
  try {
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'))
    expect(f.commands.searchLoading()).toBe(true)
    f.scope.dispose()
    await pending
    expect(f.commands.searchLoading()).toBe(false)
    expect(f.commands.searchMatches()).toEqual([])
    reject(new Error('Late read failure after disposal'))
    await Promise.resolve()
    expect(f.commands.searchError()).toBeNull()
    expect(f.toast.add).not.toHaveBeenCalled()
  } finally {
    f.scope.dispose()
    await f.documents.dispose()
  }
})

it('retains accepted Search rows during an explicit replacement and keeps replacement failure separate from the read graph', async () => {
  const f = setup()
  const accepted = [
    { path: 'RP/a.json', line: 1, column: 3, endColumn: 6, preview: '{"old":true}' }
  ]
  f.search.find.mockResolvedValueOnce(accepted as never[])
  try {
    await f.commands.onProjectSearch(query)
    let reject!: (cause: Error) => void
    f.search.planReplace.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail
        })
    )
    const replacing = f.commands.onProjectReplace(query, 'new', ['RP/a.json'])
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'))
    expect(f.commands.searchLoading()).toBe(true)
    expect(f.commands.searchMatches()).toBe(accepted)
    reject(new Error('Replacement could not be planned'))
    await replacing
    expect(f.commands.searchLoading()).toBe(false)
    expect(f.commands.searchError()).toBe('Replacement could not be planned')
    expect(f.commands.searchMatches()).toBe(accepted)
    expect(f.documents.controller.canUndo).toBe(false)
    expect(f.writeText).not.toHaveBeenCalled()
  } finally {
    f.scope.dispose()
    await f.documents.dispose()
  }
})

it('does not start an Agent search after its delayed handle belongs to a retired source owner', async () => {
  const { commands, documents, search, scope } = setup()
  let finish!: (value: typeof search) => void
  vi.mocked(createProjectSearch).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const finding = commands.findProjectMatches(query)
  const rejected = expect(finding).rejects.toThrow('stale')
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  documents.controller.reset()
  finish(search)
  await rejected
  expect(search.find).not.toHaveBeenCalled()
  scope.dispose()
  await documents.dispose()
})

it('supersedes sidebar queries while keeping Agent queries independent', async () => {
  const f = setup()
  await f.commands.onProjectSearch(query)
  expect(f.search.find).toHaveBeenNthCalledWith(1, query, { supersede: true })
  await f.commands.findProjectMatches(query)
  expect(f.search.find).toHaveBeenNthCalledWith(2, query)
  f.scope.dispose()
})

it('ignores an obsolete search cancellation after the newest query completes', async () => {
  const f = setup()
  let cancel!: (reason: Error) => void
  f.search.find.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        cancel = reject
      })
  )
  const older = f.commands.onProjectSearch(query)
  await vi.waitFor(() => expect(cancel).toBeTypeOf('function'))
  await f.commands.onProjectSearch({ ...query, pattern: 'latest' })
  cancel(Object.assign(new Error('search was superseded'), { code: 'cancelled' }))
  await older
  expect(f.commands.searchError()).toBeNull()
  expect(f.commands.searchLoading()).toBe(false)
  f.scope.dispose()
})

it('skips an obsolete sidebar query after its delayed search handle opens', async () => {
  const f = setup()
  let finish!: (search: typeof f.search) => void
  vi.mocked(createProjectSearch).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const older = f.commands.onProjectSearch(query)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const latest = { ...query, pattern: 'latest' }
  const newest = f.commands.onProjectSearch(latest)
  finish(f.search)
  await Promise.all([older, newest])
  expect(f.search.find).toHaveBeenCalledTimes(1)
  expect(f.search.find).toHaveBeenCalledWith(latest, { supersede: true })
  expect(f.commands.searchError()).toBeNull()
  expect(f.commands.searchLoading()).toBe(false)
  f.scope.dispose()
})

it('reports project file listing failures and clears the error on retry', async () => {
  const f = setup()
  f.listProjectFiles.mockRejectedValueOnce(new Error('Project files could not be read'))
  try {
    await f.commands.collectCommandFiles()
    expect(f.commands.commandFilesError()).toBe('Project files could not be read')
    expect(f.commands.commandFilesLoading()).toBe(false)
    f.listProjectFiles.mockResolvedValueOnce(['BP/recovered.json'])
    await f.commands.collectCommandFiles()
    expect(f.commands.commandFilesError()).toBeNull()
    expect(f.commands.commandFiles()).toEqual(['BP/recovered.json'])
  } finally {
    f.scope.dispose()
  }
})

it('rejects stale file-list errors after a project activation changes', async () => {
  const f = setup()
  let fail!: (cause: Error) => void
  f.listProjectFiles.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject
      })
  )
  try {
    const pending = f.commands.collectCommandFiles()
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'))
    f.opened.select(() => ({ ...f.opened.projectNow(), id: 'next-project' }))
    fail(new Error('Old project failed'))
    await pending
    expect(f.commands.commandFilesError()).toBeNull()
    expect(f.commands.commandFilesLoading()).toBe(false)
  } finally {
    f.scope.dispose()
  }
})

it.each(['document', 'workspace'])(
  'restarts an open %s symbol search when the language server reconnects',
  async mode => {
    const f = setup()
    const workspace = mode === 'workspace'
    const symbols = workspace ? f.commands.workspaceSymbols : f.commands.commandSymbols
    const loading = workspace
      ? f.commands.workspaceSymbolsLoading
      : f.commands.commandSymbolsLoading
    const request = workspace
      ? vi.mocked(requestWorkspaceSymbols)
      : vi.mocked(requestDocumentSymbols)
    const old = Promise.withResolvers<Awaited<ReturnType<typeof requestDocumentSymbols>>>()
    const found = [{ name: 'recovered', path: 'BP/a.json', kind: 1, line: 1, column: 1 }]
    request.mockReturnValueOnce(old.promise).mockResolvedValueOnce(found)
    try {
      f.setConnection({ toFileUri: path => 'file:///' + path })
      if (!workspace) f.setActiveFilePath('BP/a.json')
      f.setCommandBarOpen(true)
      await whenSettled()
      if (workspace) f.commands.searchWorkspaceSymbols('recover')
      await vi.waitFor(() => expect(request).toHaveBeenCalled())
      expect(loading()).toBe(true)
      f.setConnection(null)
      await whenSettled()
      expect(loading()).toBe(false)
      expect(symbols()).toEqual([])
      const next = { toFileUri: (path: string) => 'file:///new/' + path }
      f.setConnection(next)
      await vi.waitFor(() => expect(symbols()).toEqual(found))
      expect(request.mock.calls.at(-1)?.slice(0, 2)).toEqual([
        next,
        workspace ? 'recover' : 'file:///new/BP/a.json'
      ])
      old.resolve([])
      await whenSettled()
      expect(symbols()).toEqual(found)
      expect(loading()).toBe(false)
    } finally {
      old.resolve([])
      request.mockReset()
      f.scope.dispose()
    }
  }
)

it('does not repeat a retired symbol query on reconnect', async () => {
  const f = setup()
  const request = vi.mocked(requestWorkspaceSymbols)
  try {
    f.setConnection({ toFileUri: path => 'file:///' + path })
    f.setCommandBarOpen(true)
    await whenSettled()
    const stop = f.commands.searchWorkspaceSymbols('zombie')
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
    stop()
    f.setConnection({ toFileUri: path => 'file:///new/' + path })
    await whenSettled()
    expect(f.commands.workspaceSymbolsLoading()).toBe(false)
    expect(request.mock.calls[0]![3]?.aborted).toBe(true)
  } finally {
    request.mockReset()
    f.scope.dispose()
  }
})
