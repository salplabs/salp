import { expect, it, vi } from 'vitest'

import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createWorkspaceDocuments } from '../../test/workspace'
import { resolveBedrockFileType } from '~/files/bedrockFileTypes'

vi.mock('@salplabs/ide-runtime/browser', () => ({
  classifyBedrockFile: async (_path: string, source: string) => {
    if (source.includes('minecraft:geometry')) return 'geometry'
    if (source.includes('particle_effect')) return 'particle'
    return null
  }
}))

function project(id: string, dispose = async () => {}) {
  return {
    id,
    name: id,
    fs: { readText: vi.fn(async () => `{"project":"${id}"}`) },
    session: { dispose: vi.fn(dispose) }
  } as unknown as OpenedProject
}

function setup() {
  const openedFiles = { clear: vi.fn() }
  const documents = createWorkspaceDocuments(openedFiles)
  const guard = vi.fn<import('./activeProject').ProjectClosing['guard']>((_, __, select) =>
    select((_, commit) => commit())
  )
  const selection = Object.assign(
    documents.activeProject,
    { guard },
    documents.activeProject.activate({ guard, reportCleanup: vi.fn() })
  )
  return { documents, openedFiles, selection, current: selection.projectNow }
}

type Selection = ReturnType<typeof setup>['selection']

const open = (selection: Selection, next: OpenedProject) =>
  selection.change({ prepare: () => next })
function askBeforeOpening(
  selection: Selection,
  confirm: (next: OpenedProject) => Promise<boolean>
) {
  selection.guard.mockImplementation((_, __, select) =>
    select(async (next, commit) => (typeof next === 'string' || (await confirm(next))) && commit())
  )
}

it('classifies a shared path from the new project after switching', async () => {
  const { selection } = setup()
  await open(selection, project('first'))
  expect(await resolveBedrockFileType('loose.json', '{"minecraft:geometry":[]}')).toBe('geometry')
  await open(selection, project('next'))
  expect(await resolveBedrockFileType('loose.json')).toBeNull()
  expect(await resolveBedrockFileType('loose.json', '{"particle_effect":{}}')).toBe('particle')
  await selection.close()
})

it('keeps the next project unavailable until real canonical documents finish draining', async () => {
  const { documents, selection, current } = setup()
  const first = project('first')
  const next = project('next')
  await open(selection, first)
  documents.openInBackground({ path: 'shared.json', content: '{"owner":"first"}' })
  const oldController = documents.controller
  const resource = documents.getResource('shared.json')!
  await resource.flush()
  let finish!: () => void
  const gate = new Promise<void>(resolve => {
    finish = resolve
  })
  const originalFlush = resource.flush
  vi.spyOn(resource, 'flush').mockImplementation(async () => {
    await gate
    await originalFlush()
  })
  const switching = open(selection, next)
  await vi.waitFor(() => expect(resource.flush).toHaveBeenCalled())
  expect(current()).toBeNull()
  expect(selection.capture()).toBeNull()
  expect(next.session.dispose).not.toHaveBeenCalled()
  finish()
  expect(await switching).toBe(true)
  expect(documents.controller).not.toBe(oldController)
  expect(documents.getResource('shared.json')).toBeUndefined()
  expect(await selection.capture()!.readText('shared.json')).toBe('{"project":"next"}')
  await selection.close()
})

it('opens the next project after a document of the previous one failed to close', async () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  const { documents, selection, current } = setup()
  const first = project('first')
  const next = project('next')
  await open(selection, first)
  documents.openInBackground({ path: 'shared.json', content: '{}' })
  const oldController = documents.controller
  const resource = documents.getResource('shared.json')!
  await resource.flush()
  vi.spyOn(resource, 'flush').mockRejectedValueOnce(new Error('Cannot flush old source'))
  documents.voxelClipboard.set({ blocks: [], size: { x: 1, y: 1, z: 1 } })
  expect(await open(selection, next)).toBe(true)
  expect(report).toHaveBeenCalledOnce()
  expect(current()).toBe(next)
  expect(first.session.dispose).toHaveBeenCalledOnce()
  expect(next.session.dispose).not.toHaveBeenCalled()
  expect(documents.voxelClipboard.get()).toBeNull()
  expect(oldController.sources.active).toBe(false)
  expect(documents.resources.list()).toEqual([])
  expect(documents.getResource('shared.json')).toBeUndefined()
  await selection.close()
})

