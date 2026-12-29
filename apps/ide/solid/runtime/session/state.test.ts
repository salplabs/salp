import { createEffect, createRoot, createSignal, untrack } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import type { EditorWorkspaceSnapshot } from '../../editor/contracts'
import { RESTORE_PLAN_KEY, restorePlanFromEditor, saveRestorePlan } from './restorePlan'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import { createWorkbenchHost, type WorkbenchState } from '../host'
import { createSessionState } from './state'
import type { SessionContext } from './types'

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  localStorage.clear()
  vi.useRealTimers()
})
function fixture(
  options: {
    restorePhase?: () => 'idle' | 'opening' | 'tabs'
    project?: () => { id: string; name: string } | null
    editor?: () => EditorWorkspaceSnapshot | null
  } = {}
) {
  const scope = createLifetime()
  disposers.push(() => scope.dispose())
  return scope.run(() => {
    const tick = createSignal(1200),
      dirty = createSignal(0),
      cursor = createSignal({ line: 1, column: 1 })
    const host = createWorkbenchHost()
    const menus = vi.fn((_label: string, context: { dirtyCount: number }) => [
      {
        type: 'action',
        action: { id: 'save', title: `Save ${context.dirtyCount}`, run: vi.fn() }
      }
    ])
    const catalog = vi.fn(() => [{ id: 'other', name: 'Other', lastOpenedAt: 1 }])
    const editorSnapshot = vi.fn(options.editor ?? (() => null))
    const page = {
      shell: {
        panels: { primarySide: () => 'left', activePanel: () => 'editor' },
        actionContext: () => ({ hasProject: true, dirtyCount: dirty[0]() }),
        ideActions: {
          registry: { menuLabels: () => ['File'], menuEntries: menus, get: () => null },
          run: vi.fn()
        },
        windowChromeStyle: {},
        hasProject: true,
        hasEditor: true,
        dirtyCount: 0,
        get restorePhase() {
          return options.restorePhase?.() ?? 'idle'
        },
        initialProjectId: 'current',
        agent: { running: () => false },
        mobileViewport: false
      },
      library: {
        workspace: {
          project: options.project ?? (() => ({ id: 'current', name: 'Current' })),
          catalogProjects: catalog,
          runtimeKind: () => 'browser',
          loading: () => false,
          error: () => null,
          buildMode: () => 'debug',
          buildProfile: () => 'dev'
        },
        icons: {},
        visible: false
      },
      sidebar: {
        primaryItems: [],
        footerItems: [],
        mobileItems: [],
        desktopPane: null,
        secondaryPane: null,
        mobilePane: null,
        collapsed: {}
      },
      editor: {
        colorMode: 'dark',
        language: {
          indexing: createSignal(null),
          status: createSignal('ready'),
          error: createSignal(null)
        }
      },
      files: { intake: { dragging: createSignal(false) } },
      output: {
        panel: { open: () => true, activeTab: () => 'build', size: () => 208 },
        tabs: [],
        maximized: false,
        build: {
          state: createSignal({
            phase: 'building',
            startedAt: 1000,
            finishedAt: null,
            progress: null,
            error: null
          }),
          watchEnabled: createSignal(true),
          exports: () => false,
          exported: () => null,
          tested: () => null
        }
      },
      liveReload: { attention: () => null, canLeaveWorld: () => false },
      status: {
        path: 'file.json',
        language: 'json',
        get cursor() {
          return cursor[0]()
        },
        problems: { errors: 0, warnings: 0, infos: 0 },
        git: null,
        hints: []
      }
    }
    const context = {
      page,
      host,
      buildTick: tick,
      activeSidebarPane: () => null,
      safely: vi.fn(),
      commandBridge: { state: {} },
      explorerBridge: { state: null },
      sidebarBridge: { state: null },
      workflows: { requests: () => [] },
      panels: { state: null },
      editorBridge: { state: editorSnapshot },
      outputBridge: { state: null },
      notices: { state: null }
    } as unknown as SessionContext
    host.show(createSessionState(context))
    return { host, tick, dirty, cursor, menus, catalog, editorSnapshot, context }
  })
}

/** Follows every value of the state on its own, as components do, and names those that changed. */
function followAll(state: WorkbenchState) {
  let changed: string[] = []
  const stop = createRoot(dispose => {
    const follow = (owner: object, path: string) => {
      for (const key of Object.keys(owner)) {
        const name = path ? `${path}.${key}` : key
        const read = () => Reflect.get(owner, key) as unknown
        const value = untrack(read)
        // The parts of the state are objects of getters; anything else is one value.
        const part =
          !!value &&
          typeof value === 'object' &&
          Object.values(Object.getOwnPropertyDescriptors(value)).some(field => field.get)
        if (part) follow(value, name)
        else createEffect(read, () => void changed.push(name), { defer: true })
      }
    }
    follow(state, '')
    return dispose
  })
  disposers.push(stop)
  return () => {
    const names = changed
    changed = []
    return names
  }
}

