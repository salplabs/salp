import { createSignal } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import type { EditorWorkspaceSnapshot } from '../../editor/contracts'
import { RESTORE_PLAN_KEY, restorePlanFromEditor, saveRestorePlan } from './restorePlan'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import { createWorkbenchHost } from '../host'
import { publishSession } from './snapshot'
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
      command: { revision: 0 },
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
      commandBridge: { snapshot: () => ({}) },
      explorerBridge: { snapshot: () => null },
      sidebarBridge: { snapshot: () => null },
      workflows: { snapshot: () => [] },
      panels: { snapshot: () => null },
      editorBridge: { snapshot: [editorSnapshot] },
      outputBridge: { snapshot: () => null },
      notices: { snapshot: () => null }
    } as unknown as SessionContext
    publishSession(context)
    return { host, tick, dirty, cursor, menus, catalog, editorSnapshot, context }
  })
}

it('build elapsed-time updates preserve unrelated projections and do not reconstruct menus or sort projects', async () => {
  const f = fixture()
  await whenSettled()
  const first = f.host.getSnapshot()
  const calls = {
    catalog: f.catalog.mock.calls.length,
    editor: f.editorSnapshot.mock.calls.length
  }
  for (const time of [1300, 1400, 1500]) {
    f.tick[1](time)
    await whenSettled()
    const next = f.host.getSnapshot()
    expect(next.build.elapsedMs).toBe(time - 1000)
    for (const key of [
      'menus',
      'navigation',
      'recentProjects',
      'editor',
      'status',
      'outputContent'
    ] as const)
      expect(next[key]).toBe(first[key])
  }
  expect(f.menus).not.toHaveBeenCalled()
  expect(f.catalog).toHaveBeenCalledTimes(calls.catalog)
  expect(f.editorSnapshot).toHaveBeenCalledTimes(calls.editor)
})

it('diagnostics and action availability update their own slices without republishing navigation or editor state', async () => {
  const f = fixture()
  await whenSettled()
  const first = f.host.getSnapshot()
  f.cursor[1]({ line: 3, column: 4 })
  await whenSettled()
  const moved = f.host.getSnapshot()
  expect(moved.status.cursor).toEqual({ line: 3, column: 4 })
  expect(moved.status.problems).toBe(first.status.problems)
  expect(moved.status.hints).toBe(first.status.hints)
  expect(moved.menus).toBe(first.menus)
  expect(moved.navigation).toBe(first.navigation)
  f.dirty[1](1)
  await whenSettled()
  const edited = f.host.getSnapshot()
  // A menu is made when it opens, with what its actions may do by then.
  expect(edited.menus).toBe(first.menus)
  expect(f.menus).not.toHaveBeenCalled()
  expect(edited.status).toBe(moved.status)
  expect(edited.navigation).toBe(first.navigation)
  expect(edited.editor).toBe(first.editor)
  expect(edited.menus[0]!.items()[0]![0]).toMatchObject({ id: 'save', label: 'Save 1' })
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
  let snapshot = f.host.getSnapshot()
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
  snapshot = f.host.getSnapshot()
  expect(snapshot.restore.phase).toBe('tabs')
  expect(snapshot.editor?.groups[0]?.pane).toBe('restoring')
  // The restored (or a user-opened) layout replaces the placeholder as soon as it has tabs.
  editor[1](liveEditor(['a.json']))
  await whenSettled()
  expect(f.host.getSnapshot().editor?.groups[0]?.pane).toBe('file')
  phase[1]('idle')
  await whenSettled()
  expect(f.host.getSnapshot().restore).toEqual({ phase: 'idle', project: null })
})

it('ignores a saved plan for another project', async () => {
  saveRestorePlan(restorePlanFromEditor({ id: 'other', name: 'Other' }, liveEditor(['x.json'])))
  const f = fixture({ restorePhase: () => 'opening', project: () => null })
  await whenSettled()
  const snapshot = f.host.getSnapshot()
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
