import { createEffect, createRoot } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'

import { createProjectSelection } from '@salplabs/ide-runtime/selection'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { resolveBedrockFileType } from './bedrockFileTypes'
import { captureProjectOperation } from './projectOperation'
import { createProjectDocumentLifetime } from './projectDocumentLifetime'

vi.mock('@salplabs/ide-runtime/browser', () => ({
  classifyBedrockFile: async (_path: string, source: string) => {
    if (source.includes('minecraft:geometry')) return 'geometry'
    if (source.includes('particle_effect')) return 'particle'
    return null
  }
}))

function project(id: string): OpenedProject {
  return {
    id,
    name: id,
    fs: { readText: vi.fn(async () => `{"project":"${id}"}`) },
    session: { dispose: vi.fn(async () => {}) }
  } as unknown as OpenedProject
}

function setup() {
  const documents = createIdeDocuments()
  const lifetime = createProjectDocumentLifetime(documents)
  let current: OpenedProject | null = null
  const selection = createProjectSelection({
    current: () => current,
    publish: opened => {
      current = opened
    },
    release: opened => opened.session.dispose(),
    beforeReleaseCurrent: lifetime.beforeReleaseCurrent
  })
  return {
    documents,
    selection,
    current: () => current,
    rename: (name: string) => {
      current = { ...current!, name }
    }
  }
}

it('classifies a shared path from the new project after switching', async () => {
  const { selection } = setup()
  await selection.begin()(project('first'))
  expect(await resolveBedrockFileType('loose.json', '{"minecraft:geometry":[]}')).toBe('geometry')
  await selection.begin()(project('next'))
  expect(await resolveBedrockFileType('loose.json')).toBeNull()
  expect(await resolveBedrockFileType('loose.json', '{"particle_effect":{}}')).toBe('particle')
  await selection.close()
})

it('keeps the next project unavailable until real canonical documents finish draining', async () => {
  const { documents, selection, current } = setup()
  const first = project('first')
  const next = project('next')
  await selection.begin()(first)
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
  const switching = selection.begin()(next)
  await vi.waitFor(() => expect(resource.flush).toHaveBeenCalled())
  expect(current()).toBeNull()
  expect(captureProjectOperation(current, documents)).toBeNull()
  expect(next.session.dispose).not.toHaveBeenCalled()
  finish()
  expect(await switching).toBe(true)
  expect(documents.controller).not.toBe(oldController)
  expect(documents.getResource('shared.json')).toBeUndefined()
  expect(await captureProjectOperation(current, documents)!.readText('shared.json')).toBe(
    '{"project":"next"}'
  )
  await selection.close()
})

it('rejects admission after a real document flush failure, closes old resources and can retry', async () => {
  const { documents, selection, current } = setup()
  const first = project('first')
  const failed = project('failed')
  await selection.begin()(first)
  documents.openInBackground({ path: 'shared.json', content: '{}' })
  const oldController = documents.controller
  const resource = documents.getResource('shared.json')!
  await resource.flush()
  vi.spyOn(resource, 'flush').mockRejectedValueOnce(new Error('Cannot flush old source'))
  await expect(selection.begin()(failed)).rejects.toThrow('Could not close project')
  expect(current()).toBeNull()
  expect(first.session.dispose).toHaveBeenCalledOnce()
  expect(failed.session.dispose).toHaveBeenCalledOnce()
  expect(oldController.sources.active).toBe(false)
  expect(documents.resources.list()).toEqual([])
  expect(documents.getResource('shared.json')).toBeUndefined()
  const retry = project('retry')
  expect(await selection.begin()(retry)).toBe(true)
  expect(current()).toBe(retry)
  await selection.close()
})

it('preserves canonical source and undo history across metadata rename and build-mode reopen', async () => {
  const { documents, selection, current, rename } = setup()
  const first = project('same')
  await selection.begin()(first)
  documents.openInBackground({ path: 'shared.json', content: '{}' })
  const controller = documents.controller
  const resource = documents.getResource('shared.json')!
  await resource.commit('{"dirty":true}', { allowInvalid: true })
  rename('Renamed project')
  const mode = {
    ...current()!,
    buildMode: 'production' as const,
    session: { dispose: vi.fn(async () => {}) }
  } as unknown as OpenedProject
  expect(await selection.begin()(mode)).toBe(true)
  expect(documents.controller).toBe(controller)
  expect(documents.getResource('shared.json')).toBe(resource)
  expect(resource.dirty.value).toBe(true)
  await resource.undo()
  expect(resource.source.value).toBe('{}')
  expect(resource.dirty.value).toBe(false)
  await selection.close()
})

it('never retires a live project document when only an obsolete candidate finishes', async () => {
  const { documents, selection, current } = setup()
  await selection.begin()(project('first'))
  const obsolete = selection.begin()
  const latest = project('latest')
  await selection.begin()(latest)
  documents.openInBackground({ path: 'shared.json', content: '{"owner":"latest"}' })
  const resource = documents.getResource('shared.json')!
  const oldCandidate = project('obsolete')
  expect(await obsolete(oldCandidate)).toBe(false)
  expect(current()).toBe(latest)
  expect(oldCandidate.session.dispose).toHaveBeenCalledOnce()
  expect(documents.getResource('shared.json')).toBe(resource)
  expect(resource.source.value).toBe('{"owner":"latest"}')
  await selection.close()
})

it('admits the first project while the mounted editor still observes standalone file services', async () => {
  const { documents, selection, current } = setup()
  const standalone = { id: 'opened-files', fs: {} }
  documents.controller.bindAuthoredProject(standalone)
  documents.open({
    path: '__opened__/shape.json',
    content: '{"minecraft:geometry":[]}',
    preview: false
  })
  documents.open({
    path: '__opened__/particle.json',
    content: '{"particle_effect":{}}',
    preview: false
  })
  await documents.controller.flush()
  const retired = documents.controller
  // The mounted editor synchronously rebuilds its service ports whenever the
  // activation changes; standalone handles stay alive until retirement drains.
  const stop = createRoot(dispose => {
    let initialized = false
    createEffect(
      () => documents.activationRevision(),
      (_next, _previous) => {
        if (!initialized) {
          initialized = true
          return
        }
        ;(() => {
          documents.controller.bindAuthoredProject(standalone)
        })()
      }
    )
    return dispose
  })
  const imported = project('imported')
  try {
    expect(await selection.begin()(imported)).toBe(true)
    expect(current()).toBe(imported)
    expect(documents.controller.ownsAuthoredProject(imported)).toBe(true)
    expect(retired.sources.active).toBe(false)
    expect(documents.tabs()).toEqual([])
    expect(imported.session.dispose).not.toHaveBeenCalled()
    expect(await captureProjectOperation(current, documents)!.readText('BP/entity.json')).toBe(
      '{"project":"imported"}'
    )
  } finally {
    stop()
    await selection.close()
  }
})
