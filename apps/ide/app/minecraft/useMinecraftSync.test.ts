// @vitest-environment jsdom
import { createSignal } from '@solidjs/signals'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BuildStats, MachineSettings, MinecraftInstall } from '@salplabs/protocol'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { HostFailure } from '@salplabs/ide-runtime/protocol'
import { createLifetime } from '~/shared/owner'
import { createToastQueue } from '~/shell/notifications/useToast'
import { settle } from '../../test/settle'
import { minecraftSyncTarget, replaceDescription, useMinecraftSync } from './useMinecraftSync'

const native = vi.hoisted(() => ({
  listMinecraftInstalls: vi.fn(),
  readMachineSettings: vi.fn(),
  writeMachineSettings: vi.fn(),
  pickNativeMinecraftDirectory: vi.fn()
}))
vi.mock('@salplabs/ide-runtime/desktop', () => native)

const release: MinecraftInstall = {
  edition: 'stable',
  launcher: 'gdk',
  comMojang: 'C:/Roaming/Minecraft Bedrock/Users/Shared/games/com.mojang'
}
const preview: MinecraftInstall = {
  edition: 'preview',
  launcher: 'gdk',
  comMojang: 'C:/Roaming/Minecraft Bedrock Preview/Users/Shared/games/com.mojang'
}
const automatic: MachineSettings = {
  minecraft: { kind: 'auto' },
  minecraftPreview: { kind: 'auto' }
}

function stats(published: BuildStats['published']): BuildStats {
  return {
    filesWritten: 0,
    filesCached: 0,
    filesRebuilt: 0,
    filesDiscovered: 0,
    filesOmitted: 0,
    filesPruned: 0,
    artifactHits: 0,
    artifactMisses: 0,
    inputRevision: 0,
    warnings: [],
    published
  }
}

const owners: ReturnType<typeof createLifetime>[] = []
afterEach(() => {
  owners.splice(0).forEach(owner => owner.dispose())
  vi.resetAllMocks()
})

async function setup(installs: MinecraftInstall[] = [release, preview]) {
  native.listMinecraftInstalls.mockResolvedValue(installs)
  let stored = automatic
  native.readMachineSettings.mockImplementation(async () => stored)
  native.writeMachineSettings.mockImplementation(async (settings: MachineSettings) => {
    stored = settings
    return settings
  })
  const toast = { add: vi.fn() }
  const configureSession = vi.fn(async () => {})
  const runBuild = vi.fn(async () => {})
  const [project, setProject] = createSignal<OpenedProject | null>({
    origin: 'native',
    locationKey: '/project'
  } as OpenedProject)
  const owner = createLifetime()
  owners.push(owner)
  const sync = owner.run(() =>
    useMinecraftSync({
      project,
      projectNow: project,
      native: () => true,
      toast,
      profile: () => 'dev',
      configureSession,
      runBuild
    })
  )
  await settle()
  return { sync, toast, configureSession, runBuild, project, setProject }
}

const titles = (toast: { add: ReturnType<typeof vi.fn> }) =>
  toast.add.mock.calls.map(([input]) => input.title as string)

it('names the editions builds may go to', async () => {
  const { sync } = await setup()
  expect(sync.games()).toEqual(['Minecraft', 'Minecraft Preview'])
  await sync.choose('off', undefined, 'preview')
  await settle()
  expect(sync.games()).toEqual(['Minecraft'])
})

describe('minecraftSyncTarget', () => {
  it('resolves each edition from this computer’s setting and the installs found', () => {
    expect(minecraftSyncTarget('stable', { kind: 'off' }, [release])).toEqual({ kind: 'off' })
    expect(minecraftSyncTarget('preview', { kind: 'auto' }, [release, preview])).toEqual({
      kind: 'ready',
      label: 'Minecraft Preview',
      comMojang: preview.comMojang
    })
    expect(minecraftSyncTarget('preview', undefined, [release])).toEqual({
      kind: 'missing',
      label: 'Minecraft Preview'
    })
    expect(
      minecraftSyncTarget('stable', { kind: 'folder', path: '/games/com.mojang' }, null)
    ).toMatchObject({ kind: 'ready', comMojang: '/games/com.mojang' })
  })

  it('says which pack is in the way, and where', () => {
    expect(replaceDescription('behavior@minecraft')).toContain(
      'The behavior pack already in Minecraft was not put there by Salp'
    )
    expect(replaceDescription('behavior@server')).toContain('already in the Dedicated Server was')
    expect(replaceDescription('RP@project:C:/Builds/A @ B')).toContain(
      'already in C:/Builds/A @ B was'
    )
    expect(replaceDescription('RP')).toContain('in the project folder')
  })
})

