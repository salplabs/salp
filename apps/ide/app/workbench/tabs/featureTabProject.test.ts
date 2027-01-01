import { whenSettled } from '~/shared/settled'
import { trackLifetimes } from '../../../test/lifetimes'
import { createEffect, createSignal } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'

import type { FeatureGroup } from '@salplabs/ide-runtime/protocol'
import { testFeatureView } from '../../../test/featureView'
import { useFeatureTabProject } from './featureTabProject'

function graph(name: string): FeatureGroup[] {
  return [
    {
      seedPath: `${name}.json`,
      seedIdentifier: `demo:${name}`,
      members: [
        { path: `${name}.json`, kind: 'entity', role: 'seed', identifiers: [`demo:${name}`] },
        { path: 'shared.ts', kind: 'file', role: 'imported', identifiers: [] }
      ]
    }
  ]
}
const newLifetime = trackLifetimes()
function setup() {
  const scope = newLifetime()
  const [owner, writeOwner] = createSignal<object | null>({})
  const [revision, writeRevision] = createSignal('1')
  const [ready, writeReady] = createSignal(true)
  const [indexError, writeIndexError] = createSignal<string | null>(null)
  let accepted = { owner: owner(), revision: '1', ready: true, error: null as string | null }
  const setOwner = (value: object | null) => {
    accepted = { ...accepted, owner: value }
    writeOwner(value)
  }
  const setRevision = (value: string) => {
    accepted = { ...accepted, revision: value }
    writeRevision(value)
  }
  const setReady = (value: boolean) => {
    accepted = { ...accepted, ready: value }
    writeReady(value)
  }
  const setIndexError = (value: string | null) => {
    accepted = { ...accepted, error: value }
    writeIndexError(value)
  }
  const listGroups = vi.fn<() => Promise<FeatureGroup[]>>(async () => graph('cow'))
  const loadFeatureView = vi.fn(async () => testFeatureView)
  const project = scope.run(() =>
    useFeatureTabProject({
      owner: () => owner(),
      revision: () => revision(),
      ready: () => ready(),
      indexError: () => indexError(),
      captureRequest: () => {
        const value = accepted
        return value.owner && value.ready && !value.error
          ? {
              owner: value.owner,
              revision: value.revision,
              isCurrent: () =>
                accepted.owner === value.owner &&
                accepted.revision === value.revision &&
                accepted.ready &&
                !accepted.error
            }
          : null
      },
      importsState: () => 'not-built',
      packRoots: () => ({ behaviorPack: 'BP' }),
      listGroups,
      loadFeatureView,
      openFile: async () => null,
      isDirty: () => false
    })
  )!
  return {
    project,
    setOwner,
    setRevision,
    setReady,
    setIndexError,
    listGroups,
    loadFeatureView,
    scope
  }
}

