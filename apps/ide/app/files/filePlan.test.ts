import type { BuildChange, OpenedProject } from '@salplabs/ide-runtime/protocol'
import { projectChanges, trackProjectWrites } from './projectChanges'
import { editorServices } from '../../test/editorServices'
import { describe, expect, it, vi } from 'vitest'
import { encode, decode, featureProject } from '../../test/featureFixtures'
import { listFiles } from '../../test/listFiles'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createWorkspaceDocuments } from '../../test/workspace'
import { upsertLangEntries } from '@salplabs/ide-runtime/browser/shell'
import {
  createBinaryResource,
  createProjectBinaryResource
} from '~/workbench/resources/binaryResource'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { createFilePlan, prepareDraft } from './filePlan'
import { useFileMutations } from './useFileMutations'
import { captureProjectOperation, createProjectLifetime } from '~/project/projectOperation'

const LANG = 'RP/texts/en_US.lang'
const ENTITY = 'BP/entities/mud_pig.json'
const ATLAS = 'RP/textures/terrain_texture.json'
const FLIPBOOK = 'RP/textures/flipbook_textures.json'
const TEXTURE = 'RP/textures/entity/pig/mud_pig.png'

function harness(existing: Record<string, string> = {}) {
  const { files, fs, project } = featureProject(existing)
  return {
    files,
    fs,
    workspace: createTestProjectWorkspace(project),
    documents: createWorkspaceDocuments(),
    captureFileChangeNotifications: () => vi.fn(async () => undefined),
    emitAssetChange: vi.fn(),
    scheduleWatchBuild: vi.fn(),
    fileListChanged: vi.fn()
  }
}
type Harness = ReturnType<typeof harness>

/**
 * Capture a Create Feature-shaped plan (a new definition and a language
 * merge, optionally a binary), as the planner does, and return its apply.
 */
async function planned(test: Harness, options: { binary?: boolean } = {}) {
  const operation = captureProjectOperation(test.workspace.projectNow as never, test.documents)!
  const capture = createFilePlan(operation, test.documents, test)
  const lang = upsertLangEntries(await capture.readText(LANG), [
    ['entity.demo:mud_pig.name', 'Mud Pig']
  ])
  const writes = [
    { path: ENTITY, bytes: encode('{"demo": true}'), text: '{"demo": true}' },
    ...(options.binary ? [{ path: TEXTURE, bytes: new Uint8Array([1, 2, 3]) }] : []),
    { path: LANG, bytes: encode(lang), text: lang, merge: true }
  ]
  for (const write of writes) await capture.capture(write.path)
  await capture.validate()
  return {
    writes,
    apply: () => capture.apply(writes)
  }
}
const held = (test: Harness) => {
  const originalWrite = test.fs.writeBytes
  let finish!: () => void
  let waiting = false
  test.fs.writeBytes = async (path, bytes) => {
    await originalWrite(path, bytes)
    if (waiting) return
    waiting = true
    await new Promise<void>(resolve => {
      finish = resolve
    })
  }
  return {
    release: () => finish(),
    started: () => vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  }
}