describe('useMinecraftSync', () => {
  it('reads the installs and this computer’s settings on start', async () => {
    const { sync } = await setup()
    expect(sync.installs()).toEqual([release, preview])
    expect(sync.choice()).toBe('auto')
    expect(sync.target()).toEqual({
      kind: 'ready',
      label: 'Minecraft',
      comMojang: release.comMojang
    })
  })

  it('saves a chosen folder for the edition in use, then resolves the session again and builds', async () => {
    const { sync, toast, configureSession, runBuild } = await setup()
    native.pickNativeMinecraftDirectory.mockResolvedValueOnce('/launcher/games/com.mojang')
    await sync.chooseFolder()
    await settle()
    expect(native.writeMachineSettings).toHaveBeenLastCalledWith({
      ...automatic,
      minecraft: { kind: 'folder', path: '/launcher/games/com.mojang' }
    })
    expect(sync.choice()).toBe('folder')
    expect(configureSession).toHaveBeenCalledExactlyOnceWith({ profile: 'dev' })
    expect(runBuild).toHaveBeenCalledOnce()
    expect(titles(toast)).toContain('Development builds now go to your Minecraft folder')
  })

  it('turns building into Minecraft off for this computer only', async () => {
    const { sync, toast, runBuild } = await setup()
    await sync.disable()
    expect(native.writeMachineSettings).toHaveBeenLastCalledWith({
      ...automatic,
      minecraft: { kind: 'off' }
    })
    expect(sync.target()).toEqual({ kind: 'off' })
    expect(titles(toast)).toContain('Builds no longer go to Minecraft from this computer')
    expect(runBuild).toHaveBeenCalledOnce()
  })

  it('keeps what salp dev saved since the settings were read', async () => {
    const { sync } = await setup()
    native.readMachineSettings.mockResolvedValueOnce({ ...automatic, withoutMinecraft: 'device' })
    await sync.disable()
    expect(native.writeMachineSettings).toHaveBeenLastCalledWith({
      ...automatic,
      minecraft: { kind: 'off' },
      withoutMinecraft: 'device'
    })
  })

  it('keeps the current setting when saving fails', async () => {
    const { sync, toast, runBuild } = await setup()
    native.writeMachineSettings.mockRejectedValueOnce(new Error('disk full'))
    await sync.disable()
    expect(sync.choice()).toBe('auto')
    expect(titles(toast)).toEqual(['Could not save where builds go'])
    expect(runBuild).not.toHaveBeenCalled()
  })

  it('ignores a cancelled folder pick', async () => {
    const { sync, toast } = await setup()
    native.pickNativeMinecraftDirectory.mockRejectedValueOnce(
      new HostFailure({
        code: 'cancelled',
        message: 'Folder selection cancelled',
        paths: [],
        causes: []
      })
    )
    await sync.chooseFolder()
    expect(native.writeMachineSettings).not.toHaveBeenCalled()
    expect(toast.add).not.toHaveBeenCalled()
  })

  it('asks for a folder when turned on without an install, and uses detection with one', async () => {
    const missing = await setup([])
    native.pickNativeMinecraftDirectory.mockRejectedValueOnce(
      new HostFailure({ code: 'cancelled', message: 'cancelled', paths: [], causes: [] })
    )
    await missing.sync.enable()
    expect(native.pickNativeMinecraftDirectory).toHaveBeenCalledOnce()

    const found = await setup()
    await found.sync.enable()
    expect(native.writeMachineSettings).toHaveBeenLastCalledWith(automatic)
    expect(found.runBuild).toHaveBeenCalledOnce()
  })

  it('follows the edition builds go to, and says once when one fell back', async () => {
    const { sync, toast } = await setup([release])
    sync.afterBuild(
      stats([
        {
          id: 'minecraftPreview',
          root: '/project/target/packs',
          fallback: true,
          filesWritten: 2,
          filesRemoved: 0
        }
      ])
    )
    sync.afterBuild(
      stats([
        {
          id: 'minecraftPreview',
          root: '/project/target/packs',
          fallback: true,
          filesWritten: 0,
          filesRemoved: 0
        }
      ])
    )
    await settle()
    expect(sync.edition()).toBe('preview')
    const notices = toast.add.mock.calls.filter(
      ([input]) => input.title === 'Salp could not find Minecraft Preview'
    )
    expect(notices).toHaveLength(1)
    expect(notices[0]![0].description).toContain('/project/target/packs')
    expect(notices[0]![0].actions[0].label).toBe('Choose Folder…')
  })

  it('stays quiet about the fallback when this computer turned Minecraft off', async () => {
    const { sync, toast } = await setup()
    await sync.disable()
    toast.add.mockClear()
    sync.afterBuild(
      stats([
        {
          id: 'minecraft',
          root: '/project/target/packs',
          fallback: true,
          filesWritten: 1,
          filesRemoved: 0
        }
      ])
    )
    expect(toast.add).not.toHaveBeenCalled()
  })

  it.each(['/project', '/other'])(
    'does not rebuild a replacement project at %s with previous pack approvals',
    async locationKey => {
      const { sync, toast, configureSession, runBuild, setProject } = await setup()
      const configuring = Promise.withResolvers<void>()
      configureSession.mockReturnValueOnce(configuring.promise)
      sync.afterUnmanagedPack('behavior@minecraft')
      toast.add.mock.calls.at(-1)![0].actions[0].onClick()
      expect(configureSession).toHaveBeenCalledOnce()
      setProject({ origin: 'native', locationKey } as OpenedProject)
      await settle()
      configuring.resolve()
      await settle()
      expect(runBuild).not.toHaveBeenCalled()
    }
  )

  it('replaces only the pack the build stopped at, then builds again', async () => {
    const { sync, toast, configureSession, runBuild } = await setup()
    sync.afterUnmanagedPack('behavior@minecraft')
    const [notice] = toast.add.mock.calls.at(-1)!
    expect(notice.title).toBe('A pack is in the way')
    notice.actions[0].onClick()
    await settle()
    expect(configureSession).toHaveBeenCalledExactlyOnceWith({
      profile: 'dev',
      overwrite: ['behavior@minecraft']
    })
    expect(runBuild).toHaveBeenCalledOnce()
  })

  it.each(['folder', 'project'])(
    'ignores a superseded Replace prompt after changing %s',
    async change => {
      const { sync, toast, configureSession, runBuild, setProject } = await setup()
      sync.afterUnmanagedPack('main@project:out')
      const first = toast.add.mock.calls.at(-1)![0]
      if (change === 'project') {
        setProject({ origin: 'native', locationKey: '/different' } as OpenedProject)
        await settle()
      }
      const folder = change === 'project' ? 'out' : 'other'
      const rule = `main@project:${folder}`
      sync.afterUnmanagedPack(rule)
      const second = toast.add.mock.calls.at(-1)![0]
      expect(second.description).toContain(folder)
      first.actions[0].onClick()
      await settle()
      expect(configureSession).not.toHaveBeenCalled()
      expect(runBuild).not.toHaveBeenCalled()
      second.actions[0].onClick()
      await settle()
      expect(configureSession).toHaveBeenCalledExactlyOnceWith({
        profile: 'dev',
        overwrite: [rule]
      })
    }
  )

  it('retains individual folder approvals only for the pending publication', async () => {
    const { sync, toast, configureSession } = await setup()
    const confirm = async (rule: string) => {
      sync.afterUnmanagedPack(rule)
      toast.add.mock.calls.at(-1)![0].actions[0].onClick()
      await settle()
    }
    await confirm('main@project:out')
    await confirm('main@project:other')
    expect(configureSession).toHaveBeenLastCalledWith({
      profile: 'dev',
      overwrite: ['main@project:out', 'main@project:other']
    })
    sync.afterBuild(stats([]))
    await confirm('main@project:other')
    expect(configureSession).toHaveBeenLastCalledWith({
      profile: 'dev',
      overwrite: ['main@project:other']
    })
  })

  it('drops approvals for the only project folder once there are several', async () => {
    const { sync, toast, configureSession } = await setup()
    for (const rule of ['art@project', 'art@project:out']) {
      sync.afterUnmanagedPack(rule)
      toast.add.mock.calls.at(-1)![0].actions[0].onClick()
      await settle()
    }
    expect(configureSession).toHaveBeenLastCalledWith({
      profile: 'dev',
      overwrite: ['art@project:out']
    })
  })

  it('routes mixed approvals through the same publication and rechecks every folder', async () => {
    const { sync, toast, configureSession } = await setup()
    const confirm = async (rule: string) => {
      sync.afterUnmanagedPack(rule)
      toast.add.mock.calls.at(-1)![0].actions[0].onClick()
      await settle()
    }
    await confirm('main@project:out')
    await confirm('main@minecraft')
    await confirm('art@project:other')
    expect(configureSession).toHaveBeenLastCalledWith({
      profile: 'dev',
      overwrite: ['main@project:out', 'main@minecraft', 'art@project:other']
    })
    sync.afterUnmanagedPack('art@server')
    const prompt = toast.add.mock.calls.at(-1)![0]
    await sync.choose('folder', '/different')
    await settle()
    configureSession.mockClear()
    prompt.actions[0].onClick()
    await settle()
    expect(configureSession).not.toHaveBeenCalled()
  })

  it('asks once while watch builds keep stopping at the same pack', async () => {
    const { sync, toast } = await setup([])
    const queue = createToastQueue()
    toast.add.mockImplementation(queue.add)
    sync.afterUnmanagedPack('behavior@minecraft')
    sync.afterUnmanagedPack('behavior@minecraft')
    expect(queue.snapshot().map(item => item.title)).toEqual(['A pack is in the way'])
    queue.remove(queue.snapshot()[0]!.id)
    sync.afterUnmanagedPack('behavior@minecraft')
    expect(queue.snapshot()[0]?.actions?.[0]?.label).toBe('Replace It')
    // Minecraft wasn't found, so the pack sits in the project folder.
    expect(toast.add.mock.calls[0]![0].description).toContain('target/packs')
  })

  it('keeps the chosen folder when Custom Folder is picked again', async () => {
    const { sync } = await setup()
    native.pickNativeMinecraftDirectory.mockResolvedValueOnce('/launcher/games/com.mojang')
    await sync.chooseFolder()
    await sync.choose('folder')
    expect(native.pickNativeMinecraftDirectory).toHaveBeenCalledOnce()
    expect(native.writeMachineSettings).toHaveBeenLastCalledWith({
      ...automatic,
      minecraft: { kind: 'folder', path: '/launcher/games/com.mojang' }
    })
  })
})

