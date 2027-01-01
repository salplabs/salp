import { protocolInfoEnvelope } from './test/serviceFixtures'
import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salplabs/protocol'

const ports = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => ports.invoke(...args))
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: ports.listen }))

beforeEach(() => {
  vi.resetModules()
  ports.invoke.mockReset()
  ports.listen.mockReset()
})

it('preserves valid capabilities and rejects malformed native service metadata', async () => {
  const capabilities = {
    version: '0.1.0',
    build: true,
    session: true,
    lsp: true,
    fileSystemAccessRequired: false,
    modes: ['debug', 'production']
  }
  ports.invoke.mockImplementation(async (_command, args) =>
    args.request.request.type === 'protocolInfo'
      ? protocolInfoEnvelope({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: ['build', 'search', 'binary-overlays']
        })
      : { domain: 'project', response: { type: 'capabilities', ...capabilities } }
  )
  const { loadTauriCapabilities } = await import('./tauriAdapter')
  await expect(loadTauriCapabilities()).resolves.toMatchObject(capabilities)
  ports.invoke.mockResolvedValueOnce({
    domain: 'project',
    response: { type: 'capabilities', ...capabilities, session: 'true' }
  })
  await expect(loadTauriCapabilities()).rejects.toMatchObject({ code: 'protocol-mismatch' })
})

it('rejects an older host before filesystem access or directory selection', async () => {
  ports.invoke.mockResolvedValue(
    protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION - 1, capabilities: [] })
  )
  const adapter = await import('./tauriAdapter')
  const fs = adapter.createNativeFileSystem('/tmp/project')
  const calls = [
    () => fs.list(),
    () => fs.readText('a'),
    () => fs.readBytes('a'),
    () => fs.writeText('a', ''),
    () => fs.writeBytes('a', new Uint8Array()),
    () => fs.createFile('a'),
    () => fs.createDirectory('dir'),
    () => fs.remove('a'),
    () => fs.rename('a', 'b'),
    () => fs.copy('a', 'b'),
    () => fs.exists('a'),
    () => adapter.pickNativeProjectDirectory(),
    () => adapter.pickNativeProjectLibraryDirectory(),
    () => adapter.discoverNativeProjectFiles('/tmp/project'),
    () => adapter.loadScaffoldCatalog(),
    () => adapter.loadNativeRecentProjects()
  ]
  for (const call of calls)
    await expect(call()).rejects.toMatchObject({ code: 'protocol-mismatch' })
  expect(ports.invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch'])
})

it('checks compatibility before subscribing to terminal output or opening a process', async () => {
  ports.invoke.mockResolvedValue(
    protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION - 1, capabilities: [] })
  )
  const { openNativeTerminalSession } = await import('./tauriAdapter')
  await expect(openNativeTerminalSession('/tmp/project', () => {})).rejects.toMatchObject({
    code: 'protocol-mismatch'
  })
  expect(ports.listen).not.toHaveBeenCalled()
  expect(ports.invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch'])
})

it('requires language support before asking the native host to classify files', async () => {
  ports.invoke.mockResolvedValue(
    protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: ['build'] })
  )
  const { installRuntimeKind } = await import('./runtimeKind')
  installRuntimeKind('tauri')
  const { classifyBedrockFile } = await import('./bedrockCatalog')
  await expect(classifyBedrockFile('BP/blocks/stone.json', '{}')).rejects.toMatchObject({
    code: 'protocol-mismatch'
  })
  expect(ports.invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch'])
})