describe('authored feature plan publication', () => {
  it('does not apply a plan to a different project activation', async () => {
    const test = harness({ [LANG]: 'existing=value\n' })
    const plan = await planned(test)
    await test.documents.dispose()
    await expect(plan.apply()).rejects.toThrow()
    expect(test.files.has(ENTITY)).toBe(false)
  })

  it.each(['disk', 'buffer', 'revision'] as const)(
    'rejects a changed %s merge input before writing',
    async change => {
      const test = harness({ [LANG]: 'existing=value\n' })
      if (change !== 'disk')
        test.documents.open({ path: LANG, content: 'existing=value\n', preview: false })
      const plan = await planned(test)
      if (change === 'disk') test.files.set(LANG, encode('saved=user\n'))
      else {
        const resource = test.documents.getResource(LANG)!
        await resource.commit('user=edit\n', { allowInvalid: true })
        if (change === 'revision') await resource.commit('existing=value\n', { allowInvalid: true })
      }
      await expect(plan.apply()).rejects.toThrow('changed since it was read')
      expect(test.files.has(ENTITY)).toBe(false)
    }
  )

  it('rechecks a queued plan and permits unrelated edits', async () => {
    const test = harness({ [LANG]: 'existing=value\n' })
    const plan = await planned(test)
    test.files.set('unrelated.txt', encode('user'))
    await plan.apply()
    expect(decode(test.files.get('unrelated.txt'))).toBe('user')

    const queued = harness({ [LANG]: 'existing=value\n' })
    const queuedPlan = await planned(queued)
    let release!: () => void
    const prior = queued.documents.controller.write(
      ENTITY,
      () => new Promise<void>(resolve => (release = resolve))
    )
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    const applying = queuedPlan.apply()
    queued.files.set(ENTITY, encode('new user file'))
    release()
    await prior
    await expect(applying).rejects.toThrow()
    expect(decode(queued.files.get(LANG))).toBe('existing=value\n')
  })

  it('preserves a newer canonical edit made during a physical write and compensates without publication', async () => {
    const test = harness({ [LANG]: 'existing=value\n' })
    test.documents.open({ path: LANG, content: 'existing=value\n', preview: false })
    const plan = await planned(test)
    const write = held(test)
    const applying = plan.apply()
    await write.started()
    const resource = test.documents.getResource(LANG)!
    await resource.commit('user=unsaved\n', { allowInvalid: true })
    write.release()
    await expect(applying).rejects.toThrow()
    expect(resource.source.value).toBe('user=unsaved\n')
    expect(resource.dirty.value).toBe(true)
    expect(decode(test.files.get(LANG))).toBe('existing=value\n')
    expect(test.files.has(ENTITY)).toBe(false)
    expect(test.emitAssetChange).not.toHaveBeenCalled()
    expect(test.scheduleWatchBuild).not.toHaveBeenCalled()
  })

  it('preserves a newer binary overlay admitted while a batch write is pending', async () => {
    const test = harness()
    const plan = await planned(test, { binary: true })
    const write = held(test)
    const applying = plan.apply()
    await write.started()
    const newer = new Uint8Array([9, 8, 7])
    test.documents.controller.sources.set(TEXTURE, newer)
    write.release()
    await expect(applying).rejects.toThrow()
    expect(test.documents.controller.sources.capture()).toEqual([
      { path: TEXTURE, kind: 'binary-overlay', bytes: newer }
    ])
    expect(test.files.size).toBe(0)
    expect(test.emitAssetChange).not.toHaveBeenCalled()
  })

  it('publishes a complete batch once and stages its known canonical revisions as clean', async () => {
    const test = harness({ [LANG]: 'existing=value\n' })
    test.documents.open({ path: LANG, content: 'existing=value\n', preview: false })
    const plan = await planned(test)
    test.emitAssetChange.mockImplementation(() => {
      expect(test.files.has(ENTITY)).toBe(true)
      expect(decode(test.files.get(LANG))).toContain('Mud Pig')
    })
    await plan.apply()
    const resource = test.documents.getResource(LANG)!
    expect(resource.source.value).toBe('existing=value\nentity.demo:mud_pig.name=Mud Pig\n')
    expect(resource.dirty.value).toBe(false)
    expect(resource.history.canUndo).toBe(true)
    expect(test.scheduleWatchBuild).toHaveBeenCalledOnce()
    expect(test.fileListChanged).toHaveBeenCalledOnce()
  })

  it('creates a directory shared by concurrent writes once and removes it on failure', async () => {
    const test = harness()
    const directories: string[] = []
    const exists = test.fs.exists
    test.fs.exists = async path => directories.includes(path) || (await exists(path))
    test.fs.list = async (folder = '') =>
      listFiles([...test.files.keys(), ...directories.map(path => `${path}/`)], folder)
    test.fs.createDirectory = async path => {
      await new Promise(resolve => setTimeout(resolve))
      directories.push(path)
    }
    test.fs.remove = async path => {
      const index = directories.indexOf(path)
      if (index >= 0) directories.splice(index, 1)
      else test.files.delete(path)
    }
    const operation = captureProjectOperation(test.workspace.projectNow as never, test.documents)!
    const capture = createFilePlan(operation, test.documents, test)
    const writes = ['BP/items/a.json', 'BP/items/b.json', 'BP/c.json'].map(path => ({
      path,
      text: '{}',
      bytes: encode('{}')
    }))
    for (const write of writes) await capture.capture(write.path)
    const apply = () => capture.apply(writes)
    const write = test.fs.writeBytes
    test.fs.writeBytes = async (path, bytes) => {
      if (path === 'BP/items/b.json') throw new Error('disk full')
      await write(path, bytes)
    }
    await expect(apply()).rejects.toThrow('disk full')
    expect(directories).toEqual([])
    expect(test.files.size).toBe(0)
    test.fs.writeBytes = write
    await apply()
    expect(directories).toEqual(['BP', 'BP/items'])
  })

  it('does not claim or remove a directory when mkdir failed during a concurrent creation', async () => {
    const test = harness({ [LANG]: 'existing=value\n' })
    const plan = await planned(test)
    let unowned = false
    const exists = test.fs.exists
    test.fs.exists = async path => (path === 'BP' && unowned ? true : exists(path))
    test.fs.createDirectory = async () => {
      unowned = true
      throw new Error('Directory was concurrently created; mkdir failed')
    }
    const remove = vi.spyOn(test.fs, 'remove')
    await expect(plan.apply()).rejects.toThrow()
    expect(unowned).toBe(true)
    expect(remove).not.toHaveBeenCalled()
    expect(decode(test.files.get(LANG))).toBe('existing=value\n')
  })

  it('merges an unconflicted recovered working copy and acknowledges only the generated revision', async () => {
    const test = harness({ [LANG]: 'existing=value\n' })
    test.documents.open({ path: LANG, content: 'existing=value\n', preview: false })
    const resource = test.documents.getResource(LANG)!
    await resource.restoreDraft('recovered=unsaved\n', 'existing=value\n', 'existing=value\n')
    const plan = await planned(test)
    await plan.apply()
    const merged = 'recovered=unsaved\nentity.demo:mud_pig.name=Mud Pig\n'
    expect(decode(test.files.get(LANG))).toBe(merged)
    expect(resource.source.value).toBe(merged)
    expect(resource.dirty.value).toBe(false)
    await resource.undo()
    expect(resource.source.value).toBe('recovered=unsaved\n')
    expect(resource.dirty.value).toBe(true)
  })

  it('requires a decision for a conflicted recovered text input before planning', async () => {
    const test = harness({ [LANG]: 'external=saved\n' })
    test.documents.open({ path: LANG, content: 'external=saved\n', preview: false })
    const resource = test.documents.getResource(LANG)!
    await resource.restoreDraft('recovered=unsaved\n', 'existing=value\n', 'external=saved\n')
    await expect(planned(test)).rejects.toThrow('Resolve the external file conflict')
    expect(resource.source.value).toBe('recovered=unsaved\n')
    expect(resource.sourceConflict.value).toBe(true)
    expect(test.files.has(ENTITY)).toBe(false)
  })

  it('requires a decision for a conflicted recovered binary output before planning', async () => {
    const test = harness()
    const resource = createBinaryResource({
      identity: `binary:${TEXTURE}`,
      sourcePaths: [TEXTURE],
      decode: bytes => bytes,
      encode: bytes => bytes,
      clone: bytes => bytes.slice(),
      onOverlay: ({ bytes, dirty }) =>
        test.documents.controller.sources.setDocument(TEXTURE, bytes, dirty)
    })
    const handle = test.documents.resources.acquire(resource.identity, () => resource)
    test.files.set(TEXTURE, new Uint8Array([9]))
    try {
      await resource.restoreDraft(new Uint8Array([2]), new Uint8Array([1]), new Uint8Array([9]))
      await expect(planned(test, { binary: true })).rejects.toThrow(
        'Resolve the external file conflict'
      )
      expect(resource.conflict.value).toBe(true)
      expect(test.files.get(TEXTURE)).toEqual(new Uint8Array([9]))
    } finally {
      handle.release()
    }
  })

  it('compensates when an external text conflict appears during a pending write', async () => {
    const test = harness({ [LANG]: 'existing=value\n' })
    test.documents.open({ path: LANG, content: 'existing=value\n', preview: false })
    const resource = test.documents.getResource(LANG)!
    await resource.restoreDraft('recovered=unsaved\n', 'existing=value\n', 'existing=value\n')
    const plan = await planned(test)
    const revision = resource.revision.value
    const write = held(test)
    const applying = plan.apply()
    await write.started()
    expect(await resource.applyExternal('external=changed\n')).toBe('conflict')
    expect(resource.revision.value).toBe(revision)
    write.release()
    await expect(applying).rejects.toThrow()
    expect(resource.source.value).toBe('recovered=unsaved\n')
    expect(resource.sourceConflict.value).toBe(true)
    expect(decode(test.files.get(LANG))).toBe('existing=value\n')
    expect(test.files.has(ENTITY)).toBe(false)
    expect(test.emitAssetChange).not.toHaveBeenCalled()
  })

  it('takes back a companion draft the language server was told about but nobody opened', async () => {
    const test = harness()
    const operation = captureProjectOperation(test.workspace.projectNow as never, test.documents)!
    const notify = vi.fn(async (path: string, source: string | null) => {
      if (path === FLIPBOOK && source !== null) throw new Error('server stopped')
    })
    test.captureFileChangeNotifications = () => notify as never
    const plan = createFilePlan(operation, test.documents, test)
    await plan.capture(TEXTURE)
    const drafts = [
      await prepareDraft(operation, test.documents, ATLAS, async () => '{"atlas":true}'),
      await prepareDraft(operation, test.documents, FLIPBOOK, async () => '[]')
    ]
    const writes = [{ path: TEXTURE, bytes: new Uint8Array([1]) }]
    await expect(plan.apply(writes, { drafts })).rejects.toThrow('workspace refresh')
    expect(notify.mock.calls.filter(([path]) => path === ATLAS)).toEqual([
      [ATLAS, '{"atlas":true}'],
      [ATLAS, null]
    ])
    expect(test.documents.getResource(ATLAS)).toBeUndefined()
    expect(test.workspace.projectNow().session.applyChanges).toHaveBeenLastCalledWith([
      { path: TEXTURE, kind: 'upsert' },
      { path: ATLAS, kind: 'overlay-remove' },
      { path: FLIPBOOK, kind: 'overlay-remove' }
    ])
  })
})

