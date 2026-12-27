import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IdeTabBase, EditorTabLifecycle } from './ideTabs'
import type { EditorPaneDefinition } from './editorRegistry'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { TabHost } from './tabHost'
import { documentPathSuffix } from './documentIdentity'
import { createReadonlyResource } from '../resources/editorResources'
import { workbenchEditorDefinitions } from './builtinEditorDefinitions'
import {
  isRecoveryPath,
  recoveryTabInput,
  type EditorTabRecoveryContext
} from './editorTabRecovery'

interface RecoveryProbeTab extends IdeTabBase {
  kind: 'recovery-probe'
  path: string
  metadataPath: string
}

declare module './ideTabs' {
  interface ContributedEditorTabs {
    'recovery-probe': RecoveryProbeTab
  }
}

afterEach(() => vi.restoreAllMocks())

function context(isCurrent: () => boolean = () => true): EditorTabRecoveryContext {
  return { projectPath: '/current/project', readBytes: async () => null, isCurrent }
}

function probeDefinition(release = vi.fn()): EditorPaneDefinition {
  const lifecycle: EditorTabLifecycle = {
    editable: true,
    identity: tab => {
      if (tab.kind !== 'recovery-probe') throw new Error('Wrong probe kind')
      return `${tab.path}:${tab.metadataPath}`
    },
    remapPath: (tab, from, to) => {
      if (tab.kind !== 'recovery-probe') return
      const suffix = documentPathSuffix(tab.metadataPath, from)
      if (suffix !== null) tab.metadataPath = `${to}${suffix}`
    },
    release
  }
  const createProbeTab = (input: {
    id: string
    path: string
    metadataPath: string
    title?: string
    preview?: boolean
  }): RecoveryProbeTab => ({
    ...input,
    kind: 'recovery-probe',
    title: input.title ?? 'Probe',
    preview: input.preview ?? false,
    lifecycle,
    presentation: { icon: 'i-lucide-test-tube' }
  })
  return {
    type: 'recovery-probe',
    getProps: () => ({}),
    createViewState: () => ({}),
    actionAdapter: { getState: () => null, writeState: () => {}, createGroups: () => [] },
    createSession: ({ tab, resources }) => ({
      resources: [
        resources.acquire(`probe:${tab.path}`, () =>
          createReadonlyResource({ identity: `probe:${tab.path}`, loader: async () => 'source' })
        )
      ]
    }),
    recovery: {
      restoreTab: stored => {
        const input = recoveryTabInput(stored)
        return input && isRecoveryPath(stored.metadataPath)
          ? createProbeTab({ ...input, metadataPath: stored.metadataPath })
          : null
      },
      openDraft: draft =>
        draft.kind === 'binary' && draft.path.endsWith('.probe')
          ? createProbeTab({
              id: 'draft-probe',
              path: draft.path,
              metadataPath: 'metadata/index.json'
            })
          : null
    }
  }
}