it('routes filesystem, byte writes and library data through the service', async () => {
  ports.invoke.mockImplementation(async (command, args) => {
    if (command !== 'salp_dispatch') return undefined
    const { domain, request } = args.request
    if (request.type === 'protocolInfo')
      return protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: [] })
    const value =
      request.type === 'listEntries'
        ? { type: 'entries', entries: [] }
        : request.type === 'readText'
          ? { type: 'text', contents: '' }
          : request.type === 'readBytes'
            ? { type: 'bytes', contents: new Uint8Array([1, 2]) }
            : request.type === 'pathExists'
              ? { type: 'exists', exists: true }
              : request.type === 'discoverFiles'
                ? { type: 'paths', paths: [] }
                : { type: 'empty' }
    return { domain, response: value }
  })
  const adapter = await import('./tauriAdapter')
  const fs = adapter.createNativeFileSystem('/project')
  const recent = { id: 'recent', name: 'Project', path: '/project', lastOpenedAt: 2, createdAt: 1 }
  const library = { id: 'library', name: 'Library', path: '/library', lastUsedAt: 2, createdAt: 1 }
  const calls: Array<[() => Promise<unknown>, string, Record<string, unknown>]> = [
    [() => fs.list('BP'), 'listEntries', { rootPath: '/project', path: 'BP' }],
    [() => fs.readText('BP/a.json'), 'readText', { rootPath: '/project', path: 'BP/a.json' }],
    [() => fs.readBytes('BP/a.bin'), 'readBytes', { rootPath: '/project', path: 'BP/a.bin' }],
    [
      () => fs.writeText('BP/a.json', '{}'),
      'writeText',
      { rootPath: '/project', path: 'BP/a.json', content: '{}' }
    ],
    [
      () => fs.createFile('BP/new.json', '{}').catch(() => {}),
      'createFile',
      { rootPath: '/project', path: 'BP/new.json', content: '{}' }
    ],
    [() => fs.createDirectory('BP'), 'createDirectory', { rootPath: '/project', path: 'BP' }],
    [() => fs.remove('BP/a.json'), 'removePath', { rootPath: '/project', path: 'BP/a.json' }],
    [() => fs.rename('a', 'b'), 'renamePath', { rootPath: '/project', from: 'a', to: 'b' }],
    [() => fs.copy('a', 'b'), 'copyPath', { rootPath: '/project', from: 'a', to: 'b' }],
    [() => fs.exists('a'), 'pathExists', { rootPath: '/project', path: 'a' }],
    [
      () => adapter.discoverNativeProjectFiles('/project'),
      'discoverFiles',
      { rootPath: '/project' }
    ],
    [() => adapter.saveNativeRecentProject(recent), 'saveRecent', { entry: recent }],
    [() => adapter.removeNativeRecentProject('recent'), 'removeRecent', { id: 'recent' }],
    [() => adapter.saveNativeProjectLibrary(library), 'saveLibrary', { entry: library }],
    [() => adapter.removeNativeProjectLibrary('library'), 'removeLibrary', { id: 'library' }],
    [
      () => adapter.saveNativeProjectFavorite('/project', true),
      'setFavorite',
      { path: '/project', favorite: true }
    ]
  ]
  for (const [call, command, request] of calls) {
    await call()
    expect(ports.invoke).toHaveBeenLastCalledWith(
      'salp_dispatch',
      {
        request: {
          domain: [
            'saveRecent',
            'removeRecent',
            'saveLibrary',
            'removeLibrary',
            'setFavorite'
          ].includes(command)
            ? 'hub'
            : 'fs',
          request: { type: command, ...request }
        }
      },
      undefined
    )
  }
  const bytes = new Uint8Array([1, 2])
  await fs.writeBytes('BP/a+file.bin', bytes)
  expect(ports.invoke).toHaveBeenLastCalledWith(
    'salp_dispatch',
    {
      request: {
        domain: 'fs',
        request: {
          type: 'writeBytes',
          rootPath: '/project',
          path: 'BP/a+file.bin',
          contents: bytes
        }
      }
    },
    undefined
  )
})

it('reads global extensions through the service at the shell-provided root', async () => {
  ports.invoke.mockImplementation(async (command, args) => {
    if (command === 'global_extension_root') return '/data/salp/extensions'
    const { domain, request } = args.request
    if (request.type === 'protocolInfo')
      return protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: [] })
    return { domain, response: { type: 'text', contents: '{}' } }
  })
  const { createNativeExtensionFileSystem } = await import('./tauriAdapter')
  const store = createNativeExtensionFileSystem()
  await expect(store.readText('themes/manifest.json')).resolves.toBe('{}')
  expect(ports.invoke).toHaveBeenLastCalledWith(
    'salp_dispatch',
    {
      request: {
        domain: 'fs',
        request: {
          type: 'readText',
          rootPath: '/data/salp/extensions',
          path: 'themes/manifest.json'
        }
      }
    },
    undefined
  )
})

it('sends a whole binary write batch in one framed service request', async () => {
  ports.invoke.mockImplementation(async (_command, args) =>
    args.request.request.type === 'protocolInfo'
      ? protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: [] })
      : { domain: 'fs', response: { type: 'empty' } }
  )
  const { createNativeFileSystem } = await import('./tauriAdapter')
  const fs = createNativeFileSystem('/project')
  const files = Array.from({ length: 32 }, (_, index) => ({
    path: `folder/${index}.bin`,
    bytes: new Uint8Array([0, 255, index])
  }))
  await fs.writeFiles!(files)
  const writes = ports.invoke.mock.calls.filter(
    ([, args]) => args.request.request.type === 'writeFiles'
  )
  expect(writes).toHaveLength(1)
  expect(writes[0]?.[1]).toEqual({
    request: {
      domain: 'fs',
      request: {
        type: 'writeFiles',
        rootPath: '/project',
        files: files.map(file => ({ path: file.path, contents: file.bytes }))
      }
    }
  })
})