describe('a rename to where a document is open', () => {
  const FROM = 'BP/entities/cow.json'
  const TO = 'BP/animals/cow.json'

  function renaming() {
    const test = harness({ [FROM]: '{}' })
    const writer = useFileMutations({
      lifetime: createProjectLifetime(test.workspace as never, test.documents),
      documents: test.documents,
      publisher: test,
      updateFileReferences: async () => async () => true,
      toast: { add: vi.fn() }
    })
    const moveOnDisk = async () => {
      test.files.set(TO, test.files.get(FROM)!)
      test.files.delete(FROM)
    }
    const rename = vi.spyOn(test.fs, 'rename').mockImplementation(moveOnDisk)
    test.documents.open({ path: FROM, content: '{}', preview: false })
    return {
      ...test,
      rename,
      moveOnDisk,
      move: (path: string, to: string) => writer.applyExplorerMutation({ kind: 'rename', path, to })
    }
  }

  // The disk refuses a file that is there. These are the ones it does not know.
  it.each([
    ['file', FROM, TO],
    ['folder', 'BP/entities', 'BP/animals']
  ])('leaves a %s and both documents as they are', async (_, from, to) => {
    const { documents, move, rename } = renaming()
    await documents.getResource(FROM)!.commit('{"from":1}')
    documents.open({ path: TO, content: '{"to":1}', baseline: null, dirty: true, preview: false })
    const [moving, there] = [documents.getResource(FROM)!, documents.getResource(TO)!]
    await there.flush()

    await expect(move(from, to)).rejects.toThrow(`${TO} is still open`)
    expect(rename).not.toHaveBeenCalled()
    expect(documents.resources.forPath(FROM)).toEqual([moving])
    expect(documents.resources.forPath(TO)).toEqual([there])
    expect(moving.snapshot()).toMatchObject({ source: '{"from":1}', dirty: true })
    expect(there.snapshot()).toMatchObject({ source: '{"to":1}', dirty: true })
  })

  it.each([
    ['file', FROM, TO],
    ['folder', 'BP/entities', 'BP/animals']
  ])('moves no closed %s onto a draft that was never saved', async (_, from, to) => {
    const { documents, move, rename } = renaming()
    documents.closeDeleted(FROM)
    const draft = { content: '{"to":1}', baseline: null, dirty: true, preview: false }
    documents.open({ path: TO, ...draft })
    documents.open({ path: 'BP/animals/pig.json', ...draft })

    await expect(move(from, to)).rejects.toThrow(`${TO} is still open`)
    expect(rename).not.toHaveBeenCalled()
    documents.closeDeleted(TO, new DiscardedEdits(documents.unsavedWork.filesNow({ paths: [TO] })))
    await move(from, to)
    expect(rename).toHaveBeenCalledWith(from, to)
  })

  it('moves no closed texture onto one that was never saved', async () => {
    const { documents, files, move, rename } = renaming()
    files.set('RP/a.png', new Uint8Array([1]))
    const { resource } = documents.resources.acquire('texture:RP/b.png', () =>
      createProjectBinaryResource<Uint8Array>({
        identity: 'texture:RP/b.png',
        file: { path: 'RP/b.png' },
        decode: bytes => bytes,
        encode: async bytes => bytes,
        clone: bytes => bytes.slice(),
        services: editorServices({})
      })
    )
    await resource.restoreDraft(new Uint8Array([2]), null, null)
    await expect(move('RP/a.png', 'RP/b.png')).rejects.toThrow('RP/b.png is still open')
    expect(rename).not.toHaveBeenCalled()
  })

  it.each([
    ['file', FROM, TO],
    ['folder', 'BP/entities', 'BP/animals']
  ])('opens nothing at the new path of a %s while the disk is busy', async (_, from, to) => {
    const { documents, move, rename, moveOnDisk } = renaming()
    const moving = documents.getResource(FROM)!
    await moving.commit('{"from":1}')
    const open = () => documents.open({ path: TO, content: '{}', preview: false })
    rename.mockImplementation(async () => {
      expect(open).toThrow(`${TO} is being moved`)
      expect(() => documents.resources.acquireDocument(TO)).toThrow(`${TO} is being moved`)
      documents.open({ path: 'BP/other.json', content: '{}', preview: false })
      await moveOnDisk()
    })

    await move(from, to)
    expect(documents.resources.forPath(TO)).toEqual([moving])
    expect(documents.getResource(FROM)).toBeUndefined()
    expect(moving.snapshot()).toMatchObject({ source: '{"from":1}', dirty: true })
    expect(open().active.path).toBe(TO)
  })

  it('opens the new path again after a move has failed', async () => {
    const { documents, move, rename } = renaming()
    rename.mockRejectedValue(new Error('Disk is full'))
    await expect(move(FROM, TO)).rejects.toThrow('Disk is full')
    documents.open({ path: TO, content: '{}', preview: false })
    await expect(move(FROM, TO)).rejects.toThrow(`${TO} is still open`)
    documents.closeDeleted(TO)
    expect(() => documents.resources.acquireDocument(TO).release()).not.toThrow()
  })

  it('works once that document is closed', async () => {
    const { documents, move } = renaming()
    const moving = documents.getResource(FROM)!
    documents.open({ path: TO, content: '{}', preview: false })
    documents.closeDeleted(TO)
    await move(FROM, TO)
    expect(documents.getResource(TO)).toBe(moving)
    expect(documents.getResource(FROM)).toBeUndefined()
  })
})