it.each(['settings', 'build'])(
  'keeps the Preview folder prompt tied to its edition after a %s fallback',
  async source => {
    const { sync, toast } = await setup([release])
    await sync.choose('folder', '/stable', 'stable')
    if (source === 'settings') await sync.choose('auto', undefined, 'preview')
    else
      sync.afterBuild(
        stats([
          { id: 'minecraft', root: '/stable', fallback: false, filesWritten: 1, filesRemoved: 0 },
          {
            id: 'minecraftPreview',
            root: '/fallback',
            fallback: true,
            filesWritten: 1,
            filesRemoved: 0
          }
        ])
      )
    await settle()
    expect(sync.edition()).toBe('stable')
    native.pickNativeMinecraftDirectory.mockResolvedValueOnce('/preview')
    const [notice] = toast.add.mock.calls.at(-1)!
    expect(notice.title).toBe('Salp could not find Minecraft Preview')
    notice.actions[0].onClick()
    await settle()
    expect(sync.settings()).toEqual({
      minecraft: { kind: 'folder', path: '/stable' },
      minecraftPreview: { kind: 'folder', path: '/preview' }
    })
  }
)

it('persists Off while an earlier build is still running', async () => {
  const { sync, runBuild } = await setup()
  const building = Promise.withResolvers<void>()
  runBuild.mockReturnValueOnce(building.promise)
  const first = sync.choose('folder', '/custom')
  await settle()
  expect(runBuild).toHaveBeenCalledOnce()
  const second = sync.disable()
  try {
    await settle()
    expect(sync.settings()?.minecraft).toEqual({ kind: 'off' })
  } finally {
    building.resolve()
    await Promise.all([first, second])
  }
})

