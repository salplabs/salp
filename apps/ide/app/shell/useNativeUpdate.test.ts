import { flush } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import type { NativeUpdate } from '@salplabs/protocol'
import { createTaskProgress } from './taskProgress'
import { createNativeUpdater, type NativeUpdaterOptions } from './useNativeUpdate'
import { createToastQueue } from './notifications/useToast'

const update: NativeUpdate = {
  version: '0.2.0',
  currentVersion: '0.1.0',
  channel: 'stable',
  notes: null,
  downgrade: false
}

function setup(overrides: Partial<NativeUpdaterOptions> = {}) {
  const toast = createToastQueue()
  const tasks = createTaskProgress({ intervalMs: 0 })
  const options = {
    check: vi.fn(async (): Promise<NativeUpdate | null> => update),
    checkVersion: vi.fn(async (version: string): Promise<NativeUpdate> => ({
      ...update,
      version,
      downgrade: true
    })),
    download: vi.fn(async (onProgress: Parameters<NativeUpdaterOptions['download']>[0]) => {
      onProgress({ downloaded: 512, total: 1024 })
    }),
    install: vi.fn(async () => undefined),
    prepareRestart: vi.fn((install: () => Promise<boolean>) => install()),
    toast,
    tasks,
    ...overrides
  }
  const action = () => {
    const onClick = toast.snapshot()[0]?.actions?.[0]?.onClick
    if (typeof onClick !== 'function') throw new Error('missing toast action')
    return onClick({ preventDefault: vi.fn() } as unknown as MouseEvent)
  }
  return { updater: createNativeUpdater(options), options, toast, tasks, action }
}