it('publishes a file plan after earlier session changes have settled', async () => {
  const test = harness()
  const plan = await planned(test)
  const { session } = test.workspace.projectNow()
  const hold = Promise.withResolvers<void>()
  const earlier = projectChanges(session as never).publish(
    { fs: {} as never, notifyLsp: () => hold.promise },
    [{ kind: 'add', path: 'hold.png' }]
  )
  const applying = plan.apply()
  try {
    await vi.waitFor(() => expect(test.files.has(ENTITY)).toBe(true))
    expect(session.applyChanges).not.toHaveBeenCalled()
  } finally {
    hold.resolve()
    await Promise.all([earlier, applying])
  }
  expect(session.applyChanges).toHaveBeenCalledOnce()
})

it('keeps the file list when a plan only replaces existing files', async () => {
  const test = harness({ [LANG]: 'existing=value\n', [ENTITY]: '{}' })
  const plan = await planned(test)
  await plan.apply()
  expect(test.fileListChanged).not.toHaveBeenCalled()
})

it('keeps the language publication of a plan ahead of a subsequent save', async () => {
  const test = harness()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const seen: string[] = []
  test.captureFileChangeNotifications = () =>
    vi.fn(async () => {
      entered.resolve()
      await release.promise
      seen.push('plan')
      return undefined
    })
  const plan = await planned(test)
  const applying = plan.apply()
  await entered.promise
  const owner = projectChanges(test.workspace.projectNow().session as never)
  const saving = owner.publish(
    {
      fs: test.fs,
      notifyLsp: async () => {
        seen.push('save')
      }
    },
    [{ kind: 'save', path: ENTITY, content: 'newer' }]
  )
  await new Promise(resolve => setTimeout(resolve))
  release.resolve()
  await Promise.all([applying, saving])
  expect(seen).toEqual(['plan', 'plan', 'save'])
})

