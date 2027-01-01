import { afterEach, expect, it, vi } from 'vite-plus/test'

const ports = vi.hoisted(() => ({ invoke: vi.fn(), ensure: vi.fn(), listen: vi.fn() }))
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => ports.invoke(...args))
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: ports.listen }))
vi.mock('./nativeProtocol', () => ({ ensureNativeProtocol: ports.ensure }))
import {
  listenNativeFileOpen,
  NATIVE_FILE_OPEN_EVENT,
  pickNativeFiles,
  pickNativeImportDirectory,
  readNativeOpenedFile,
  releaseNativeOpenedFile,
  writeNativeOpenedFile,
  type NativeOpenedFile
} from './nativeFileOpen'
import { markPageUnloading, resetPageUnloadingForTests } from './pageLifecycle'

const file: NativeOpenedFile = { id: 'grant-1', path: '/tmp/entity.json', name: 'entity.json' }

afterEach(() => {
  vi.resetAllMocks()
  resetPageUnloadingForTests()
})

it('registers the event listener before draining cold-start files', async () => {
  const dispose = vi.fn()
  let onOpen!: () => void
  ports.listen.mockImplementation(async (event, callback) => {
    expect(event).toBe(NATIVE_FILE_OPEN_EVENT)
    expect(ports.invoke).not.toHaveBeenCalled()
    onOpen = callback
    return dispose
  })
  ports.invoke.mockResolvedValueOnce([file]).mockResolvedValue([])
  const callback = vi.fn()
  const stop = await listenNativeFileOpen(callback)
  expect(callback).toHaveBeenCalledExactlyOnceWith([file])
  expect(ports.ensure).toHaveBeenCalledWith([])
  onOpen()
  await vi.waitFor(() => expect(ports.invoke).toHaveBeenCalledTimes(2))
  expect(callback).toHaveBeenCalledTimes(1)
  stop()
  expect(dispose).toHaveBeenCalledOnce()
  onOpen()
  await Promise.resolve()
  expect(ports.invoke).toHaveBeenCalledTimes(2)
})

it('preserves a warm event while the initial queue drain is in flight', async () => {
  let onOpen!: () => void
  const { promise: firstRead, resolve: resolveFirst } = Promise.withResolvers<NativeOpenedFile[]>()
  ports.listen.mockImplementation(async (_event, callback) => {
    onOpen = callback
    return vi.fn()
  })
  ports.invoke
    .mockReturnValueOnce(firstRead)
    .mockResolvedValueOnce([{ ...file, id: 'grant-2', name: 'pack.mcpack' }])
  const callback = vi.fn()
  const listening = listenNativeFileOpen(callback)
  await vi.waitFor(() => expect(ports.invoke).toHaveBeenCalledOnce())
  onOpen()
  resolveFirst([file])
  const stop = await listening
  await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(2))
  expect(callback.mock.calls[0]?.[0]).toEqual([file])
  expect(callback.mock.calls[1]?.[0]?.[0]?.name).toBe('pack.mcpack')
  stop()
})

it('serializes file batches while the consumer asynchronously imports a project', async () => {
  let onOpen!: () => void
  const { promise: gate, resolve: finishFirst } = Promise.withResolvers<void>()
  ports.listen.mockImplementation(async (_event, callback) => {
    onOpen = callback
    return vi.fn()
  })
  ports.invoke.mockResolvedValue([file])
  const callback = vi.fn().mockReturnValueOnce(gate)
  const listening = listenNativeFileOpen(callback)
  await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce())
  onOpen()
  await Promise.resolve()
  expect(ports.invoke).toHaveBeenCalledOnce()
  finishFirst()
  const stop = await listening
  await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(2))
  stop()
})

it('releases the listener if the initial drain fails', async () => {
  const dispose = vi.fn()
  ports.listen.mockResolvedValue(dispose)
  ports.invoke.mockRejectedValue({
    code: 'permission-denied',
    message: 'Denied',
    paths: [],
    causes: []
  })
  await expect(listenNativeFileOpen(vi.fn())).rejects.toMatchObject({ code: 'permission-denied' })
  expect(dispose).toHaveBeenCalledOnce()
})

it('uses grants and lossless bytes for picker, read, and save commands', async () => {
  ports.invoke
    .mockResolvedValueOnce([file])
    .mockResolvedValueOnce(new Uint8Array([0, 255, 128]).buffer)
    .mockResolvedValueOnce(undefined)
  expect(await pickNativeFiles()).toEqual([file])
  expect(await readNativeOpenedFile(file.id)).toEqual(new Uint8Array([0, 255, 128]))
  await writeNativeOpenedFile(file.id, new Uint8Array([0, 255, 128]))
  await releaseNativeOpenedFile(file.id)
  expect(ports.invoke.mock.calls).toEqual([
    ['pick_native_files', undefined, undefined],
    ['read_native_opened_file', { id: file.id }, undefined],
    [
      'write_native_opened_file',
      new Uint8Array([0, 255, 128]),
      { headers: { 'salp-opened-file': file.id } }
    ],
    ['release_native_opened_file', { id: file.id }, undefined]
  ])
})

it('selects a parent directory for importing a new native project', async () => {
  ports.invoke.mockResolvedValue('/tmp/projects')
  expect(await pickNativeImportDirectory()).toBe('/tmp/projects')
  expect(ports.invoke).toHaveBeenCalledWith('pick_native_import_directory', undefined, undefined)
})

it('does not unlisten over IPC once the page is unloading', async () => {
  const dispose = vi.fn()
  ports.listen.mockResolvedValue(dispose)
  ports.invoke.mockResolvedValue([])
  const stop = await listenNativeFileOpen(vi.fn())
  markPageUnloading()
  stop()
  expect(dispose).not.toHaveBeenCalled()
})
