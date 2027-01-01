// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const host = vi.hoisted(() => ({
  runtime: 'web' as 'web' | 'tauri',
  pick: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  release: vi.fn(async () => {}),
  listen: vi.fn()
}))
vi.mock('@salplabs/ide-runtime/browser/hub', () => ({ detectRuntimeKind: () => host.runtime }))
vi.mock('@salplabs/ide-runtime/desktop', () => ({
  pickNativeFiles: host.pick,
  readNativeOpenedFile: host.read,
  writeNativeOpenedFile: host.write,
  releaseNativeOpenedFile: host.release,
  listenNativeFileOpen: host.listen
}))

function file(name = 'cow.json', content = '{}'): File {
  return {
    name,
    type: 'application/json',
    arrayBuffer: vi.fn(async () => new TextEncoder().encode(content).buffer)
  } as unknown as File
}

function handle(name = 'cow.json', entryId: string = crypto.randomUUID()) {
  const stream = {
    write: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    abort: vi.fn(async () => {})
  }
  return {
    name,
    entryId,
    kind: 'file',
    isSameEntry: vi.fn(async (other: { entryId?: string }) => other.entryId === entryId),
    getFile: vi.fn(async () => file(name)),
    queryPermission: vi.fn(async () => 'granted'),
    requestPermission: vi.fn(async () => 'granted'),
    createWritable: vi.fn(async () => stream),
    stream
  }
}

