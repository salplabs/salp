import { editorCatalog } from '../../test/editors'
import { whenSettled } from '~/shared/settled'
import { describe, expect, it, vi } from 'vitest'
import { createOpenedFileStore, PROJECT_ARCHIVE, type OpenedFile } from './openedFiles'

function file(id: string, name = 'cow.json', source = '{"name":"Café"}'): OpenedFile {
  return {
    id,
    name,
    read: vi.fn(async () => new TextEncoder().encode(source)),
    write: vi.fn(async () => {})
  }
}

describe('opened file ownership', () => {
  it('deduplicates host identities while keeping equal filenames independent', async () => {
    const files = createOpenedFileStore(editorCatalog().tabs)
    const first = files.add(file('first'))
    const second = files.add(file('second'))
    expect(first).not.toBe(second)
    expect(first).toMatch(/^__opened__\/[^/]+\/cow\.json$/)
    expect(files.add(file('first', 'renamed.json'))).toBe(first)
    expect(files.list()).toEqual([first, second])
    await whenSettled()
    expect(files.count()).toBe(2)
  })

  it('uses only the original basename and gives structures a confined editor path', () => {
    const files = createOpenedFileStore(editorCatalog().tabs)
    expect(files.add(file('windows', 'C:\\Downloads\\cow.json'))).toMatch(/\/cow\.json$/)
    expect(files.add(file('unix', '/Downloads/cow.json'))).toMatch(/\/cow\.json$/)
    expect(files.add(file('structure', 'tower.MCSTRUCTURE'))).toMatch(
      /^__opened__\/structures\/[^/]+\/tower\.MCSTRUCTURE$/
    )
  })

  it('reads fresh original bytes and preserves Unicode when saving source text', async () => {
    const files = createOpenedFileStore(editorCatalog().tabs)
    const opened = file('first')
    const path = files.add(opened)
    expect(await files.owner.fs.exists(path)).toBe(true)
    expect(await files.readText(path)).toBe('{"name":"Café"}')
    await files.writeText(path, '{"name":"日本語"}')
    expect(opened.write).toHaveBeenCalledWith(new TextEncoder().encode('{"name":"日本語"}'))
    const bytes = new Uint8Array([0, 255, 1])
    await files.writeBytes(path, bytes)
    expect(opened.write).toHaveBeenLastCalledWith(bytes)
    vi.mocked(opened.read).mockResolvedValueOnce(new TextEncoder().encode('changed on disk'))
    expect(await files.owner.fs.readText(path)).toBe('changed on disk')
  })

  it('keeps a byte order mark, and refuses to read bytes that are not UTF-8 as text', async () => {
    const files = createOpenedFileStore(editorCatalog().tabs)
    const opened = file('first', 'en_US.lang', '\uFEFFa=b')
    const path = files.add(opened)
    await files.writeText(path, await files.readText(path))
    expect(opened.write).toHaveBeenCalledWith(new TextEncoder().encode('\uFEFFa=b'))
    vi.mocked(opened.read).mockResolvedValueOnce(new Uint8Array([0x43, 0x61, 0x66, 0xe9]))
    await expect(files.readText(path)).rejects.toThrow('`en_US.lang` is not valid UTF-8')
  })

  it('propagates host read and save failures to the caller', async () => {
    const files = createOpenedFileStore(editorCatalog().tabs)
    const opened = file('first')
    const path = files.add(opened)
    const denied = new Error('Permission denied')
    vi.mocked(opened.read).mockRejectedValueOnce(denied)
    vi.mocked(opened.write).mockRejectedValueOnce(denied)
    await expect(files.readBytes(path)).rejects.toBe(denied)
    await expect(files.writeText(path, '{}')).rejects.toBe(denied)
  })

  it('releases all original handles on clear and admits a fresh activation', async () => {
    const files = createOpenedFileStore(editorCatalog().tabs)
    const opened = file('same-id')
    const old = files.add(opened)
    const snapshot = files.list()
    snapshot.length = 0
    expect(files.has(old)).toBe(true)
    files.clear()
    await whenSettled()
    expect(files.count()).toBe(0)
    expect(files.list()).toEqual([])
    expect(await files.owner.fs.exists(old)).toBe(false)
    await expect(files.readText(old)).rejects.toThrow('File is not open')
    expect(() => files.writeBytes(old, new Uint8Array())).toThrow('File is not open')
    const next = files.add(file('same-id'))
    expect(next).not.toBe(old)
    await whenSettled()
    expect(files.count()).toBe(1)
    expect(opened.write).not.toHaveBeenCalled()
  })
})

it('recognizes project archives case-insensitively without claiming ordinary files', () => {
  for (const name of [
    'demo.brproject',
    'demo.mcpack',
    'demo.MCADDON',
    'demo.mcworld',
    'demo.mctemplate',
    'demo.zip'
  ]) {
    expect(PROJECT_ARCHIVE.test(name), name).toBe(true)
  }
  for (const name of ['cow.json', 'demo.mcpack.json', 'demo.zip.png'])
    expect(PROJECT_ARCHIVE.test(name), name).toBe(false)
})

describe('loose file lifetime', () => {
  it('releases a registration once its last tab closes, never before its first tab', async () => {
    const files = createOpenedFileStore(editorCatalog().tabs)
    const path = files.add(file('licenses', 'THIRD-PARTY-NOTICES.txt'))
    files.retainShown(new Set())
    expect(files.isLoose(path)).toBe(true)
    files.retainShown(new Set([path]))
    files.retainShown(new Set([path]))
    expect(files.isLoose(path)).toBe(true)
    files.retainShown(new Set())
    await whenSettled()
    expect(files.isLoose(path)).toBe(false)
    expect(files.has(path)).toBe(false)
    expect(files.count()).toBe(0)
    const reopened = files.add(file('licenses', 'THIRD-PARTY-NOTICES.txt'))
    expect(reopened).not.toBe(path)
    expect(files.isLoose(reopened)).toBe(true)
  })
})