it('a build tick changes the elapsed time and nothing else', async () => {
  const f = fixture()
  await whenSettled()
  const changes = followAll(f.host.state)
  await whenSettled()
  changes()
  const calls = {
    catalog: f.catalog.mock.calls.length,
    editor: f.editorSnapshot.mock.calls.length
  }
  for (const time of [1300, 1400, 1500]) {
    f.tick[1](time)
    await whenSettled()
    expect(changes()).toEqual(['build.elapsedMs'])
    expect(f.host.state.build.elapsedMs).toBe(time - 1000)
  }
  expect(f.menus).not.toHaveBeenCalled()
  expect(f.catalog).toHaveBeenCalledTimes(calls.catalog)
  expect(f.editorSnapshot).toHaveBeenCalledTimes(calls.editor)
})

it('moving the caret changes the caret position and nothing else', async () => {
  const f = fixture()
  await whenSettled()
  const changes = followAll(f.host.state)
  await whenSettled()
  changes()
  f.cursor[1]({ line: 3, column: 4 })
  await whenSettled()
  expect(changes()).toEqual(['status.cursor'])
  expect(f.host.state.status.cursor).toEqual({ line: 3, column: 4 })
})

it('makes a menu when it opens, with what its actions may do by then', async () => {
  const f = fixture()
  await whenSettled()
  const { menus } = f.host.state
  f.dirty[1](1)
  await whenSettled()
  expect(f.host.state.menus).toBe(menus)
  expect(f.menus).not.toHaveBeenCalled()
  expect(menus[0]!.items()[0]![0]).toMatchObject({ id: 'save', label: 'Save 1' })
})

function liveEditor(tabIds: string[]): EditorWorkspaceSnapshot {
  return {
    focusedGroupId: 'main',
    widths: [],
    groups: [
      {
        id: 'main',
        activeTabId: tabIds[0] ?? null,
        focused: true,
        sections: [
          {
            id: 'main-s',
            group: null,
            tabs: tabIds.map(id => ({
              id,
              label: id,
              title: id,
              path: id,
              icon: 'file',
              preview: false,
              dirty: false,
              saving: false,
              selected: id === tabIds[0],
              menu: false,
              collapsed: false,
              count: 1
            }))
          }
        ],
        canSplit: true,
        toolbar: [],
        controls: [],
        featureMenu: null,
        rename: null,
        dropHint: null,
        pane: tabIds.length ? 'file' : 'empty',
        paneKey: tabIds[0] ?? 'empty',
        fontSize: 13
      }
    ]
  }
}

it('renders the saved project and tabs in place while the initial restore runs', async () => {
  saveRestorePlan(
    restorePlanFromEditor({ id: 'current', name: 'Current' }, liveEditor(['a.json', 'b.json']))
  )
  const phase = createSignal<'idle' | 'opening' | 'tabs'>('opening')
  const project = createSignal<{ id: string; name: string } | null>(null)
  const editor = createSignal<EditorWorkspaceSnapshot | null>(liveEditor([]))
  const f = fixture({ restorePhase: phase[0], project: project[0], editor: editor[0] })
  await whenSettled()
  const snapshot = f.host.state
  expect(snapshot.restore).toEqual({
    phase: 'opening',
    project: { id: 'current', name: 'Current' }
  })
  expect(snapshot.editor?.groups[0]?.pane).toBe('restoring')
  expect(snapshot.editor?.groups[0]?.sections[0]?.tabs.map(tab => tab.label)).toEqual([
    'a.json',
    'b.json'
  ])
  project[1]({ id: 'current', name: 'Current' })
  phase[1]('tabs')
  await whenSettled()
  expect(snapshot.restore.phase).toBe('tabs')
  expect(snapshot.editor?.groups[0]?.pane).toBe('restoring')
  // The restored (or a user-opened) layout replaces the placeholder as soon as it has tabs.
  editor[1](liveEditor(['a.json']))
  await whenSettled()
  expect(f.host.state.editor?.groups[0]?.pane).toBe('file')
  phase[1]('idle')
  await whenSettled()
  expect(f.host.state.restore).toEqual({ phase: 'idle', project: null })
})

it('ignores a saved plan for another project', async () => {
  saveRestorePlan(restorePlanFromEditor({ id: 'other', name: 'Other' }, liveEditor(['x.json'])))
  const f = fixture({ restorePhase: () => 'opening', project: () => null })
  await whenSettled()
  const snapshot = f.host.state
  expect(snapshot.restore).toEqual({ phase: 'opening', project: null })
  expect(snapshot.editor).toBeNull()
})

it('saves the settled layout once the restore is done, never the placeholder', async () => {
  vi.useFakeTimers()
  const phase = createSignal<'idle' | 'opening' | 'tabs'>('tabs')
  const editor = createSignal<EditorWorkspaceSnapshot | null>(liveEditor([]))
  fixture({ restorePhase: phase[0], editor: editor[0] })
  await vi.runAllTimersAsync()
  expect(localStorage.getItem(RESTORE_PLAN_KEY)).toBeNull()
  editor[1](liveEditor(['a.json', 'c.json']))
  phase[1]('idle')
  await vi.runAllTimersAsync()
  const saved = JSON.parse(localStorage.getItem(RESTORE_PLAN_KEY)!)
  expect(saved.projectId).toBe('current')
  expect(saved.groups[0].sections[0].tabs.map((tab: { id: string }) => tab.id)).toEqual([
    'a.json',
    'c.json'
  ])
})
