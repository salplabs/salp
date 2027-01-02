// @vitest-environment jsdom
import { createSignal } from '@solidjs/signals'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BuildStats } from '@salplabs/protocol'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { createLifetime } from '~/shared/owner'
import { settle } from '../../test/settle'
import { useDeviceLink } from './useDeviceLink'

const native = vi.hoisted(() => ({
  startDeviceLink: vi.fn(),
  stopDeviceLink: vi.fn(),
  deviceLinkStatus: vi.fn(),
  publishToDevices: vi.fn(),
  reportDeviceBuild: vi.fn(),
  failDeviceRequest: vi.fn(),
  listenDeviceRequests: vi.fn()
}))
vi.mock('@salplabs/ide-runtime/desktop', () => native)

const owners: ReturnType<typeof createLifetime>[] = []
afterEach(() => {
  owners.splice(0).forEach(owner => owner.dispose())
  vi.resetAllMocks()
})

const built = (filesWritten: number): BuildStats => ({
  filesWritten,
  filesCached: 0,
  filesRebuilt: 0,
  filesDiscovered: 0,
  filesOmitted: 0,
  filesPruned: 0,
  artifactHits: 0,
  artifactMisses: 0,
  inputRevision: 0,
  warnings: [],
  published: [
    { id: 'minecraft', root: '/games/com.mojang', filesWritten, filesRemoved: 0, reload: 'scripts' }
  ]
})

const opened = (locationKey: string) => ({ origin: 'native', locationKey }) as OpenedProject

function mount(
  developmentExport: () => Promise<unknown>,
  followsBuilds = true,
  project: () => OpenedProject = () => opened('/p')
) {
  const owner = createLifetime()
  owners.push(owner)
  return owner.run(() =>
    useDeviceLink({
      project,
      native: () => true,
      followsBuilds: () => followsBuilds,
      describe: () => ({ name: 'Demo', profile: 'dev', label: 'dev' }),
      developmentExport: developmentExport as never
    })
  )
}

const running = { running: true, requested: false }
const exported = (build: number) => ({
  ...running,
  export: { label: 'dev 1.0.1', files: [], revision: build + 1, build, at: 0 }
})