describe('feature tab project catalog', () => {
  it('stays lazy, coalesces concurrent groups and caches a completed project revision', async () => {
    const { project, listGroups, loadFeatureView } = setup()
    expect(listGroups).not.toHaveBeenCalled()
    expect(loadFeatureView).not.toHaveBeenCalled()
    const gate = Promise.withResolvers<FeatureGroup[]>()
    listGroups.mockReturnValueOnce(gate.promise)
    const first = project.refresh()
    const second = project.refresh()
    expect(first).toBe(second)
    expect(project.snapshot().loading).toBe(true)
    await vi.waitFor(() => expect(listGroups).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(project.loading()).toBe(true))
    gate.resolve(graph('cow'))
    await first
    expect(project.groups()[0]).toMatchObject({
      label: 'demo:cow',
      category: 'Entities',
      paths: ['cow.json', 'shared.ts']
    })
    expect(project.loading()).toBe(false)
    await project.refresh()
    expect(listGroups).toHaveBeenCalledOnce()
    await project.refresh(true)
    expect(listGroups).toHaveBeenCalledTimes(2)
  })

  it('keeps a request current when reactive dependencies change without changing its ownership values', async () => {
    const scope = newLifetime()
    const [dependency, setDependency] = createSignal({ groupId: 'left' })
    const owner = {}
    const gate = Promise.withResolvers<FeatureGroup[]>()
    const listGroups = vi.fn(() => gate.promise)
    const project = scope.run(() =>
      useFeatureTabProject({
        owner: () => {
          void dependency()
          return owner
        },
        revision: () => '1',
        ready: () => true,
        indexError: () => null,
        importsState: () => 'ready',
        packRoots: () => ({}),
        listGroups,
        openFile: async () => null,
        isDirty: () => false
      })
    )!
    const pending = project.refresh()
    await vi.waitFor(() => expect(listGroups).toHaveBeenCalledOnce())
    setDependency(() => ({ groupId: 'left' }))
    expect(project.refresh()).toBe(pending)
    expect(project.snapshot().loading).toBe(true)
    gate.resolve(graph('cow'))
    await pending
    expect(project.groups()[0]?.label).toBe('demo:cow')
    expect(listGroups).toHaveBeenCalledOnce()
  })

  it('rejects older owner completions without ending a newer owner loading state', async () => {
    const { project, setOwner, listGroups } = setup()
    const old = Promise.withResolvers<FeatureGroup[]>()
    const current = Promise.withResolvers<FeatureGroup[]>()
    listGroups.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const first = project.refresh()
    await vi.waitFor(() => expect(listGroups).toHaveBeenCalledOnce())
    setOwner({})
    const second = project.refresh()
    await vi.waitFor(() => expect(listGroups).toHaveBeenCalledTimes(2))
    old.resolve(graph('old'))
    await first
    expect(project.groups()).toEqual([])
    expect(project.snapshot().loading).toBe(true)
    current.resolve(graph('current'))
    await second
    expect(project.groups().map(group => group.label)).toEqual(['demo:current'])
    expect(project.loading()).toBe(false)
  })

  it.each(['revision', 'owner', 'ready', 'error'] as const)(
    'invalidates retained and pending graphs after %s changes',
    async change => {
      const { project, setOwner, setRevision, setReady, setIndexError, listGroups } = setup()
      await project.refresh()
      const gate = Promise.withResolvers<FeatureGroup[]>()
      listGroups.mockReturnValueOnce(gate.promise)
      const pending = project.refresh(true)
      await vi.waitFor(() => expect(listGroups).toHaveBeenCalledTimes(2))
      if (change === 'revision') setRevision('2')
      if (change === 'owner') setOwner(null)
      if (change === 'ready') setReady(false)
      if (change === 'error') setIndexError('Index failed')
      expect(project.snapshot().groups).toEqual([])
      expect(project.snapshot().loading).toBe(false)
      await whenSettled()
      expect(project.groups()).toEqual([])
      expect(project.loading()).toBe(false)
      gate.reject(new Error('Obsolete failure'))
      await pending
      expect(project.error()).toBe(change === 'error' ? 'Index failed' : null)
    }
  )

  it('does not query unavailable indexes and retries after a synchronous provider failure', async () => {
    const { project, setOwner, setReady, setIndexError, listGroups } = setup()
    setReady(false)
    await project.refresh()
    setReady(true)
    setIndexError('Index unavailable')
    await project.refresh()
    setIndexError(null)
    setOwner(null)
    await project.refresh()
    expect(listGroups).not.toHaveBeenCalled()
    setOwner({})
    listGroups.mockImplementationOnce(() => {
      throw new Error('Query failed')
    })
    await project.refresh()
    expect(project.error()).toBe('Query failed')
    expect(project.loading()).toBe(false)
    await project.refresh()
    expect(listGroups).toHaveBeenCalledTimes(2)
    expect(project.groups()[0]?.label).toBe('demo:cow')
    expect(project.error()).toBeNull()
  })

  it('only accepts the latest forced retry within one revision', async () => {
    const { project, listGroups } = setup()
    const old = Promise.withResolvers<FeatureGroup[]>()
    const current = Promise.withResolvers<FeatureGroup[]>()
    listGroups.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const first = project.refresh()
    await vi.waitFor(() => expect(listGroups).toHaveBeenCalledOnce())
    const second = project.refresh(true)
    await vi.waitFor(() => expect(listGroups).toHaveBeenCalledTimes(2))
    current.resolve(graph('latest'))
    await second
    old.resolve(graph('obsolete'))
    await first
    expect(project.groups().map(group => group.label)).toEqual(['demo:latest'])
    expect(project.loading()).toBe(false)
    expect(project.error()).toBeNull()
  })

  it('revokes pending completions and future reads when its owning scope is disposed', async () => {
    const { project, listGroups, scope } = setup()
    const gate = Promise.withResolvers<FeatureGroup[]>()
    listGroups.mockReturnValueOnce(gate.promise)
    const pending = project.refresh()
    await vi.waitFor(() => expect(listGroups).toHaveBeenCalledOnce())
    scope.dispose()
    gate.resolve(graph('retired'))
    await pending
    await project.refresh(true)
    expect(project.snapshot().groups).toEqual([])
    expect(project.snapshot().loading).toBe(false)
    await whenSettled()
    expect(project.groups()).toEqual([])
    expect(project.loading()).toBe(false)
    expect(project.error()).toBeNull()
    expect(listGroups).toHaveBeenCalledOnce()
  })
})