it('keeps an accepted dirty merge input when a sibling write rolls back', async () => {
  const test = harness({ [LANG]: 'original' })
  const project = test.workspace.projectNow() as unknown as OpenedProject
  const apply = project.session.applyChanges
  const build = vi.fn(async () => ({}) as never)
  project.session.build = build
  trackProjectWrites(project)
  test.documents.open({ path: LANG, content: 'original', preview: false })
  await test.documents.getResource(LANG)!.restoreDraft('dirty', 'original', 'original')
  await project.session.applyChanges([{ kind: 'overlay', path: LANG, source: 'dirty' }])
  const { writes } = await planned(test)
  const operation = captureProjectOperation(test.workspace.projectNow as never, test.documents)!
  const plan = createFilePlan(operation, test.documents, test)
  for (const write of writes) await plan.capture(write.path)
  await expect(
    plan.apply(writes, {
      onProgress(count) {
        if (count === writes.length) throw new Error('interrupted')
      }
    })
  ).rejects.toThrow('interrupted')
  expect(decode(test.files.get(LANG))).toBe('original')
  await project.session.build(undefined, { tracked: true })
  expect(apply).toHaveBeenCalledTimes(1)
  expect(build).toHaveBeenCalledWith(undefined, { tracked: false })
})

it('retires unclaimed overlays before a waiting build even if the command is cancelled during publication', async () => {
  const test = harness()
  const project = test.workspace.projectNow() as unknown as OpenedProject
  const calls: string[] = []
  project.session.build = vi.fn(async () => {
    calls.push('build')
    return {} as never
  })
  project.session.applyChanges = vi.fn(async (changes: BuildChange[]) => {
    calls.push(
      changes.some(c => typeof c !== 'string' && c.kind === 'overlay-remove') ? 'recover' : 'send'
    )
    return { revision: 1, changed: [] }
  })
  trackProjectWrites(project)
  const operation = captureProjectOperation(test.workspace.projectNow as never, test.documents)!
  let active = true
  let build: Promise<unknown> | undefined
  test.captureFileChangeNotifications = () =>
    vi.fn(async () => {
      if (active) {
        active = false
        build = project.session.build()
      }
      return undefined
    })
  const plan = createFilePlan(operation, test.documents, test)
  await plan.capture(TEXTURE)
  const draft = await prepareDraft(operation, test.documents, ATLAS, async () => '{}')
  await expect(
    plan.apply([{ path: TEXTURE, bytes: new Uint8Array([1]) }], {
      drafts: [draft],
      isCurrent: () => active
    })
  ).rejects.toThrow('workspace refresh')
  await build
  expect(calls).toEqual(['send', 'recover', 'build'])
})