beforeEach(() => {
  vi.resetModules()
  host.runtime = 'web'
  vi.clearAllMocks()
  delete (window as any).showOpenFilePicker
  delete (window as any).launchQueue
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('file picker', () => {
  it('keeps the selected file handle and asks for write access only when saving', async () => {
    const selected = handle()
    selected.queryPermission.mockResolvedValue('prompt')
    ;(window as any).showOpenFilePicker = vi.fn(async () => [selected])
    const { pickOpenedFiles } = await import('./fileLaunch')
    const [opened] = await pickOpenedFiles()
    expect(selected.queryPermission).not.toHaveBeenCalled()
    expect(new TextDecoder().decode(await opened!.read())).toBe('{}')
    await opened!.write(new Uint8Array([1, 2]))
    expect(selected.requestPermission).toHaveBeenCalledWith({ mode: 'readwrite' })
    expect(selected.stream.write).toHaveBeenCalledWith(new Uint8Array([1, 2]).buffer)
    expect(selected.stream.close).toHaveBeenCalledOnce()
  })

  it('propagates denied and read-only saves without silently downloading', async () => {
    const selected = handle()
    selected.queryPermission.mockResolvedValue('denied')
    selected.requestPermission.mockResolvedValue('denied')
    ;(window as any).showOpenFilePicker = async () => [selected]
    const { pickOpenedFiles } = await import('./fileLaunch')
    const [opened] = await pickOpenedFiles()
    await expect(opened!.write(new Uint8Array())).rejects.toThrow('Permission to save')
    expect(selected.createWritable).not.toHaveBeenCalled()
    selected.queryPermission.mockResolvedValue('granted')
    const readOnly = new Error('read-only filesystem')
    selected.createWritable.mockRejectedValue(readOnly)
    await expect(opened!.write(new Uint8Array())).rejects.toBe(readOnly)
  })

  it('treats picker cancellation as an empty selection and propagates other errors', async () => {
    ;(window as any).showOpenFilePicker = vi
      .fn()
      .mockRejectedValue(new DOMException('Cancelled', 'AbortError'))
    const { pickOpenedFiles } = await import('./fileLaunch')
    expect(await pickOpenedFiles()).toEqual([])
    const denied = new Error('Access denied')
    ;(window as any).showOpenFilePicker.mockRejectedValue(denied)
    await expect(pickOpenedFiles()).rejects.toBe(denied)
  })

  it('uses the input fallback and downloads saved bytes with their original filename', async () => {
    const createElement = document.createElement.bind(document)
    let downloaded: HTMLAnchorElement | undefined
    const picked = file()
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const element = createElement(tag)
      if (tag === 'input') {
        Object.defineProperty(element, 'files', { value: [picked] })
        element.click = () => element.dispatchEvent(new Event('change'))
      } else if (tag === 'a') {
        downloaded = element as HTMLAnchorElement
        element.click = vi.fn()
      }
      return element
    }) as typeof document.createElement)
    const createObjectURL = vi.fn(() => 'blob:download')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }))
    const { pickOpenedFiles } = await import('./fileLaunch')
    const { fromFile } = await import('./browserOpenedFiles')
    const [opened] = await pickOpenedFiles()
    vi.useFakeTimers()
    try {
      await opened!.write(new Uint8Array([4, 5]))
      expect(downloaded?.download).toBe('cow.json')
      expect(downloaded?.click).toHaveBeenCalledOnce()
      expect(createObjectURL).toHaveBeenCalledOnce()
      // The browser reads the blob after click returns.
      expect(revokeObjectURL).not.toHaveBeenCalled()
      vi.runAllTimers()
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:download')
    } finally {
      vi.useRealTimers()
    }
    expect(await opened!.read()).toEqual(new Uint8Array([4, 5]))
    expect(await fromFile(picked).read()).toEqual(new Uint8Array([4, 5]))
  })

  it('uses one identity for distinct picker and drop handles representing the same original file', async () => {
    const selected = handle('cow.json', 'same-original')
    const dropped = handle('cow.json', 'same-original')
    const different = handle('cow.json', 'different-original')
    ;(window as any).showOpenFilePicker = vi
      .fn()
      .mockResolvedValueOnce([selected])
      .mockResolvedValueOnce([different])
    const { pickOpenedFiles } = await import('./fileLaunch')
    const { filesFromDrop } = await import('./browserOpenedFiles')
    const [picked] = await pickOpenedFiles()
    const [fromDrop] = await filesFromDrop({
      dataTransfer: {
        files: [],
        items: [
          {
            kind: 'file',
            getAsFile: () => file(),
            getAsFileSystemHandle: () => Promise.resolve(dropped)
          }
        ]
      }
    } as unknown as DragEvent)
    expect(fromDrop!.id).toBe(picked!.id)
    expect(dropped.isSameEntry).toHaveBeenCalledWith(selected)
    const [other] = await pickOpenedFiles()
    expect(other!.id).not.toBe(picked!.id)
  })

  it('serializes identity checks so concurrent handles for one file cannot create separate owners', async () => {
    const previous = handle('cow.json', 'previous')
    const first = handle('cow.json', 'same-original')
    const second = handle('cow.json', 'same-original')
    let finishComparison!: (same: boolean) => void
    first.isSameEntry.mockReturnValueOnce(
      new Promise(resolve => {
        finishComparison = resolve
      })
    )
    ;(window as any).showOpenFilePicker = vi
      .fn()
      .mockResolvedValueOnce([previous])
      .mockResolvedValueOnce([first])
      .mockResolvedValueOnce([second])
    const { pickOpenedFiles } = await import('./fileLaunch')
    await pickOpenedFiles()
    const firstPicking = pickOpenedFiles()
    const secondPicking = pickOpenedFiles()
    await vi.waitFor(() => expect(first.isSameEntry).toHaveBeenCalledOnce())
    expect(second.isSameEntry).not.toHaveBeenCalled()
    finishComparison(false)
    const [[left], [right]] = await Promise.all([firstPicking, secondPicking])
    expect(left!.id).toBe(right!.id)
    expect(second.isSameEntry).toHaveBeenCalledWith(first)
  })

  it('keeps inaccessible identity candidates independent without rejecting the selected batch', async () => {
    const previous = handle('cow.json', 'previous')
    const inaccessible = handle('cow.json', 'unknown')
    inaccessible.isSameEntry.mockRejectedValue(new Error('Handle is no longer accessible'))
    const later = handle('later.json')
    ;(window as any).showOpenFilePicker = vi
      .fn()
      .mockResolvedValueOnce([previous])
      .mockResolvedValueOnce([inaccessible, later])
    const { pickOpenedFiles } = await import('./fileLaunch')
    const [original] = await pickOpenedFiles()
    const files = await pickOpenedFiles()
    expect(files.map(file => file.name)).toEqual(['cow.json', 'later.json'])
    expect(files[0]!.id).not.toBe(original!.id)
  })

  it('adapts native grants without using paths as file authority', async () => {
    host.runtime = 'tauri'
    host.pick.mockResolvedValue([{ id: 'grant', name: 'cow.json', path: '/Downloads/cow.json' }])
    host.read.mockResolvedValue(new Uint8Array([9]))
    const { pickOpenedFiles } = await import('./fileLaunch')
    const [opened] = await pickOpenedFiles()
    expect(await opened!.read()).toEqual(new Uint8Array([9]))
    await opened!.write(new Uint8Array([8]))
    opened!.release?.()
    opened!.release?.()
    expect(host.release).toHaveBeenCalledExactlyOnceWith('grant')
    expect(host.read).toHaveBeenCalledWith('grant')
    expect(host.write).toHaveBeenCalledWith('grant', new Uint8Array([8]))
  })
})