it('scopes missing-file status to the current project and index revision', async () => {
  const f = setup()
  f.project.recordMissing('RP/missing.png', true)
  await whenSettled()
  expect(f.project.isMissing('RP/missing.png')).toBe(true)
  f.setRevision('2')
  await whenSettled()
  expect(f.project.isMissing('RP/missing.png')).toBe(false)
  f.project.recordMissing('RP/missing.png', true)
  f.setOwner({})
  await whenSettled()
  expect(f.project.isMissing('RP/missing.png')).toBe(false)
})

it('does not invalidate missing-file readers for unchanged availability checks', async () => {
  const f = setup()
  f.project.recordMissing('missing.png', true)
  let reads = 0
  f.scope.run(() =>
    createEffect(
      () => {
        reads++
        return f.project.isMissing('missing.png')
      },
      () => {}
    )
  )
  await whenSettled()
  const initial = reads
  for (let index = 0; index < 100; index++) f.project.recordMissing(`present-${index}.json`, false)
  f.project.recordMissing('missing.png', true)
  await whenSettled()
  expect(reads).toBe(initial)
  f.project.recordMissing('missing.png', false)
  await whenSettled()
  expect(reads).toBe(initial + 1)
  expect(f.project.isMissing('missing.png')).toBe(false)
})

it('reaches nobody with a new revision while no one asked for features', async () => {
  const f = setup()
  let reads = 0
  f.scope.run(() =>
    createEffect(
      () => f.project.featuresAt('cow.json'),
      () => void reads++
    )
  )
  await whenSettled()
  for (const revision of ['2', '3', '4']) {
    f.setRevision(revision)
    await whenSettled()
  }
  expect(reads).toBe(1)
  await f.project.refresh()
  expect(reads).toBe(2)
})

it('indexes the features once for each list, whoever asks and however often', async () => {
  const f = setup()
  await f.project.refresh()
  const [cow] = f.project.groups()
  const { members } = cow!
  let reads = 0
  Object.defineProperty(cow, 'members', { get: () => (reads++, members) })
  // Nothing on screen reads it in between, as between two menus.
  for (let menu = 0; menu < 3; menu++) {
    expect(f.project.featuresAt('shared.ts')).toEqual([cow])
    await whenSettled()
  }
  expect(reads).toBe(1)
  f.listGroups.mockResolvedValue(graph('pig'))
  f.setRevision('2')
  await whenSettled()
  await f.project.refresh()
  expect(f.project.featuresAt('cow.json')).toEqual([])
  expect(f.project.featuresAt('shared.ts').map(({ label }) => label)).toEqual(['demo:pig'])
})

it('retains all availability changes reported in the same turn', async () => {
  const { project } = setup()
  project.recordMissing('cow.json', true)
  project.recordMissing('pig.json', true)
  await whenSettled()
  expect(project.isMissing('cow.json')).toBe(true)
  expect(project.isMissing('pig.json')).toBe(true)
  project.recordMissing('cow.json', false)
  project.recordMissing('pig.json', false)
  await whenSettled()
  expect(project.isMissing('cow.json')).toBe(false)
  expect(project.isMissing('pig.json')).toBe(false)
})