it('keeps its documents, operations and session when the project gets another name', async () => {
  const { documents, selection, current } = setup()
  const first = project('same')
  await open(selection, first)
  const changed = vi.fn()
  const ended = vi.fn()
  selection.subscribeProjectChange(changed)
  selection.onEnd(ended)
  documents.openInBackground({ path: 'shared.json', content: '{}' })
  const { controller } = documents
  const resource = documents.getResource('shared.json')!
  await resource.commit('{"dirty":true}', { allowInvalid: true })
  const operation = selection.capture()!
  selection.rename('Renamed project')
  expect(current()).toBe(first)
  await vi.waitFor(() => expect(selection.project()?.name).toBe('Renamed project'))
  expect(changed).not.toHaveBeenCalled()
  expect(ended).not.toHaveBeenCalled()
  expect(operation.isCurrent()).toBe(true)
  expect(documents.controller).toBe(controller)
  expect(documents.getResource('shared.json')).toBe(resource)
  expect(first.session.dispose).not.toHaveBeenCalled()
  await resource.undo()
  expect(resource.source.value).toBe('{}')
  await selection.close()
})

it('never retires a live project document when only an obsolete candidate finishes', async () => {
  const { documents, selection, current } = setup()
  await open(selection, project('first'))
  const obsoleteReady = Promise.withResolvers<OpenedProject>()
  const obsolete = selection.change({ prepare: () => obsoleteReady.promise })
  const latest = project('latest')
  await open(selection, latest)
  documents.openInBackground({ path: 'shared.json', content: '{"owner":"latest"}' })
  const resource = documents.getResource('shared.json')!
  const oldCandidate = project('obsolete')
  obsoleteReady.resolve(oldCandidate)
  expect(await obsolete).toBe(false)
  expect(current()).toBe(latest)
  expect(oldCandidate.session.dispose).toHaveBeenCalledOnce()
  expect(documents.getResource('shared.json')).toBe(resource)
  expect(resource.source.value).toBe('{"owner":"latest"}')
  await selection.close()
})

it('closes files that were opened without a project when the first project opens', async () => {
  const { documents, openedFiles, selection, current } = setup()
  documents.open({
    path: '__opened__/particle.json',
    content: '{"particle_effect":{}}',
    preview: false
  })
  await documents.controller.flush()
  const loose = documents.controller
  const imported = project('imported')
  expect(await open(selection, imported)).toBe(true)
  expect(current()).toBe(imported)
  expect(documents.controller.project).toBe(imported)
  expect(loose.sources.active).toBe(false)
  expect(documents.tabs()).toEqual([])
  expect(openedFiles.clear).toHaveBeenCalledOnce()
  expect(await selection.capture()!.readText('BP/entity.json')).toBe('{"project":"imported"}')
  await selection.close()
  expect(openedFiles.clear).toHaveBeenCalledOnce()
})

it('reports the end of a project before anything of it closes, and then the next one', async () => {
  const { documents, selection } = setup()
  const first = project('first')
  const next = project('next')
  const changes: string[] = []
  selection.subscribeProjectChange((previous, current) => {
    expect(selection.project()).toBe(current)
    expect(selection.projectNow()).toBe(current)
    const isOpen = documents.controller.sources.active
    changes.push(`${previous?.id ?? '-'} to ${current?.id ?? '-'}, open: ${isOpen}`)
  })
  await open(selection, first)
  const switching = open(selection, next)
  expect(changes).toEqual(['- to first, open: true', 'first to -, open: true'])
  await switching
  await selection.close()
  expect(changes.slice(2)).toEqual(['- to next, open: true', 'next to -, open: true'])
})

it('opens only the project of the latest request, and none after closing', async () => {
  const { selection, current } = setup()
  const [a, b, c] = ['a', 'b', 'c'].map(id => project(id)) as [
    OpenedProject,
    OpenedProject,
    OpenedProject
  ]
  const firstReady = Promise.withResolvers<OpenedProject>()
  const first = selection.change({ prepare: () => firstReady.promise })
  expect(await open(selection, b)).toBe(true)
  firstReady.resolve(a)
  expect(await first).toBe(false)
  expect(current()).toBe(b)
  const lateReady = Promise.withResolvers<OpenedProject>()
  const late = selection.change({ prepare: () => lateReady.promise })
  await selection.close()
  lateReady.resolve(c)
  expect(await late).toBe(false)
  expect(current()).toBeNull()
  for (const { session } of [a, b, c]) expect(session.dispose).toHaveBeenCalledOnce()
})

