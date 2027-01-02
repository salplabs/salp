import { projectChanges } from './projectChanges'
import { WorkspaceSources } from '@salplabs/ide-core/workspace'
import { describe, expect, it, vi } from 'vitest'
import type { ProjectFileSystem, ProjectSession } from '@salplabs/ide-runtime/protocol'
import { writeProjectAsset } from './projectAssetWriter'

function fakeProject() {
  const files = new Map<string, Uint8Array>()
  const texts = new Map<string, string>()
  const directories = new Set<string>()
  const fs = {
    exists: async (path: string) => directories.has(path) || files.has(path),
    createDirectory: async (path: string) => {
      directories.add(path)
    },
    writeBytes: async (path: string, bytes: Uint8Array) => {
      files.set(path, new Uint8Array(bytes))
    },
    writeText: async (path: string, source: string) => {
      texts.set(path, source)
    }
  } as unknown as ProjectFileSystem
  const applyChanges = vi.fn(async () => undefined)
  const session = { applyChanges } as unknown as ProjectSession
  return {
    files,
    texts,
    directories,
    fs,
    session,
    applyChanges,
    sources: new WorkspaceSources()
  }
}

describe('writeProjectAsset', () => {
  it('creates parent directories, lists the new file in the index and emits its bytes once', async () => {
    const project = fakeProject()
    const notifyWorkspaceFileChange = vi.fn(async () => undefined)
    const emitAssetChange = vi.fn()
    const scheduleWatchBuild = vi.fn()
    const fileListChanged = vi.fn()

    await writeProjectAsset({
      ...project,
      path: 'RP/textures/particle/generated/halo.png',
      content: new Uint8Array([1, 2, 3]),
      kind: 'texture',
      notifyWorkspaceFileChange,
      emitAssetChange,
      scheduleWatchBuild,
      fileListChanged
    })

    expect(project.directories).toEqual(
      new Set(['RP', 'RP/textures', 'RP/textures/particle', 'RP/textures/particle/generated'])
    )
    expect([...project.files.get('RP/textures/particle/generated/halo.png')!]).toEqual([1, 2, 3])
    expect(project.applyChanges).not.toHaveBeenCalled()
    expect(emitAssetChange).toHaveBeenCalledTimes(1)
    expect(emitAssetChange).toHaveBeenCalledWith({
      path: 'RP/textures/particle/generated/halo.png',
      kind: 'texture',
      content: new Uint8Array([1, 2, 3])
    })
    expect(notifyWorkspaceFileChange).toHaveBeenCalledExactlyOnceWith(
      'RP/textures/particle/generated/halo.png',
      '',
      { emitAssetChange: false }
    )
    expect(scheduleWatchBuild).toHaveBeenCalledOnce()
    expect(fileListChanged).toHaveBeenCalledOnce()
  })

  it('does not index an image again when only its pixels change', async () => {
    const project = fakeProject()
    const fileListChanged = vi.fn()
    project.files.set('RP/textures/halo.png', new Uint8Array([1]))
    const notifyWorkspaceFileChange = vi.fn(async () => undefined)
    await writeProjectAsset({
      ...project,
      fileListChanged,
      path: 'RP/textures/halo.png',
      content: new Uint8Array([2]),
      kind: 'texture',
      notifyWorkspaceFileChange
    })
    expect(fileListChanged).not.toHaveBeenCalled()
    expect(notifyWorkspaceFileChange).not.toHaveBeenCalled()
  })

  it('copies input bytes before publishing them to subscribers', async () => {
    const project = fakeProject()
    const bytes = new Uint8Array([4, 5])
    let published: Uint8Array | undefined

    await writeProjectAsset({
      ...project,
      path: 'RP/texture.png',
      content: bytes,
      kind: 'texture',
      notifyWorkspaceFileChange: async () => undefined,
      emitAssetChange: change => {
        published = change.content
      }
    })

    bytes[0] = 99
    expect([...published!]).toEqual([4, 5])
  })

  it('persists text assets and publishes their canonical source', async () => {
    const project = fakeProject()
    const notifyWorkspaceFileChange = vi.fn(async () => undefined)
    const emitAssetChange = vi.fn()

    await writeProjectAsset({
      ...project,
      path: 'RP/textures/blocks/stone.texture_set.json',
      content: '{"format_version":"1.21.30"}',
      kind: 'texture',
      notifyWorkspaceFileChange,
      emitAssetChange
    })

    expect(project.texts.get('RP/textures/blocks/stone.texture_set.json')).toBe(
      '{"format_version":"1.21.30"}'
    )
    expect(project.applyChanges).toHaveBeenCalledWith([
      { path: 'RP/textures/blocks/stone.texture_set.json', kind: 'upsert' }
    ])
    expect(notifyWorkspaceFileChange).toHaveBeenCalledWith(
      'RP/textures/blocks/stone.texture_set.json',
      '{"format_version":"1.21.30"}',
      { emitAssetChange: false }
    )
    expect(emitAssetChange).toHaveBeenCalledWith(expect.objectContaining({ kind: 'texture' }))
  })
})

it('captures bytes before asynchronous work and suppresses stale publication', async () => {
  const project = fakeProject()
  let finish!: () => void
  let current = true
  project.fs.writeBytes = async (path, bytes) => {
    await new Promise<void>(resolve => {
      finish = resolve
    })
    project.files.set(path, bytes)
  }
  const bytes = new Uint8Array([1, 2, 3])
  const emitAssetChange = vi.fn()
  const save = writeProjectAsset({
    ...project,
    isCurrent: () => current,
    path: 'texture.png',
    content: bytes,
    kind: 'texture',
    emitAssetChange,
    notifyWorkspaceFileChange: vi.fn(async () => {})
  })
  bytes[0] = 99
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  current = false
  finish()
  await save
  expect([...project.files.get('texture.png')!]).toEqual([1, 2, 3])
  expect(emitAssetChange).not.toHaveBeenCalled()
})

it('does not schedule watch or index work after a notification outlives its project', async () => {
  const project = fakeProject()
  const scheduleWatchBuild = vi.fn()
  const fileListChanged = vi.fn()
  let current = true
  let complete!: () => void
  const pending = writeProjectAsset({
    ...project,
    isCurrent: () => current,
    path: 'RP/file.json',
    content: '{}',
    kind: 'unknown',
    notifyWorkspaceFileChange: () =>
      new Promise(resolve => {
        complete = resolve
      }),
    scheduleWatchBuild,
    fileListChanged
  })
  await vi.waitFor(() => expect(complete).toBeTypeOf('function'))
  current = false
  complete()
  await pending
  expect(scheduleWatchBuild).not.toHaveBeenCalled()
  expect(fileListChanged).not.toHaveBeenCalled()
})

it('waits for the previous session change before publishing a studio write', async () => {
  const project = fakeProject()
  const hold = Promise.withResolvers<void>()
  const earlier = projectChanges(project.session).publish(
    { fs: {} as never, notifyLsp: () => hold.promise },
    [{ kind: 'add', path: 'hold.png' }]
  )
  const writing = writeProjectAsset({
    ...project,
    path: 'a.txt',
    content: 'new',
    notifyWorkspaceFileChange: vi.fn(async () => {})
  })
  try {
    await vi.waitFor(() => expect(project.texts.has('a.txt')).toBe(true))
    expect(project.applyChanges).not.toHaveBeenCalled()
  } finally {
    hold.resolve()
    await Promise.all([earlier, writing])
  }
  expect(project.applyChanges).toHaveBeenCalledOnce()
})
