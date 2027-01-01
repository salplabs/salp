import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'

const ports = vi.hoisted(() => ({ engine: vi.fn(), begin: vi.fn(), startServer: vi.fn() }))
vi.mock('./wasmModuleShare', () => ({
  sharedWorkspaceModule: ports.engine,
  shareWorkspaceWasmWithWorker: vi.fn()
}))
vi.mock('./webProjectHub', () => ({ beginWebStartup: ports.begin }))
vi.mock('./webLsp', () => ({ startPrebootWebLanguageServer: ports.startServer }))

import { prebootLastWebProject } from './webPreboot'

const folder = {} as FileSystemDirectoryHandle

/** The project is checked when the test says so. */
function preboot(connection: object) {
  vi.stubGlobal('navigator', { connection })
  const check = Promise.withResolvers<{ handle: FileSystemDirectoryHandle | null } | null>()
  ports.begin.mockReturnValue({ project: check.promise })
  prebootLastWebProject('last')
  return check
}

beforeEach(() => {
  vi.stubGlobal('Worker', class {})
  vi.stubGlobal('indexedDB', {})
  ports.engine.mockResolvedValue({})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('downloads the engine while the folder is still being checked', async () => {
  preboot({ saveData: false })
  expect(ports.engine).toHaveBeenCalledOnce()
  await vi.waitFor(() => expect(ports.startServer).toHaveBeenCalledOnce())
})

it('waits for a readable folder first if the user saves data', async () => {
  const check = preboot({ saveData: true })
  await new Promise(resolve => setTimeout(resolve))
  expect(ports.engine).not.toHaveBeenCalled()
  check.resolve({ handle: folder })
  await vi.waitFor(() => expect(ports.startServer).toHaveBeenCalledOnce())
  expect(ports.engine).toHaveBeenCalledOnce()
  expect(await ports.startServer.mock.calls[0]![1]).toBe(folder)
})

it.each([
  { folder: 'may not be read', checked: { handle: null } },
  { folder: 'is not listed any more', checked: null }
])('downloads nothing if the user saves data and the folder $folder', async ({ checked }) => {
  const check = preboot({ saveData: true })
  check.resolve(checked)
  await new Promise(resolve => setTimeout(resolve))
  expect(ports.engine).not.toHaveBeenCalled()
  expect(ports.startServer).not.toHaveBeenCalled()
})
