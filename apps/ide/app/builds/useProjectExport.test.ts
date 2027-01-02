import { editorServices } from '../../test/editorServices'
import { flush } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vite-plus/test'
import { downloadBytes, exportProject } from '@salplabs/ide-runtime/browser'
import type { ExportFormat } from '@salplabs/ide-runtime/protocol'
import { createNotifications } from '~/shell/notifications/toasts'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createWorkspaceDocuments } from '../../test/workspace'
import { useExportStatus } from './useExportStatus'
import { useProjectConfig } from '~/project/useProjectConfig'
import { createToastQueue } from '~/shell/notifications/useToast'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { taskProgress } from '~/shell/taskProgress'
import { createProjectLifetime } from '~/project/projectOperation'
import { useProjectExport } from './useProjectExport'

vi.mock('@salplabs/ide-runtime/browser', () => ({
  downloadBytes: vi.fn(),
  exportProject: vi.fn(),
  parseProjectConfig: vi.fn(async (source: string) => JSON.parse(source))
}))
vi.mock('@salplabs/ide-runtime/browser/hub', () => ({
  resolveWebProjectDirectoryHandle: vi.fn()
}))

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
  const documents = createWorkspaceDocuments()
  const readText = vi.fn(async () => '{"old":true}')
  const writeText = vi.fn(async () => {})
  const publishOverlay = vi.fn()
  documents.resources.bindServices(editorServices({ readExternalText: readText, publishOverlay }))
  const opened = createTestProjectWorkspace(
    {
      id: 'project',
      name: 'demo',
      origin: 'native',
      locationKey: '/tmp/demo',
      fs: { readText, writeText },
      session: { applyChanges: vi.fn(async () => {}) }
    },
    documents
  )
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
    useProjectExport({
      workspace: {
        ...opened,
        buildMode: () => 'debug',
        buildProfile: () => 'dev'
      } as never,
      lifetime,
      buildProfiles: config.buildProfiles,
      toast,
      beforeExport,
      exportSourceRevision: () => documents.controller.storageRevision,
      exportStatus: useExportStatus({ scope: () => 'dev', resources: documents.resources })
    })
  )
  return { documents, commands, config, readText, writeText, scope, opened, beforeExport, toast }
}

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

  it('waits for a running write before it exports', async () => {
    const f = setup()
    let finish!: () => void
    try {
      const revision = f.documents.controller.storageRevision
      const writing = f.documents.controller.write(
        '',
        () => new Promise<void>(resolve => (finish = resolve))
      )
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      expect(f.documents.controller.storageRevision).toBeGreaterThan(revision)
      const exporting = f.commands.exportPackAction('mcaddon')
      expect(exportProject).not.toHaveBeenCalled()
      finish()
      await Promise.all([writing, exporting])
      expect(exportProject).toHaveBeenCalledOnce()
      expect(downloadBytes).toHaveBeenCalledOnce()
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