describe('feature-owned tab recovery', () => {
  it('loads only the owning definition when recovering a dormant editor', async () => {
    const definition = probeDefinition()
    const createSession = vi.spyOn(definition, 'createSession')
    const ensure = vi.fn(async () => {
      registry.register(definition)
    })
    const registry = createEditorDefinitionRegistry([], ensure)
    const host = new TabHost({ registry })
    const restored = await host.restoreTab(
      {
        kind: definition.type,
        id: 'cold',
        path: 'assets/scene.probe',
        metadataPath: 'metadata/index.json'
      },
      context()
    )
    expect(restored).toMatchObject({ id: 'cold', kind: definition.type })
    expect(ensure).toHaveBeenCalledExactlyOnceWith(definition.type)
    expect(createSession).not.toHaveBeenCalled()
    expect(host.resources.list()).toEqual([])
    host.releaseRecoveryTab(restored!)
  })

  it('does not revive an editor after its registry changes while the feature loads', async () => {
    const definition = probeDefinition()
    const restore = vi.spyOn(definition.recovery!, 'restoreTab')
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    const registry = createEditorDefinitionRegistry([], async () => {
      await gate
      registry.register(definition)
    })
    const host = new TabHost({ registry })
    const pending = host.restoreTab(
      {
        kind: definition.type,
        id: 'cold',
        path: 'assets/scene.probe',
        metadataPath: 'metadata/index.json'
      },
      context()
    )
    host.configureRegistry(createEditorDefinitionRegistry([]))
    finish()
    expect(await pending).toBeNull()
    expect(restore).not.toHaveBeenCalled()
    expect(host.resources.list()).toEqual([])
  })

  it('loads orphan draft owners through the registry recovery policy before delegation', async () => {
    const ensureRecovery = vi.fn(async () => {
      registry.register(probeDefinition())
    })
    const registry = createEditorDefinitionRegistry([], undefined, ensureRecovery)
    const host = new TabHost({ registry })
    const draft = {
      kind: 'binary' as const,
      path: 'assets/scene.probe',
      bytes: new Uint8Array([1]),
      baseline: null
    }
    const tab = await host.openDraft(draft, context())
    expect(ensureRecovery).toHaveBeenCalledExactlyOnceWith(draft)
    expect(tab).toMatchObject({ kind: 'recovery-probe', path: draft.path })
    expect(host.resources.list()).toEqual([])
    host.releaseRecoveryTab(tab!)
  })

  it('reconstructs cold identity, rename and release behavior before acquiring a contributed tab', async () => {
    const release = vi.fn()
    const definition = probeDefinition(release)
    const host = new TabHost({ registry: createEditorDefinitionRegistry([definition]) })
    const serialized = JSON.parse(
      JSON.stringify({
        id: 'saved-tab',
        kind: 'recovery-probe',
        path: 'assets/scene.probe',
        metadataPath: 'metadata/index.json',
        title: 'Saved scene',
        preview: false,
        lifecycle: { identity: () => 'stale' },
        presentation: { icon: 'stale' }
      })
    )

    const restored = await host.restoreTab(serialized, context())
    expect(restored).toMatchObject({
      id: 'saved-tab',
      title: 'Saved scene',
      preview: false,
      presentation: { icon: 'i-lucide-test-tube' }
    })
    expect(host.resources.list()).toHaveLength(0)
    expect(host.identity(restored!)).toBe('assets/scene.probe:metadata/index.json')
    restored!.lifecycle!.remapPath!(restored!, 'metadata', 'renamed')
    expect(host.identity(restored!)).toBe('assets/scene.probe:renamed/index.json')

    const session = host.acquire(restored!)
    expect(session.resources[0]?.identity).toBe('probe:assets/scene.probe')
    await host.clear()
    host.releaseRecoveryTab(restored!)
    expect(release).toHaveBeenCalledExactlyOnceWith(restored, [])
  })

  it('skips unavailable definitions and opt-out tabs without acquiring resources', async () => {
    const host = new TabHost({
      registry: createEditorDefinitionRegistry(workbenchEditorDefinitions)
    })
    expect(await host.restoreTab({ kind: 'uninstalled-feature' }, context())).toBeNull()
    expect(await host.restoreTab({ kind: 'diff', id: 'diff', path: 'a.txt' }, context())).toBeNull()
    expect(await new TabHost().restoreTab({ kind: 'file' }, context())).toBeNull()
    expect(host.resources.list()).toHaveLength(0)
  })

  it('delegates orphan drafts to independently contributed editor definitions', async () => {
    const host = new TabHost({ registry: createEditorDefinitionRegistry([probeDefinition()]) })
    const restored = await host.openDraft(
      { kind: 'binary', path: 'assets/scene.probe', bytes: new Uint8Array([1]), baseline: null },
      context()
    )
    expect(restored).toMatchObject({ kind: 'recovery-probe', path: 'assets/scene.probe' })
    expect(host.acquire(restored!).resources[0]?.identity).toBe('probe:assets/scene.probe')
    await host.clear()
    expect(
      await host.openDraft(
        { kind: 'session', path: 'unknown', type: 'another-feature-v1', value: {} },
        context()
      )
    ).toBeNull()
  })

  it.each(['restore', 'draft'] as const)(
    'releases a stale %s candidate through the captured feature owner',
    async operation => {
      const definition = probeDefinition()
      let finish!: () => void
      const gate = new Promise<void>(resolve => {
        finish = resolve
      })
      const tab = await definition.recovery!.restoreTab(
        { id: 'late', path: 'assets/scene.probe', metadataPath: 'metadata/index.json' },
        context()
      )
      const release = vi.fn()
      definition.recovery = {
        restoreTab: async () => {
          await gate
          return tab
        },
        openDraft: async () => {
          await gate
          return tab
        },
        releaseTab: release
      }
      const registry = createEditorDefinitionRegistry([definition])
      const host = new TabHost({ registry })
      let current = true
      const pending =
        operation === 'restore'
          ? host.restoreTab(
              { kind: definition.type },
              context(() => current)
            )
          : host.openDraft(
              {
                kind: 'binary',
                path: 'assets/scene.probe',
                bytes: new Uint8Array(),
                baseline: null
              },
              context(() => current)
            )
      current = false
      registry.register({ ...definition, recovery: undefined })
      finish()
      expect(await pending).toBeNull()
      expect(release).toHaveBeenCalledExactlyOnceWith(tab)
      expect(host.resources.list()).toHaveLength(0)
    }
  )

  it('propagates a feature recovery failure so the manager can retain its journal', async () => {
    const failure = new Error('Cannot revive feature data')
    const definition = probeDefinition()
    definition.recovery = {
      restoreTab: () => {
        throw failure
      }
    }
    const host = new TabHost({ registry: createEditorDefinitionRegistry([definition]) })
    await expect(host.restoreTab({ kind: definition.type }, context())).rejects.toBe(failure)
  })

  it('retains the original feature cleanup when a later layout restore is abandoned', async () => {
    const definition = probeDefinition()
    const release = vi.fn()
    definition.recovery!.releaseTab = release
    const registry = createEditorDefinitionRegistry([definition])
    const host = new TabHost({ registry })
    const tab = await host.restoreTab(
      {
        kind: definition.type,
        id: 'kept',
        path: 'assets/scene.probe',
        metadataPath: 'metadata/index.json'
      },
      context()
    )
    const replacementRelease = vi.fn()
    registry.register({
      ...definition,
      recovery: { ...definition.recovery!, releaseTab: replacementRelease }
    })
    host.releaseRecoveryTab(tab!)
    host.releaseRecoveryTab(tab!)
    expect(release).toHaveBeenCalledExactlyOnceWith(tab)
    expect(replacementRelease).not.toHaveBeenCalled()
  })
})