it('waits for the session of the previous project when requests overlap', async () => {
  const { selection, current } = setup()
  const closed = Promise.withResolvers<void>()
  const old = project('old', () => closed.promise)
  await open(selection, old)
  const a = project('a')
  const b = project('b')
  const openingA = open(selection, a)
  const openingB = open(selection, b)
  expect(current()).toBeNull()
  await vi.waitFor(() => expect(old.session.dispose).toHaveBeenCalledOnce())
  expect(current()).toBeNull()
  closed.resolve()
  expect(await openingA).toBe(false)
  expect(await openingB).toBe(true)
  expect(current()).toBe(b)
  expect(a.session.dispose).toHaveBeenCalledOnce()
  expect(old.session.dispose).toHaveBeenCalledOnce()
})

it('opens the next project after the session of the previous one failed to close', async () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  const { selection, current } = setup()
  await open(
    selection,
    project('old', () => Promise.reject(new Error('close failed')))
  )
  const next = project('next')
  expect(await open(selection, next)).toBe(true)
  expect(report).toHaveBeenCalledOnce()
  expect(next.session.dispose).not.toHaveBeenCalled()
  expect(current()).toBe(next)
})

it.each([true, false])(
  'asks about the open project once the next one is ready (answer: %s)',
  async answer => {
    const { selection, current } = setup()
    const old = project('old')
    const next = project('next')
    await open(selection, old)
    const asked = Promise.withResolvers<boolean>()
    const confirm = vi.fn(() => asked.promise)
    askBeforeOpening(selection, confirm)
    const opening = open(selection, next)
    expect(confirm).toHaveBeenCalledExactlyOnceWith(next)
    expect(current()).toBe(old)
    asked.resolve(answer)
    expect(await opening).toBe(answer)
    expect(current()).toBe(answer ? next : old)
    expect((answer ? old : next).session.dispose).toHaveBeenCalledOnce()
    expect((answer ? next : old).session.dispose).not.toHaveBeenCalled()
  }
)

it('releases a project that is superseded while it asks, or that cannot ask', async () => {
  const { selection, current } = setup()
  const [old, a, b] = ['old', 'a', 'b'].map(id => project(id)) as [
    OpenedProject,
    OpenedProject,
    OpenedProject
  ]
  await open(selection, old)
  const asked = Promise.withResolvers<boolean>()
  askBeforeOpening(selection, async next => {
    if (next === b) throw new Error('cannot ask')
    return asked.promise
  })
  const opening = open(selection, a)
  await expect(open(selection, b)).rejects.toThrow('cannot ask')
  asked.resolve(true)
  expect(await opening).toBe(false)
  expect(current()).toBe(old)
  for (const { session } of [a, b]) expect(session.dispose).toHaveBeenCalledOnce()
  expect(old.session.dispose).not.toHaveBeenCalled()
})

it('keeps unsaved loose files and undo history when replacement is cancelled', async () => {
  const { documents, selection, openedFiles } = setup()
  documents.openInBackground({ path: '__opened__/loose.json', content: '{}' })
  const file = documents.getResource('__opened__/loose.json')!
  await file.commit('{"dirty":true}', { allowInvalid: true })
  askBeforeOpening(selection, async () => false)
  const next = project('next')
  expect(await open(selection, next)).toBe(false)
  expect(next.session.dispose).toHaveBeenCalledOnce()
  expect(openedFiles.clear).not.toHaveBeenCalled()
  expect(documents.getResource('__opened__/loose.json')).toBe(file)
  expect(file.source.value).toBe('{"dirty":true}')
  await file.undo()
  expect(file.source.value).toBe('{}')
  await selection.close()
})

it('releases both sessions when closed during a replacement prompt', async () => {
  const { selection, current } = setup()
  const old = project('old')
  const next = project('next')
  await open(selection, old)
  const answer = Promise.withResolvers<boolean>()
  askBeforeOpening(selection, () => answer.promise)
  const opening = open(selection, next)
  await selection.close()
  answer.resolve(true)
  expect(await opening).toBe(false)
  expect(current()).toBeNull()
  for (const candidate of [old, next]) expect(candidate.session.dispose).toHaveBeenCalledOnce()
})

