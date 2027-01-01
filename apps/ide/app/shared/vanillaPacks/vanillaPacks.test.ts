import { flush } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import type {
  MinecraftEdition,
  VanillaStatus,
  VanillaVersion
} from '@salplabs/ide-runtime/protocol'
import { createVanillaPacks, type VanillaPackSource } from './vanillaPacks'
import type { VanillaSourceOptions } from '../vanillaSource'

const entry = (version: string, edition: MinecraftEdition = 'stable'): VanillaVersion => ({
  edition,
  version,
  revision: `r${version}`
})
const releases = [
  { edition: 'stable' as const, version: '1.21.60', bytes: 10, downloadUrl: 'https://x/60.zip' },
  { edition: 'stable' as const, version: '1.21.50', bytes: 10, downloadUrl: 'https://x/50.zip' },
  { edition: 'preview' as const, version: '1.22.0', bytes: 10, downloadUrl: 'https://x/p.zip' }
]
/** Stands in for the service's selection (tested in Rust): the pinned version, else the last installed. */
const statusOf = (
  installed: readonly VanillaVersion[],
  options: VanillaSourceOptions
): VanillaStatus => {
  const match = installed.findLast(
    entry =>
      entry.edition === options.edition && (!options.version || entry.version === options.version)
  )
  return {
    selected: match ? { ...match } : null,
    maxArchiveBytes: 256
  }
}
const catalog = (edition: MinecraftEdition, version: string) => ({
  version: { edition, version, revision: `r${version}` },
  files: []
})

function harness(
  settings: VanillaSourceOptions = { edition: 'stable', version: null },
  installed: VanillaVersion[] = []
) {
  const listeners = new Set<() => void>()
  const write = vi.fn(change)
  const source = {
    status: vi.fn(async (options: VanillaSourceOptions) => statusOf(installed, options)),
    releases: vi.fn(async () => releases),
    catalog: vi.fn(async (version: VanillaVersion) => catalog(version.edition, version.version)),
    download: vi.fn(async (edition: MinecraftEdition, version: string, onProgress) => {
      onProgress({ edition, version, phase: 'download', completed: 5, total: 10 })
      installed.push(entry(version, edition))
      return catalog(edition, version)
    }),
    installArchive: vi.fn(async (name: string) => {
      const match = /v([\d.]+)-full/.exec(name)
      if (!match) throw new Error(`'${name}' is not an official release ZIP`)
      installed.push(entry(match[1]!))
      return catalog('stable', match[1]!)
    })
  } satisfies VanillaPackSource
  const task = { update: vi.fn(), fail: vi.fn(), finish: vi.fn() }
  const releaseChanged = vi.fn()
  const packs = createVanillaPacks({
    releaseChanged,
    source,
    settings: {
      read: () => ({ ...settings }),
      write,
      subscribe: listener => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    },
    canDownload: () => true,
    task: () => task
  })
  /** Settings changed elsewhere, e.g. in the Settings window. */
  function change(choice: VanillaSourceOptions) {
    Object.assign(settings, choice)
    for (const listener of listeners) listener()
  }
  const state = () => {
    flush()
    return packs.state()
  }
  const dialog = () => {
    flush()
    return packs.dialog()!
  }
  return { packs, source, write, settings, installed, task, change, state, dialog, releaseChanged }
}

const zip = (name: string) => new File([new Uint8Array([1, 2, 3])], name)