describe('file launches', () => {
  it('registers immediately, serializes batches and continues after an opening error', async () => {
    let consume: (params: any) => void = () => {}
    ;(window as any).launchQueue = {
      setConsumer: vi.fn(callback => {
        consume = callback
        callback({ files: [handle('first.json')] })
      })
    }
    let rejectFirst: (error: Error) => void = () => {}
    const first = new Promise<void>((_resolve, reject) => {
      rejectFirst = reject
    })
    const onFiles = vi
      .fn()
      .mockImplementationOnce(() => first)
      .mockResolvedValue(undefined)
    const onError = vi.fn()
    const { listenFileLaunch } = await import('./fileLaunch')
    const listening = listenFileLaunch(onFiles, onError)
    expect((window as any).launchQueue.setConsumer).toHaveBeenCalledOnce()
    const dispose = await listening
    await vi.waitFor(() => expect(onFiles).toHaveBeenCalledOnce())
    consume({ files: [handle('second.json')] })
    expect(onFiles).toHaveBeenCalledOnce()
    const error = new Error('First file failed')
    rejectFirst(error)
    await vi.waitFor(() => expect(onFiles).toHaveBeenCalledTimes(2))
    expect(onError).toHaveBeenCalledWith(error)
    expect(onFiles.mock.calls[1]![0][0].name).toBe('second.json')
    dispose()
  })

  it('detaches disposed callbacks while buffering later PWA launches for the next mount', async () => {
    let consume: (params: any) => void = () => {}
    ;(window as any).launchQueue = {
      setConsumer: (callback: typeof consume) => {
        consume = callback
      }
    }
    const { listenFileLaunch } = await import('./fileLaunch')
    const oldListener = vi.fn()
    const dispose = await listenFileLaunch(oldListener, vi.fn())
    dispose()
    consume({ files: [handle()] })
    await Promise.resolve()
    expect(oldListener).not.toHaveBeenCalled()
    const current = vi.fn()
    const disposeCurrent = await listenFileLaunch(current, vi.fn())
    await vi.waitFor(() => expect(current).toHaveBeenCalledOnce())
    expect(oldListener).not.toHaveBeenCalled()
    disposeCurrent()
  })

  async function pendingFileComparison() {
    const previous = handle('cow.json', 'same-original')
    const duplicate = handle('cow.json', 'same-original')
    ;(window as any).showOpenFilePicker = async () => [previous]
    type Launch = { files: ReturnType<typeof handle>[] }
    let consume: (params: Launch) => void = () => {}
    ;(window as any).launchQueue = {
      setConsumer: (callback: typeof consume) => {
        consume = callback
      }
    }
    const { promise, resolve: finishComparison } = Promise.withResolvers<boolean>()
    duplicate.isSameEntry.mockReturnValueOnce(promise)
    const { pickOpenedFiles, listenFileLaunch } = await import('./fileLaunch')
    const [picked] = await pickOpenedFiles()
    return {
      picked,
      duplicate,
      listenFileLaunch,
      finishComparison,
      consume: (params: Launch) => consume(params)
    }
  }

  it('preserves PWA batch arrival order while an earlier file identity check is pending', async () => {
    const { picked, duplicate, listenFileLaunch, finishComparison, consume } =
      await pendingFileComparison()
    const later = handle('later.json')
    const onFiles = vi.fn()
    const onError = vi.fn()
    const dispose = await listenFileLaunch(onFiles, onError)
    consume({ files: [duplicate] })
    consume({ files: [later] })
    await vi.waitFor(() => expect(duplicate.isSameEntry).toHaveBeenCalledOnce())
    expect(onFiles).not.toHaveBeenCalled()
    finishComparison(true)
    await vi.waitFor(() => expect(onFiles).toHaveBeenCalledTimes(2))
    expect(onFiles.mock.calls.map(([files]) => files[0].name)).toEqual(['cow.json', 'later.json'])
    expect(onFiles.mock.calls[0]![0][0].id).toBe(picked!.id)
    expect(onError).not.toHaveBeenCalled()
    dispose()
  })

  it('delivers normalized PWA files to the active listener if the earlier mount closes', async () => {
    const { duplicate, listenFileLaunch, finishComparison, consume } = await pendingFileComparison()
    const old = vi.fn()
    const oldError = vi.fn()
    const dispose = await listenFileLaunch(old, oldError)
    consume({ files: [duplicate] })
    await vi.waitFor(() => expect(duplicate.isSameEntry).toHaveBeenCalledOnce())
    dispose()
    const current = vi.fn().mockRejectedValue(new Error('Current file failed to open'))
    const currentError = vi.fn()
    const disposeCurrent = await listenFileLaunch(current, currentError)
    finishComparison(true)
    await vi.waitFor(() => expect(currentError).toHaveBeenCalledOnce())
    expect(current).toHaveBeenCalledOnce()
    expect(old).not.toHaveBeenCalled()
    expect(oldError).not.toHaveBeenCalled()
    disposeCurrent()
  })

  it('receives native cold launches and releases the native event listener', async () => {
    host.runtime = 'tauri'
    const unlisten = vi.fn()
    host.listen.mockImplementation(async callback => {
      callback([{ id: 'cold', name: 'cold.json', path: '/cold.json' }])
      return unlisten
    })
    const { listenFileLaunch } = await import('./fileLaunch')
    const onFiles = vi.fn()
    const dispose = await listenFileLaunch(onFiles, vi.fn())
    await vi.waitFor(() => expect(onFiles).toHaveBeenCalledOnce())
    expect(onFiles.mock.calls[0]![0][0].id).toBe('native:cold')
    dispose()
    expect(unlisten).toHaveBeenCalledOnce()
  })
})