describe('useDeviceLink', () => {
  it('ignores a restored page after the window has closed', async () => {
    const restored = Promise.withResolvers<typeof running>()
    native.deviceLinkStatus.mockReturnValue(restored.promise)
    native.listenDeviceRequests.mockResolvedValue(() => {})
    mount(vi.fn())
    await settle()
    expect(native.deviceLinkStatus).toHaveBeenCalledOnce()
    owners.at(-1)!.dispose()
    restored.resolve(running)
    await settle()
    expect(native.listenDeviceRequests).not.toHaveBeenCalled()
  })

  it('keeps an export from a stopped page off its replacement', async () => {
    native.startDeviceLink.mockResolvedValue(running)
    native.listenDeviceRequests.mockResolvedValue(() => {})
    native.reportDeviceBuild.mockResolvedValue(undefined)
    native.publishToDevices.mockResolvedValue(exported(0))
    const first = Promise.withResolvers<unknown>()
    const link = mount(
      vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue({ label: 'New', version: '2', files: [] })
    )
    const showing = link.show()
    await settle()
    await link.stop()
    const reopening = link.show()
    await settle()
    first.resolve({ label: 'Old', version: '1', files: [] })
    await Promise.all([showing, reopening])
    expect(native.publishToDevices).toHaveBeenCalledOnce()
    expect(native.publishToDevices).toHaveBeenCalledWith('New', [], { version: '2', build: 0 })
    expect(link.status().running).toBe(true)
  })

  it('ignores a pending start after stop', async () => {
    const starting = Promise.withResolvers<typeof running>()
    native.startDeviceLink.mockReturnValue(starting.promise)
    native.listenDeviceRequests.mockResolvedValue(() => {})
    native.reportDeviceBuild.mockResolvedValue(undefined)
    const link = mount(vi.fn())
    const showing = link.show()
    await settle()
    await link.stop()
    starting.resolve(running)
    await showing
    expect(link.status().running).toBe(false)
    expect(native.listenDeviceRequests).not.toHaveBeenCalled()
  })

  it('offers the next build after a failed export', async () => {
    native.deviceLinkStatus.mockResolvedValue(running)
    native.startDeviceLink.mockResolvedValue(running)
    native.listenDeviceRequests.mockResolvedValue(() => {})
    native.reportDeviceBuild.mockResolvedValue(undefined)
    native.failDeviceRequest.mockResolvedValue(undefined)
    native.publishToDevices.mockResolvedValue(exported(1))
    const developmentExport = vi
      .fn()
      .mockRejectedValueOnce(new Error('Build failed'))
      .mockResolvedValue({ label: 'dev 1.0.1', version: '1.0.1', files: [] })
    const link = mount(developmentExport)
    await link.show()
    expect(link.error()).toBe('Build failed')
    link.beforeBuild()
    link.afterBuild(built(2), 'watch')
    await settle()
    expect(developmentExport).toHaveBeenCalledTimes(2)
    expect(native.publishToDevices).toHaveBeenCalledWith('dev 1.0.1', [], {
      version: '1.0.1',
      build: 1
    })
    expect(link.error()).toBeNull()
    expect(native.reportDeviceBuild).toHaveBeenLastCalledWith({
      project: { name: 'Demo', profile: 'dev', label: 'dev' },
      build: expect.objectContaining({ sequence: 1, phase: 'succeeded' })
    })
    // A build that changed nothing offers nothing new.
    link.afterBuild(built(0), 'manual')
    await settle()
    expect(developmentExport).toHaveBeenCalledTimes(2)
  })

  it('does not report the failed build of the project before', async () => {
    native.deviceLinkStatus.mockResolvedValue(running)
    native.startDeviceLink.mockResolvedValue(running)
    native.listenDeviceRequests.mockResolvedValue(() => {})
    native.reportDeviceBuild.mockResolvedValue(undefined)
    native.publishToDevices.mockResolvedValue(exported(1))
    const [project, setProject] = createSignal(opened('/a'))
    const link = mount(
      async () => ({ label: 'dev 1.0.1', version: '1.0.1', files: [] }),
      true,
      project
    )
    await settle()
    link.beforeBuild()
    link.afterFailure('broken manifest')
    setProject(opened('/b'))
    await settle()
    await link.show()
    expect(native.reportDeviceBuild).toHaveBeenLastCalledWith(
      expect.objectContaining({ build: expect.objectContaining({ phase: 'succeeded' }) })
    )
  })

  it('versions watch builds only once a device asks for them', async () => {
    native.deviceLinkStatus.mockResolvedValue(exported(0))
    native.startDeviceLink.mockResolvedValue(running)
    native.reportDeviceBuild.mockResolvedValue(undefined)
    let request: () => void = () => {}
    native.listenDeviceRequests.mockImplementation(async (listener: () => void) => {
      request = listener
      return () => {}
    })
    native.publishToDevices.mockImplementation(
      async (_label: string, _files: unknown, about: { build: number }) => exported(about.build)
    )
    const developmentExport = vi
      .fn()
      .mockResolvedValue({ label: 'dev 1.0.1', version: '1.0.1', files: [] })
    const link = mount(developmentExport)
    await link.show()
    expect(developmentExport).toHaveBeenCalledOnce()

    link.beforeBuild()
    link.afterBuild(built(3), 'watch')
    link.beforeBuild()
    link.afterBuild(built(1), 'watch')
    await settle()
    expect(developmentExport).toHaveBeenCalledOnce()

    request()
    await settle()
    expect(developmentExport).toHaveBeenCalledTimes(2)
    expect(native.publishToDevices).toHaveBeenLastCalledWith('dev 1.0.1', [], {
      version: '1.0.1',
      build: 2
    })

    // Building on purpose exports right away.
    link.beforeBuild()
    link.afterBuild(built(1), 'manual')
    await settle()
    expect(developmentExport).toHaveBeenCalledTimes(3)
  })

  it('answers a device that asked during a build, in release mode or once the build is dropped', async () => {
    native.deviceLinkStatus.mockResolvedValue(exported(0))
    native.startDeviceLink.mockResolvedValue(running)
    native.reportDeviceBuild.mockResolvedValue(undefined)
    let request: () => void = () => {}
    let listeners = 0
    native.listenDeviceRequests.mockImplementation(async (listener: () => void) => {
      listeners += 1
      request = listener
      return () => {}
    })
    native.publishToDevices.mockImplementation(
      async (_label: string, _files: unknown, about: { build: number }) => exported(about.build)
    )
    const developmentExport = vi
      .fn()
      .mockResolvedValue({ label: 'dev 1.0.1', version: '1.0.1', files: [] })
    const link = mount(developmentExport, false)
    // Overlapping starts share one listener, so a request exports once.
    await Promise.all([link.show(), link.show()])
    expect(listeners).toBe(1)
    const exports = developmentExport.mock.calls.length

    // Builds for other targets aren't offered on their own, but one a device asked for is.
    link.beforeBuild()
    request()
    await settle()
    expect(developmentExport).toHaveBeenCalledTimes(exports)
    link.afterBuild(built(2), 'watch')
    await settle()
    expect(developmentExport).toHaveBeenCalledTimes(exports + 1)

    // A build dropped unfinished answers with the build before it.
    native.deviceLinkStatus.mockResolvedValue(exported(0))
    link.beforeBuild()
    request()
    link.afterCancel()
    await settle()
    expect(developmentExport).toHaveBeenCalledTimes(exports + 2)
    expect(native.reportDeviceBuild).toHaveBeenLastCalledWith(
      expect.objectContaining({ build: expect.objectContaining({ phase: 'succeeded' }) })
    )
  })
})