describe('vanilla packs', () => {
  it('uses the release the service selects and gives the dialog its ZIP limit', async () => {
    const test = harness({ edition: 'stable', version: null })
    test.source.status.mockResolvedValueOnce({
      selected: { edition: 'stable', version: '1.21.9', revision: 'r9' },
      maxArchiveBytes: 4096
    })
    const request = test.packs.request()
    expect(test.dialog().maxArchiveBytes()).toBeNull()
    expect(await test.packs.ensure()).toEqual({
      kind: 'installed',
      version: { edition: 'stable', version: '1.21.9', revision: 'r9' }
    })
    expect(test.dialog().maxArchiveBytes()).toBe(4096)
    expect(test.source.status).toHaveBeenCalledWith({ edition: 'stable', version: null })
    test.dialog().cancel()
    expect(await request).toBe('cancelled')
  })

  it('answers the selected installed release and its catalog, checking once', async () => {
    const test = harness({ edition: 'stable', version: null })
    test.source.status.mockResolvedValue({
      selected: { edition: 'stable', version: '1.21.9', revision: 'r9' },
      maxArchiveBytes: 4096
    })
    expect(await test.packs.installedCatalog()).toEqual(catalog('stable', '1.21.9'))
    expect(await test.packs.installedRelease()).toEqual({
      edition: 'stable',
      version: '1.21.9',
      revision: 'r9'
    })
    expect(test.source.status).toHaveBeenCalledOnce()
    expect(test.source.catalog).toHaveBeenCalledExactlyOnceWith({
      edition: 'stable',
      version: '1.21.9',
      revision: 'r9'
    })
  })

  it('has no installed release or catalog while the selected one is missing', async () => {
    const test = harness({ edition: 'stable', version: '1.21.50' })
    expect(await test.packs.installedRelease()).toBeNull()
    expect(await test.packs.installedCatalog()).toBeNull()
    expect(test.source.catalog).not.toHaveBeenCalled()
  })

  it('uses the newest installed release on the other edition while the chosen one is missing', async () => {
    const test = harness({ edition: 'stable', version: null }, [entry('1.22.0', 'preview')])
    const preview = { edition: 'preview', version: '1.22.0', revision: 'r1.22.0' }
    expect(await test.packs.ensure()).toEqual({
      kind: 'installed',
      version: preview,
      fallback: true
    })
    expect(await test.packs.installedRelease()).toEqual(preview)
    expect(await test.packs.installedCatalog()).toEqual(catalog('preview', '1.22.0'))
  })

  it('prefers another installed release on the chosen edition over the other edition', async () => {
    const test = harness({ edition: 'stable', version: '1.21.60' }, [
      entry('1.22.0', 'preview'),
      entry('1.21.50')
    ])
    expect(await test.packs.ensure()).toEqual({
      kind: 'installed',
      version: { edition: 'stable', version: '1.21.50', revision: 'r1.21.50' },
      fallback: true
    })
  })

  it('reports a release switch, an install and a fallback, but not the first check', async () => {
    const test = harness({ edition: 'stable', version: null }, [
      entry('1.21.60'),
      entry('1.22.0', 'preview')
    ])
    await test.packs.ensure()
    expect(test.releaseChanged).not.toHaveBeenCalled()
    await test.packs.refresh()
    expect(test.releaseChanged).not.toHaveBeenCalled()
    test.change({ edition: 'preview', version: null })
    await vi.waitFor(() => expect(test.releaseChanged).toHaveBeenCalledOnce())
    expect(await test.packs.installedRelease()).toMatchObject({ edition: 'preview' })
    // Stable removed: the preview release stands in, which is no change.
    test.installed.splice(0, 1)
    test.change({ edition: 'stable', version: null })
    await vi.waitFor(() => expect(test.state().status).toMatchObject({ fallback: true }))
    expect(test.releaseChanged).toHaveBeenCalledOnce()
  })

  it('does nothing until it is used', () => {
    const test = harness()
    expect(test.state().status).toEqual({ kind: 'checking' })
    expect(test.source.status).not.toHaveBeenCalled()
  })

  it('asks which release to install, then installs it once for every caller', async () => {
    const test = harness({ edition: 'stable', version: '1.21.50' })
    expect(await test.packs.ensure()).toEqual({ kind: 'missing' })
    const first = test.packs.request()
    const second = test.packs.request()
    expect(test.dialog().initial).toEqual({ edition: 'stable', version: '1.21.50' })
    test.dialog().download({ edition: 'stable', version: '1.21.50' })
    expect(test.state().install).toMatchObject({ kind: 'running' })
    expect(await first).toMatchObject({ version: { version: '1.21.50' } })
    expect(await second).toBe(await first)
    expect(test.source.download).toHaveBeenCalledOnce()
    expect(test.write).not.toHaveBeenCalled()
    expect(test.state()).toMatchObject({
      status: { kind: 'installed', version: { version: '1.21.50' } },
      install: { kind: 'idle' }
    })
    expect(test.packs.dialog()).toBeNull()
  })

  it('commits another chosen release to settings only after it installed', async () => {
    const test = harness()
    const result = test.packs.request()
    test.dialog().download({ edition: 'preview', version: null })
    expect(test.write).not.toHaveBeenCalled()
    expect(await result).toMatchObject({ version: { edition: 'preview', version: '1.22.0' } })
    expect(test.write).toHaveBeenCalledExactlyOnceWith({ edition: 'preview', version: null })
    // The question's own check (nothing installed: the chosen edition, then
    // the other) and the commit; our own write is not a settings change.
    expect(test.source.status).toHaveBeenCalledTimes(3)
    expect(test.state().status).toMatchObject({
      kind: 'installed',
      version: { edition: 'preview' }
    })
  })

  it('keeps the old selection when the download after choosing fails', async () => {
    const test = harness({ edition: 'stable', version: '1.21.50' }, [entry('1.21.50')])
    await test.packs.ensure()
    test.source.download.mockRejectedValueOnce(new Error('offline'))
    const result = test.packs.request()
    test.dialog().download({ edition: 'preview', version: '1.22.0' })
    expect(await result).toBe('failed')
    expect(test.write).not.toHaveBeenCalled()
    expect(test.settings).toEqual({ edition: 'stable', version: '1.21.50' })
    expect(test.state()).toMatchObject({
      status: { kind: 'installed', version: { version: '1.21.50' } },
      install: { kind: 'failed', source: 'download', message: 'offline' }
    })
    expect(test.task.fail).toHaveBeenCalledOnce()
  })

  it('retries a failed attempt as it was', async () => {
    const test = harness()
    test.source.download.mockRejectedValueOnce(new Error('offline'))
    const result = test.packs.request()
    test.dialog().download({ edition: 'preview', version: null })
    await result
    const install = test.state().install
    if (install.kind !== 'failed') throw new Error('expected a failure')
    install.retry()
    await vi.waitFor(() => expect(test.state().install).toEqual({ kind: 'idle' }))
    expect(test.source.download).toHaveBeenLastCalledWith('preview', '1.22.0', expect.any(Function))
    expect(test.write).toHaveBeenCalledWith({ edition: 'preview', version: null })
  })

  it('shows no stale error when a later request is cancelled', async () => {
    const test = harness()
    test.source.download.mockRejectedValueOnce(new Error('offline'))
    const failed = test.packs.request()
    test.dialog().download({ edition: 'stable', version: null })
    await failed
    const cancelled = test.packs.request()
    expect(test.state().install).toEqual({ kind: 'idle' })
    test.dialog().cancel()
    expect(await cancelled).toBe('cancelled')
    expect(test.state().install).toEqual({ kind: 'idle' })
    expect(test.packs.dialog()).toBeNull()
  })

  it('clears a failure when the settings change', async () => {
    const test = harness()
    test.source.download.mockRejectedValueOnce(new Error('offline'))
    const failed = test.packs.request()
    test.dialog().download({ edition: 'stable', version: null })
    await failed
    test.change({ edition: 'preview', version: null })
    expect(test.state().install).toEqual({ kind: 'idle' })
    // The question's own check, then the changed settings, each falling back
    // to the other edition when nothing is installed.
    await vi.waitFor(() =>
      expect(test.source.status.mock.calls.map(([options]) => options.edition)).toEqual([
        'stable',
        'preview',
        'preview',
        'stable'
      ])
    )
    await vi.waitFor(() => expect(test.state().status).toEqual({ kind: 'missing' }))
  })

  it('publishes progress while a request joins the running install', async () => {
    const test = harness()
    let finish!: () => void
    test.source.download.mockImplementationOnce(async (edition, version, onProgress) => {
      onProgress({ edition, version, phase: 'download', completed: 5, total: 10 })
      await new Promise<void>(resolve => (finish = resolve))
      test.installed.push(entry(version, edition))
      return catalog(edition, version)
    })
    const first = test.packs.request()
    test.dialog().download({ edition: 'stable', version: '1.21.60' })
    await vi.waitFor(() => expect(finish).toBeDefined())
    const joined = test.packs.request()
    expect(test.packs.dialog()).toBeNull()
    expect(test.state().install).toEqual({
      kind: 'running',
      progress: { phase: 'download', completed: 5, total: 10 }
    })
    finish()
    expect(await joined).toBe(await first)
  })

  it('never lets an older cache listing replace a newer status', async () => {
    const test = harness()
    let stale!: (status: VanillaStatus) => void
    test.source.status.mockImplementationOnce(
      () => new Promise<VanillaStatus>(resolve => (stale = resolve))
    )
    const old = test.packs.refresh()
    test.installed.push(entry('1.21.60'))
    await test.packs.refresh()
    stale({ selected: null, maxArchiveBytes: 256 })
    await old
    expect(test.state().status).toMatchObject({ kind: 'installed' })
  })

  it('keeps the newer settings status when the installation check finishes last', async () => {
    const test = harness({ edition: 'stable', version: null }, [entry('1.22.0', 'preview')])
    await test.packs.ensure()
    const result = test.packs.request()
    const pending = Promise.withResolvers<VanillaStatus>()
    test.source.status.mockReturnValueOnce(pending.promise)
    test.dialog().download({ edition: 'stable', version: '1.21.60' })
    await vi.waitFor(() => expect(test.write).toHaveBeenCalledOnce())
    test.change({ edition: 'preview', version: null })
    const preview = catalog('preview', '1.22.0')
    expect(await test.packs.installedRelease()).toEqual(preview.version)
    pending.resolve(statusOf(test.installed, { edition: 'stable', version: null }))
    await result
    expect(test.state().status).toEqual({ kind: 'installed', version: preview.version })
    expect(await test.packs.installedRelease()).toEqual(preview.version)
    expect(await test.packs.installedCatalog()).toEqual(preview)
  })

  it('selects the installed ZIP even if checking the previous pin fails', async () => {
    const test = harness({ edition: 'stable', version: '1.21.60' }, [entry('1.21.60')])
    await test.packs.ensure()
    const result = test.packs.request()
    test.source.status.mockRejectedValueOnce(new Error('temporarily unavailable'))
    test.dialog().installFile(zip('bedrock-samples-v1.21.50-full.zip'))
    const installed = catalog('stable', '1.21.50')
    expect(await result).toEqual(installed)
    expect(test.settings).toEqual({ edition: 'stable', version: '1.21.50' })
    expect(await test.packs.installedRelease()).toEqual(installed.version)
  })

  it('keeps a newer preference while the ZIP checks the previous selection', async () => {
    const test = harness({ edition: 'stable', version: '1.21.60' }, [
      entry('1.21.60'),
      entry('1.22.0', 'preview')
    ])
    await test.packs.ensure()
    const result = test.packs.request()
    const pending = Promise.withResolvers<VanillaStatus>()
    test.source.status.mockReturnValueOnce(pending.promise)
    test.dialog().installFile(zip('bedrock-samples-v1.21.50-full.zip'))
    await vi.waitFor(() => expect(test.source.status).toHaveBeenCalledTimes(2))
    test.change({ edition: 'preview', version: null })
    pending.resolve(statusOf(test.installed, { edition: 'stable', version: '1.21.60' }))
    await result
    expect(test.settings).toEqual({ edition: 'preview', version: null })
    expect(await test.packs.installedRelease()).toEqual(catalog('preview', '1.22.0').version)
  })

  it('still retries the first status read after saving a new release', async () => {
    const test = harness()
    await test.packs.ensure()
    const result = test.packs.request()
    test.source.status.mockRejectedValueOnce(new Error('temporarily unavailable'))
    test.dialog().download({ edition: 'stable', version: '1.21.60' })
    await result
    expect(await test.packs.installedRelease()).toEqual(catalog('stable', '1.21.60').version)
  })

  it('installs a browser-renamed release ZIP and pins it when the settings select another', async () => {
    const test = harness({ edition: 'stable', version: '1.21.60' })
    const result = test.packs.request()
    test.dialog().installFile(zip('bedrock-samples-v1.21.50-full (1).zip'))
    expect(await result).toMatchObject({ version: { version: '1.21.50' } })
    expect(test.source.installArchive).toHaveBeenCalledWith(
      'bedrock-samples-v1.21.50-full (1).zip',
      new Uint8Array([1, 2, 3]),
      expect.any(Function)
    )
    expect(test.write).toHaveBeenCalledExactlyOnceWith({ edition: 'stable', version: '1.21.50' })
  })

  it('publishes the installed ZIP even when a refresh reads the old settings during commit', async () => {
    const test = harness({ edition: 'stable', version: '1.21.60' })
    const result = test.packs.request()
    await test.packs.ensure()
    let release!: () => void
    test.source.installArchive.mockImplementationOnce(async () => {
      test.installed.push(entry('1.21.50'))
      // The commit's first status read, for the settings as they were.
      test.source.status.mockImplementationOnce(async options => {
        await new Promise<void>(resolve => (release = resolve))
        return statusOf(test.installed, options)
      })
      return catalog('stable', '1.21.50')
    })
    test.dialog().installFile(zip('bedrock-samples-v1.21.50-full.zip'))
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    // The old settings' release is not installed; the new ZIP stands in.
    expect(await test.packs.refresh()).toEqual({
      kind: 'installed',
      version: { edition: 'stable', version: '1.21.50', revision: 'r1.21.50' },
      fallback: true
    })
    release()
    await result
    expect(test.settings).toEqual({ edition: 'stable', version: '1.21.50' })
    expect(test.state().status).toMatchObject({
      kind: 'installed',
      version: { version: '1.21.50' }
    })
  })

  it('keeps "latest" when the installed ZIP is the newest on the edition', async () => {
    const test = harness()
    const result = test.packs.request()
    test.dialog().installFile(zip('bedrock-samples-v1.21.60-full.zip'))
    await result
    expect(test.write).not.toHaveBeenCalled()
    expect(test.state().status).toMatchObject({ kind: 'installed' })
  })

  it('reports why a ZIP was refused and keeps the settings', async () => {
    const test = harness()
    test.source.installArchive.mockRejectedValueOnce(
      new Error('The release ZIP exceeds the 256 MiB limit')
    )
    const tooLarge = test.packs.request()
    test.dialog().installFile(zip('bedrock-samples-v1.21.60-full.zip'))
    expect(await tooLarge).toBe('failed')
    expect(test.state().install).toMatchObject({ message: expect.stringContaining('256 MiB') })
    const misnamed = test.packs.request()
    test.dialog().installFile(zip('release.zip'))
    expect(await misnamed).toBe('failed')
    expect(test.state().install).toMatchObject({
      kind: 'failed',
      message: "'release.zip' is not an official release ZIP"
    })
    expect(test.write).not.toHaveBeenCalled()
  })

  it('asks for another ZIP when retrying a refused one', async () => {
    const test = harness()
    test.source.installArchive.mockRejectedValueOnce(new Error('Digest mismatch'))
    const result = test.packs.request()
    test.dialog().installFile(zip('bedrock-samples-v1.21.60-full.zip'))
    expect(await result).toBe('failed')
    const install = test.state().install
    if (install.kind !== 'failed') throw new Error('expected a failure')
    expect(install.source).toBe('archive')
    install.retry()
    expect(test.source.installArchive).toHaveBeenCalledOnce()
    expect(test.state().install).toEqual({ kind: 'idle' })
    expect(test.dialog()).not.toBeNull()
    test.dialog().cancel()
  })

  it('reports an unreadable cache as an error', async () => {
    const test = harness()
    test.source.status.mockRejectedValueOnce(new Error('disk'))
    expect(await test.packs.ensure()).toEqual({ kind: 'error', message: 'disk' })
  })

  it('checks once more for a release after a failed check', async () => {
    const release = entry('1.21.60')
    const test = harness(undefined, [release])
    test.source.status.mockRejectedValueOnce(new Error('disk'))
    await test.packs.ensure()
    const reads = await Promise.all([test.packs.installedRelease(), test.packs.installedRelease()])
    expect(reads).toEqual([release, release])
    expect(test.source.status).toHaveBeenCalledTimes(2)
    expect(test.releaseChanged).toHaveBeenCalledOnce()
    expect(test.state().status).toEqual({ kind: 'installed', version: release })
  })
})
