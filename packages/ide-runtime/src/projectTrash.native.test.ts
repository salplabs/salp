import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salpland/protocol'
import {
  listProjectTrash,
  purgeProjectTrash,
  restoreProjectTrash,
  trashProjectPath
} from './projectTrash'
import { protocolInfoEnvelope } from './test/serviceFixtures'

const ports = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => ports.invoke(...args))
}))

let root: string
let fail: ((type: string, path: string) => boolean) | undefined
beforeEach(async () => {
  vi.resetModules()
  root = await mkdtemp(join(tmpdir(), 'salp-trash-native-qa-'))
  fail = undefined
  // The production native adapter and typed IPC client run against an owned,
  // real disk fixture. This shim replaces Tauri, not the Trash or FS adapter.
  ports.invoke.mockImplementation(async (command, args) => {
    expect(command).toBe('salp_dispatch')
    const { domain, request } = args.request
    if (request.type === 'protocolInfo')
      return protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: [] })
    expect(domain).toBe('fs')
    expect(request.rootPath).toBe(root)
    const path = resolve(root, request.path || '.')
    const rel = relative(root, path)
    if (rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('Fixture path escaped its root')
    if (fail?.(request.type, request.path))
      throw new Error('Disposable native fixture permission denied')
    let response: Record<string, unknown> = { type: 'empty' }
    switch (request.type) {
      case 'listEntries':
        response = {
          type: 'entries',
          entries: (await readdir(path, { withFileTypes: true })).map(entry => ({
            name: entry.name,
            path: request.path ? `${request.path}/${entry.name}` : entry.name,
            kind: entry.isDirectory() ? 'directory' : 'file'
          }))
        }
        break
      case 'readText':
        response = { type: 'text', contents: await readFile(path, 'utf8') }
        break
      case 'readBytes':
        response = { type: 'bytes', contents: new Uint8Array(await readFile(path)) }
        break
      case 'writeText':
        await writeFile(path, request.content)
        break
      case 'writeBytes':
        await writeFile(path, request.contents)
        break
      case 'createDirectory':
        await mkdir(path, { recursive: true })
        break
      case 'removePath':
        await rm(path, { recursive: true })
        break
      case 'pathExists': {
        let exists = true
        try {
          await stat(path)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false
          else throw error
        }
        response = { type: 'exists', exists }
        break
      }
      default:
        throw new Error(`Unexpected fixture request: ${request.type}`)
    }
    return { domain, response }
  })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function open() {
  return (await import('./tauriAdapter')).createNativeFileSystem(root)
}

describe('Project Trash through native IPC and a disposable disk project', () => {
  it('reopens persisted file/directory/binary retention and restores original and alternate paths', async () => {
    let fs = await open()
    await fs.createDirectory('BP/folder/empty')
    await fs.writeText('BP/folder/saved.json', '{"saved":true}')
    await fs.writeBytes('BP/folder/image.bin', Uint8Array.from([0, 128, 255, 0]))
    await fs.writeText('BP/loose.json', 'loose')
    const folder = await trashProjectPath(fs, 'BP/folder')
    const file = await trashProjectPath(fs, 'BP/loose.json')
    expect(await fs.exists('BP/folder')).toBe(false)
    expect(await fs.exists('BP/loose.json')).toBe(false)
    fs = await open()
    expect((await listProjectTrash(fs)).entries.map(entry => entry.id).sort()).toEqual(
      [folder.id, file.id].sort()
    )
    await restoreProjectTrash(fs, folder.id)
    await restoreProjectTrash(fs, file.id, { to: 'alternate/nested/loose.json' })
    expect(await readFile(join(root, 'BP/folder/saved.json'), 'utf8')).toBe('{"saved":true}')
    expect([...(await readFile(join(root, 'BP/folder/image.bin')))]).toEqual([0, 128, 255, 0])
    expect((await stat(join(root, 'BP/folder/empty'))).isDirectory()).toBe(true)
    expect(await readFile(join(root, 'alternate/nested/loose.json'), 'utf8')).toBe('loose')
    expect((await listProjectTrash(fs)).entries).toEqual([])
  })

  it('reports occupied and failed native restores without overwriting or losing recovery', async () => {
    let fs = await open()
    await fs.writeText('original.json', 'retained')
    const entry = await trashProjectPath(fs, 'original.json')
    await fs.writeText('original.json', 'newer')
    await expect(restoreProjectTrash(fs, entry.id)).rejects.toThrow('occupied')
    fail = (type, path) => type === 'writeBytes' && path === 'alternate.json'
    await expect(restoreProjectTrash(fs, entry.id, { to: 'alternate.json' })).rejects.toThrow(
      'Trash copy is retained'
    )
    expect(await readFile(join(root, 'original.json'), 'utf8')).toBe('newer')
    fs = await open()
    expect((await listProjectTrash(fs)).entries[0]?.id).toBe(entry.id)
    fail = undefined
    await restoreProjectTrash(fs, entry.id, { to: 'alternate.json' })
    expect(await readFile(join(root, 'alternate.json'), 'utf8')).toBe('retained')
  })

  it('never falls through failed native retention or removal to permanent deletion', async () => {
    const fs = await open()
    await fs.writeText('saved.json', 'keep')
    fail = (type, path) => type === 'writeBytes' && path.endsWith('/payload')
    await expect(trashProjectPath(fs, 'saved.json')).rejects.toThrow('permission denied')
    expect(await readFile(join(root, 'saved.json'), 'utf8')).toBe('keep')
    const incomplete = (await listProjectTrash(fs)).entries[0]!
    await expect(restoreProjectTrash(fs, incomplete.id)).rejects.toThrow('incomplete')
    fail = (type, path) => type === 'removePath' && path === 'saved.json'
    await expect(trashProjectPath(fs, 'saved.json')).rejects.toThrow('permission denied')
    expect(await readFile(join(root, 'saved.json'), 'utf8')).toBe('keep')
    const listing = await listProjectTrash(fs)
    expect(listing.entries.some(entry => entry.state === 'retained')).toBe(true)
    fail = undefined
    for (const entry of listing.entries) await purgeProjectTrash(fs, entry.id)
    expect((await listProjectTrash(fs)).entries).toEqual([])
    expect(await readFile(join(root, 'saved.json'), 'utf8')).toBe('keep')
  })
})