describe('dropped files', () => {
  it('captures all protected drag items synchronously and preserves their order', async () => {
    const calls: string[] = []
    let resolveFirst: (value: unknown) => void = () => {}
    const first = new Promise(resolve => {
      resolveFirst = resolve
    })
    const firstHandle = handle('first.json')
    const secondFile = file('second.json')
    const event = {
      dataTransfer: {
        files: [],
        items: [
          {
            kind: 'file',
            getAsFile: () => {
              calls.push('file1')
              return file('first.json')
            },
            getAsFileSystemHandle: () => {
              calls.push('handle1')
              return first
            }
          },
          {
            kind: 'file',
            getAsFile: () => {
              calls.push('file2')
              return secondFile
            },
            getAsFileSystemHandle: () => {
              calls.push('handle2')
              return Promise.resolve(null)
            }
          }
        ]
      }
    } as unknown as DragEvent
    const { filesFromDrop } = await import('./browserOpenedFiles')
    const pending = filesFromDrop(event)
    expect(calls).toEqual(['file1', 'handle1', 'file2', 'handle2'])
    resolveFirst(firstHandle)
    const files = await pending
    expect(files.map(file => file.name)).toEqual(['first.json', 'second.json'])
    await files[0]!.write(new Uint8Array([1]))
    expect(firstHandle.stream.write).toHaveBeenCalledOnce()
    expect(new TextDecoder().decode(await files[1]!.read())).toBe('{}')
  })

  it('falls back to captured files on unsupported handles and ignores directories', async () => {
    const { filesFromDrop } = await import('./browserOpenedFiles')
    const files = await filesFromDrop({
      dataTransfer: {
        files: [],
        items: [
          { kind: 'string' },
          {
            kind: 'file',
            getAsFile: () => file(),
            getAsFileSystemHandle: () => Promise.reject(new Error('Unsupported'))
          },
          {
            kind: 'file',
            getAsFile: () => null,
            getAsFileSystemHandle: () => Promise.resolve({ kind: 'directory' })
          }
        ]
      }
    } as unknown as DragEvent)
    expect(files.map(file => file.name)).toEqual(['cow.json'])
  })
})