it('does not republish a queued destination change in a different project', async () => {
  const { sync, runBuild, project, setProject } = await setup()
  const building = Promise.withResolvers<void>()
  const builds: (string | undefined)[] = []
  runBuild.mockImplementation(async () => {
    builds.push(project()?.locationKey)
    if (builds.length === 1) await building.promise
  })
  const first = sync.choose('folder', '/custom')
  await settle()
  const second = sync.disable()
  await settle()
  setProject(null)
  await settle()
  setProject({ origin: 'native', locationKey: '/different' } as OpenedProject)
  await settle()
  building.resolve()
  await Promise.all([first, second])
  expect(builds).not.toContain('/different')
})

it('does not build in another project after configuration finishes', async () => {
  const { sync, configureSession, runBuild, setProject } = await setup()
  const configuring = Promise.withResolvers<void>()
  configureSession.mockReturnValueOnce(configuring.promise)
  const choosing = sync.disable()
  await settle()
  expect(configureSession).toHaveBeenCalledOnce()
  setProject({ origin: 'native', locationKey: '/different' } as OpenedProject)
  await settle()
  configuring.resolve()
  await choosing
  expect(runBuild).not.toHaveBeenCalled()
})

it('reports the environment destination even when the saved setting is Off', async () => {
  const { sync, toast } = await setup([
    { ...release, launcher: 'environment', comMojang: '/override' },
    preview
  ])
  await sync.disable()
  await settle()
  expect(sync.choice()).toBe('off')
  expect(sync.target()).toMatchObject({ kind: 'ready', comMojang: '/override' })
  expect(titles(toast).join(' ')).toContain('SALP_COM_MOJANG_PATH')
  expect(titles(toast).join(' ')).not.toContain('no longer')
  await sync.choose('folder', '/custom')
  await settle()
  expect(sync.target()).toMatchObject({ kind: 'ready', comMojang: '/override' })
  expect(minecraftSyncTarget('preview', { kind: 'off' }, sync.installs())).toEqual({ kind: 'off' })
})

