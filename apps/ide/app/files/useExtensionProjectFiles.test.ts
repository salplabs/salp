import { beforeEach, expect, it, vi } from 'vitest'

const applied = vi.fn(async (_plan: { writes: Array<{ path: string; text?: string }> }) => {})
let disk: Uint8Array | null = null
let document: { source: string; revision: number } | null = null
/** Paths that turn dirty while the capture reads them. */
let dirtyAfterCapture: string[] = []
let captured = false
vi.mock('@salplabs/ide-core/file-plan', () => ({ executeFilePlan: applied }))

const { useExtensionProjectFiles } = await import('./useExtensionProjectFiles')

const operation = {
  run: (work: () => unknown) => work(),
  assertCurrent() {},
  project: { fs: {}, session: {} },
  sources: { getBytes: () => null },
  fs: {
    exists: async () => {
      captured = true
      return disk !== null
    },
    readBytes: async () => disk
  }
}

function host(dirty: string[]) {
  const documents = {
    getResource: () => document && { snapshot: () => document, flush() {} },
    resources: {
      forPath: (path: string) => [
        {
          dirty: {
            get value() {
              return dirty.includes(path) || (captured && dirtyAfterCapture.includes(path))
            }
          }
        }
      ]
    }
  }
  return useExtensionProjectFiles({
    documents,
    lifetime: { capture: () => operation },
    captureFileChangeNotifications: () => () => {},
    icon: () => ({ icon: 'i-lucide-file' }),
    remove: async () => {},
    open: async () => {}
  } as unknown as Parameters<typeof useExtensionProjectFiles>[0])
}

beforeEach(() => {
  applied.mockClear()
  disk = null
  document = null
  dirtyAfterCapture = []
  captured = false
})

it('refuses to write over a file with unsaved edits', async () => {
  const signal = new AbortController().signal
  await expect(
    host(['salp/notes.txt']).write([{ path: 'salp/notes.txt', content: 'RP/a.png\n' }], signal)
  ).rejects.toThrow('Save or revert salp/notes.txt first.')
  expect(applied).not.toHaveBeenCalled()
  await host([]).write([{ path: 'salp/notes.txt', content: 'RP/a.png\n' }], signal)
  expect(applied).toHaveBeenCalledTimes(1)
})

it('edits text from the captured input, as editors read it', async () => {
  const signal = new AbortController().signal
  // A byte order mark stays, as it does in an editor.
  disk = new TextEncoder().encode('\uFEFFRP/a.png\n')
  const seen: Array<string | null> = []
  const wrote = await host([]).editText(
    'salp/notes.txt',
    current => {
      seen.push(current)
      return `${current}RP/b.png\n`
    },
    signal
  )
  expect(wrote).toBe(true)
  expect(seen).toEqual(['\uFEFFRP/a.png\n'])
  expect(applied.mock.calls[0]![0].writes).toEqual([
    expect.objectContaining({ path: 'salp/notes.txt', text: '\uFEFFRP/a.png\nRP/b.png\n' })
  ])
  // An open, saved document's text is the current text.
  document = { source: 'RP/open.png\n', revision: 3 }
  await host([]).editText('salp/notes.txt', current => `${current}RP/b.png\n`, signal)
  expect(applied.mock.calls[1]![0].writes).toEqual([
    expect.objectContaining({ text: 'RP/open.png\nRP/b.png\n' })
  ])
  document = null

  // No change writes nothing; a missing file reads as null.
  disk = null
  expect(await host([]).editText('salp/notes.txt', () => null, signal)).toBe(false)
  expect(applied).toHaveBeenCalledTimes(2)
})

it('refuses to edit text that is not UTF-8 or has unsaved edits', async () => {
  const signal = new AbortController().signal
  disk = new Uint8Array([0x52, 0x50, 0xe9])
  await expect(host([]).editText('salp/notes.txt', () => 'x', signal)).rejects.toThrow(
    '`salp/notes.txt` is not valid UTF-8'
  )
  await expect(
    host(['salp/notes.txt']).editText('salp/notes.txt', () => 'x', signal)
  ).rejects.toThrow('Save or revert salp/notes.txt first.')
  expect(applied).not.toHaveBeenCalled()
})

it('refuses edits typed while the file was being read', async () => {
  const signal = new AbortController().signal
  disk = new TextEncoder().encode('RP/a.png\n')
  dirtyAfterCapture = ['salp/notes.txt']
  await expect(
    host([]).editText('salp/notes.txt', current => `${current}x`, signal)
  ).rejects.toThrow('Save or revert salp/notes.txt first.')
  captured = false
  await expect(host([]).write([{ path: 'salp/notes.txt', content: 'x' }], signal)).rejects.toThrow(
    'Save or revert salp/notes.txt first.'
  )
  expect(applied).not.toHaveBeenCalled()
})