describe('createNativeUpdater', () => {
  it('stays silent when up to date or the check fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    for (const check of [async () => null, () => Promise.reject(new Error('offline'))]) {
      const { updater, toast } = setup({ check })
      await updater.check('stable')
      expect(toast.snapshot()).toEqual([])
    }
    warn.mockRestore()
  })

  it('downloads as a background task, then offers a restart', async () => {
    let finish!: () => void
    const { updater, options, toast, tasks, action } = setup({
      download: vi.fn(async onProgress => {
        onProgress({ downloaded: 512 * 1024, total: 2 * 1024 * 1024 })
        await new Promise<void>(resolve => (finish = resolve))
      })
    })
    await updater.check('beta')
    expect(options.check).toHaveBeenCalledWith('beta')
    expect(toast.snapshot()[0]).toMatchObject({ title: 'Salp IDE 0.2.0 is available', duration: 0 })
    const downloading = action()
    await Promise.resolve()
    expect(toast.snapshot()).toEqual([])
    expect(updater.state().phase).toBe('downloading')
    expect(tasks.tasks()).toMatchObject([
      { label: 'Download Salp IDE 0.2.0', detail: '524 kB of 2.1 MB', completed: 25, total: 100 }
    ])
    finish()
    await downloading
    expect(tasks.tasks()).toEqual([])
    expect(toast.snapshot()[0]).toMatchObject({
      title: 'Salp IDE 0.2.0 is ready',
      description: 'Restart to apply the update.',
      actions: [{ label: 'Restart' }]
    })
    expect(options.install).not.toHaveBeenCalled()
  })

  it('installs only after editor state is saved or discarded', async () => {
    const prepareRestart = vi
      .fn<NativeUpdaterOptions['prepareRestart']>()
      .mockResolvedValueOnce(false)
    const { updater, options, action } = setup({ prepareRestart })
    await updater.check('stable')
    await action()
    await action()
    expect(options.install).not.toHaveBeenCalled()
    prepareRestart.mockImplementation(install => install())
    await action()
    expect(options.install).toHaveBeenCalledOnce()
  })

  it('offers retries for failed downloads and installs', async () => {
    const download = vi
      .fn<NativeUpdaterOptions['download']>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(undefined)
    const install = vi.fn<NativeUpdaterOptions['install']>().mockRejectedValueOnce(new Error('bad'))
    const { updater, toast, tasks, action } = setup({ download, install })
    await updater.check('stable')
    await action()
    expect(tasks.tasks()).toMatchObject([{ error: 'offline' }])
    expect(toast.snapshot()[0]).toMatchObject({ title: 'Could not download the update' })
    await action()
    expect(updater.state().phase).toBe('ready')
    await action()
    expect(toast.snapshot()[0]).toMatchObject({
      title: 'Could not install the update',
      actions: [{ label: 'Retry' }]
    })
    await action()
    expect(install).toHaveBeenCalledTimes(2)
  })

  it('keeps a downloaded release across channel checks that still offer it', async () => {
    const check = vi.fn(async (): Promise<NativeUpdate | null> => update)
    const { updater, toast, action } = setup({ check })
    await updater.check('stable')
    await action()
    await updater.check('nightly')
    expect(updater.state().phase).toBe('ready')
    expect(toast.snapshot()[0]?.title).toBe('Salp IDE 0.2.0 is ready')
    check.mockResolvedValue({ ...update, version: '0.3.0-nightly.1', channel: 'nightly' })
    await updater.check('nightly')
    expect(updater.state().phase).toBe('available')
    expect(toast.snapshot()[0]?.description).toContain('nightly channel')
    check.mockResolvedValue(null)
    await updater.check('stable')
    expect(toast.snapshot()).toEqual([])
  })

  it('offers downgrades only through an explicit download, without a notification', async () => {
    const downgrade = { ...update, currentVersion: '0.2.1-nightly.1', downgrade: true }
    const { updater, options, toast } = setup({ check: async () => downgrade })
    await updater.check('stable')
    expect(toast.snapshot()).toEqual([])
    expect(updater.state()).toMatchObject({ phase: 'available', update: { downgrade: true } })
    expect(options.download).not.toHaveBeenCalled()
    await updater.download()
    expect(options.download).toHaveBeenCalledOnce()
    expect(updater.state().phase).toBe('ready')
  })

  it('publishes check failures and progress for Settings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const failing = setup({ check: () => Promise.reject(new Error('offline')) })
    await failing.updater.check('stable')
    expect(failing.updater.state()).toMatchObject({
      phase: 'idle',
      checking: false,
      error: 'Error: offline'
    })
    warn.mockRestore()
    let progress: unknown
    const { updater } = setup({
      download: async onProgress => {
        onProgress({ downloaded: 1, total: 2 })
        flush()
        progress = updater.state().progress
      }
    })
    await updater.check('stable')
    await updater.download()
    expect(progress).toEqual({ downloaded: 1, total: 2 })
    expect(updater.state().progress).toBeNull()
  })

  it('does not start an old download while the host selects another channel', async () => {
    const nightly = { ...update, version: '0.3.0-nightly.1', channel: 'nightly' as const }
    const { updater, options, action, toast } = setup({
      check: async channel => (channel === 'stable' ? update : nightly)
    })
    await updater.check('stable')
    const checking = updater.check('nightly')
    await action()
    await checking
    expect(options.download).not.toHaveBeenCalled()
    expect(updater.state()).toMatchObject({ phase: 'available', checking: false, update: nightly })
    await action()
    expect(toast.snapshot()[0]?.title).toBe('Salp IDE 0.3.0-nightly.1 is ready')
  })

  it('does not install the previous release during a new check', async () => {
    const { updater, options, action } = setup()
    await updater.check('stable')
    await action()
    const checking = updater.check('nightly')
    await action()
    await checking
    expect(options.prepareRestart).not.toHaveBeenCalled()
    expect(options.install).not.toHaveBeenCalled()
  })

  it('finishes a manual version check even when the previous toast is clicked', async () => {
    let finish!: () => void
    const { updater, action, options } = setup({
      download: vi.fn(() => new Promise<void>(resolve => (finish = resolve)))
    })
    await updater.check('stable')
    const checking = updater.installVersion('0.0.9')
    const previous = action()
    await Promise.resolve()
    finish()
    await Promise.all([previous, checking])
    expect(options.download).toHaveBeenCalledOnce()
    expect(updater.state()).toMatchObject({
      checking: false,
      phase: 'ready',
      update: { version: '0.0.9' }
    })
  })

  it('downloads a confirmed exact version and reports when it is unavailable', async () => {
    const { updater, options, toast } = setup()
    await updater.installVersion('0.0.9')
    expect(options.checkVersion).toHaveBeenCalledWith('0.0.9')
    expect(options.download).toHaveBeenCalledOnce()
    expect(updater.state()).toMatchObject({ phase: 'ready', update: { version: '0.0.9' } })
    expect(toast.snapshot()[0]?.title).toBe('Salp IDE 0.0.9 is ready')
    const missing = setup({ checkVersion: () => Promise.reject(new Error('not found')) })
    await missing.updater.installVersion('9.9.9')
    expect(missing.options.download).not.toHaveBeenCalled()
    expect(missing.updater.state()).toMatchObject({
      phase: 'idle',
      checking: false,
      error: 'Error: not found'
    })
  })
})