describe('builtin tab recovery', () => {
  it('restores a file through its factory using the remapped source document ID', async () => {
    const host = new TabHost({
      registry: createEditorDefinitionRegistry(workbenchEditorDefinitions)
    })
    const restored = await host.restoreTab(
      {
        kind: 'file',
        id: 'saved',
        path: 'BP/demo.json',
        documentId: 'current-document',
        preview: false,
        lifecycle: { identity: 'old' }
      },
      context()
    )
    expect(restored).toEqual({
      kind: 'file',
      id: 'saved',
      path: 'BP/demo.json',
      documentId: 'current-document',
      title: 'demo.json',
      preview: false
    })
    expect(
      await host.restoreTab({ kind: 'file', id: 'missing-source', path: 'BP/demo.json' }, context())
    ).toBeNull()
  })

  it('regenerates audio ownership and releases an abandoned preview URL', async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fresh-audio')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const host = new TabHost({
      registry: createEditorDefinitionRegistry(workbenchEditorDefinitions)
    })
    const readBytes = vi.fn(async () => new Uint8Array([1, 2]))
    const restored = await host.restoreTab(
      {
        kind: 'audio',
        id: 'audio',
        path: 'RP/sounds/test.ogg',
        objectUrl: 'blob:obsolete',
        mime: 'wrong'
      },
      { ...context(), readBytes }
    )
    expect(restored).toMatchObject({
      kind: 'audio',
      objectUrl: 'blob:fresh-audio',
      mime: 'audio/ogg'
    })
    expect(readBytes).toHaveBeenCalledExactlyOnceWith('RP/sounds/test.ogg')
    expect(create).toHaveBeenCalledOnce()
    host.releaseRecoveryTab(restored!)
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:fresh-audio')
  })

  it('does not allocate audio URLs when the project changes during its read', async () => {
    const create = vi.spyOn(URL, 'createObjectURL')
    let current = true
    const host = new TabHost({
      registry: createEditorDefinitionRegistry(workbenchEditorDefinitions)
    })
    const restored = await host.restoreTab(
      { kind: 'audio', id: 'audio', path: 'RP/sounds/test.ogg' },
      {
        ...context(() => current),
        readBytes: async () => {
          current = false
          return new Uint8Array([1])
        }
      }
    )
    expect(restored).toBeNull()
    expect(create).not.toHaveBeenCalled()
  })

  it.each(['../secret', '/root/file', '\\server\\file', 'C:\\file', 'a/../b', 'a\0b', ''])(
    'rejects invalid persisted source path %j',
    path => {
      expect(isRecoveryPath(path)).toBe(false)
      expect(recoveryTabInput({ id: 'tab', path })).toBeNull()
    }
  )
})

it('restores validated feature slot labels after the feature factory revives a cold tab', async () => {
  const definition = probeDefinition()
  const host = new TabHost({ registry: createEditorDefinitionRegistry([definition]) })
  const restored = await host.restoreTab(
    {
      id: 'member',
      kind: 'recovery-probe',
      path: 'assets/scene.probe',
      metadataPath: 'metadata/index.json',
      featureSlot: {
        id: 'feature-slot',
        groupKey: 'feature:cow',
        groupLabel: 'demo:cow',
        selected: true,
        ignored: 'value'
      }
    },
    context()
  )
  expect(restored?.featureSlot).toEqual({
    id: 'feature-slot',
    groupKey: 'feature:cow',
    groupLabel: 'demo:cow',
    selected: true
  })
  host.releaseRecoveryTab(restored!)
  const invalid = await host.restoreTab(
    {
      id: 'invalid',
      kind: 'recovery-probe',
      path: 'assets/scene.probe',
      metadataPath: 'metadata/index.json',
      featureSlot: { id: 'feature-slot', groupKey: [], selected: true }
    },
    context()
  )
  expect(invalid?.featureSlot).toBeUndefined()
  host.releaseRecoveryTab(invalid!)
})