it('does not ask for a missing Preview install after Off has saved', async () => {
  const { sync, toast } = await setup([release])
  const search = Promise.withResolvers<MinecraftInstall[]>()
  native.listMinecraftInstalls.mockReturnValueOnce(search.promise)
  const first = sync.choose('auto', undefined, 'preview')
  await settle()
  expect(native.listMinecraftInstalls).toHaveBeenCalledTimes(2)
  const off = sync.choose('off', undefined, 'preview')
  try {
    await settle()
    expect(sync.settings()?.minecraftPreview).toEqual({ kind: 'off' })
  } finally {
    search.resolve([release])
    await Promise.all([first, off])
  }
  expect(titles(toast)).toEqual(['Builds no longer go to Minecraft Preview from this computer'])
})

it('saves the picked folder without starting a build in another project', async () => {
  const { sync, setProject, runBuild, configureSession } = await setup()
  const picking = Promise.withResolvers<string>()
  native.pickNativeMinecraftDirectory.mockReturnValueOnce(picking.promise)
  const first = sync.chooseFolder()
  await settle()
  expect(native.pickNativeMinecraftDirectory).toHaveBeenCalledOnce()
  setProject({ origin: 'native', locationKey: '/different' } as OpenedProject)
  await settle()
  picking.resolve('/custom')
  await first
  await settle()
  expect(sync.settings()?.minecraft).toEqual({ kind: 'folder', path: '/custom' })
  expect(configureSession).not.toHaveBeenCalled()
  expect(runBuild).not.toHaveBeenCalled()
})

it('refreshes the environment destination when switching Off after the folder appears', async () => {
  const { sync, toast } = await setup([release])
  native.listMinecraftInstalls.mockResolvedValueOnce([
    { ...release, launcher: 'environment', comMojang: '/override' }
  ])
  await sync.disable()
  await settle()
  expect(titles(toast).join(' ')).toContain('SALP_COM_MOJANG_PATH')
  expect(sync.target()).toMatchObject({ kind: 'ready', comMojang: '/override' })
})

it('does not report Off from an installation search that started before the save', async () => {
  const { sync, toast } = await setup([release])
  const reading = Promise.withResolvers<MachineSettings>()
  native.readMachineSettings.mockReturnValueOnce(reading.promise)
  const refresh = sync.loadInstalls(true)
  await settle()
  expect(native.listMinecraftInstalls).toHaveBeenCalledTimes(2)
  native.listMinecraftInstalls.mockResolvedValueOnce([
    { ...release, launcher: 'environment', comMojang: '/override' }
  ])
  const off = sync.disable()
  try {
    await settle()
    expect(sync.settings()?.minecraft).toEqual({ kind: 'off' })
  } finally {
    reading.resolve(automatic)
    await Promise.all([refresh, off])
  }
  await settle()
  expect(titles(toast).join(' ')).toContain('SALP_COM_MOJANG_PATH')
  expect(sync.target()).toMatchObject({ kind: 'ready', comMojang: '/override' })
})