it('shares only successful profile and target changes with drafts and leaves out one-off overwrites', async () => {
  const { selection } = setup()
  const first = project('first')
  first.session.configure = vi.fn(async () => {})
  await open(selection, first)
  await selection.configureSession(
    { profile: 'ship', targets: ['server'], overwrite: ['bp@server'] },
    'production'
  )
  expect(selection.configurationNow()).toEqual({ profile: 'ship', targets: ['server'] })
  vi.mocked(first.session.configure).mockRejectedValueOnce(new Error('busy'))
  await expect(selection.configureSession({ profile: 'dev' }, 'debug')).rejects.toThrow('busy')
  expect(selection.configurationNow()).toEqual({ profile: 'ship', targets: ['server'] })
  await open(selection, project('next'))
  expect(selection.configurationNow()).toEqual({ profile: 'dev' })
  await selection.close()
})

it('waits for the old session when a close listener opens another project', async () => {
  const { selection, current } = setup()
  const gate = Promise.withResolvers<void>()
  const old = project('old', () => gate.promise)
  const next = project('next')
  await open(selection, old)
  let opening!: Promise<boolean>
  const stop = selection.subscribeProjectChange(previous => {
    if (previous === old) opening = open(selection, next)
  })
  const closing = selection.close()
  await vi.waitFor(() => expect(old.session.dispose).toHaveBeenCalledOnce())
  expect(current()).toBeNull()
  gate.resolve()
  await closing
  expect(await opening).toBe(true)
  expect(current()).toBe(next)
  stop()
  await selection.close()
})

it('keeps the previous request when the picker is cancelled', async () => {
  const { selection, current } = setup()
  const ready = Promise.withResolvers<OpenedProject>()
  const opening = selection.change({ prepare: () => ready.promise })
  expect(await selection.change({ choose: async () => null })).toBe(false)
  const next = project('next')
  ready.resolve(next)
  expect(await opening).toBe(true)
  expect(current()).toBe(next)
  await selection.close()
})

it('reports both a failed confirmation and a failed candidate disposal once', async () => {
  const { selection } = setup()
  const failure = new Error('cannot ask')
  const disposal = new Error('cannot release')
  const next = project('next', async () => {
    throw disposal
  })
  askBeforeOpening(selection, async () => {
    throw failure
  })
  await expect(open(selection, next)).rejects.toMatchObject({ errors: [failure, disposal] })
  expect(next.session.dispose).toHaveBeenCalledOnce()
})

it('does not open a folder picked after the window closed', async () => {
  const { selection, current } = setup()
  const prepare = vi.fn(() => project('late'))
  const picked = Promise.withResolvers<typeof prepare>()
  const opening = selection.change({ choose: () => picked.promise })
  await selection.close()
  picked.resolve(prepare)
  expect(await opening).toBe(false)
  expect(prepare).not.toHaveBeenCalled()
  expect(current()).toBeNull()
})

it('keeps ordinary operations retired while the old session closes', async () => {
  const { documents, selection } = setup()
  const gate = Promise.withResolvers<void>()
  const old = project('old', () => gate.promise)
  await open(selection, old)
  const next = project('next')
  const opening = open(selection, next)
  await vi.waitFor(() => expect(old.session.dispose).toHaveBeenCalledOnce())
  const operation = documents.controller.captureOperation()
  const admitted = operation.isCurrent()
  gate.resolve()
  expect(await opening).toBe(true)
  expect(admitted).toBe(false)
  expect(operation.signal.aborted).toBe(true)
  expect(operation.isCurrent()).toBe(false)
  expect(documents.controller.project).toBe(next)
  await selection.close()
})

it('ignores a picker that returns after a newer selection has opened', async () => {
  const { selection, current } = setup()
  const prepare = vi.fn(() => project('late'))
  const picked = Promise.withResolvers<typeof prepare>()
  const opening = selection.change({ choose: () => picked.promise })
  const next = project('next')
  await open(selection, next)
  picked.resolve(prepare)
  expect(await opening).toBe(false)
  expect(prepare).not.toHaveBeenCalled()
  expect(current()).toBe(next)
  await selection.close()
})

it('allows a newer picker to finish when an earlier picker returns first', async () => {
  const { selection, current } = setup()
  const first = Promise.withResolvers<() => OpenedProject>()
  const second = Promise.withResolvers<() => OpenedProject>()
  const earlier = selection.change({ choose: () => first.promise })
  const later = selection.change({ choose: () => second.promise })
  first.resolve(() => project('first'))
  expect(await earlier).toBe(true)
  const next = project('second')
  second.resolve(() => next)
  expect(await later).toBe(true)
  expect(current()).toBe(next)
  await selection.close()
})
