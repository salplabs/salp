import { createSignal } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import { testEditorWorkspace } from '../../../test/editorGroup'
import type { EditorWorkspace } from '../editor/group'
import {
  loadRestorePlan,
  RESTORE_PLAN_KEY,
  RESTORE_SELECTION_KEY,
  restoreLayoutOf,
  saveRestoreLayout
} from './restorePlan'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import { createWorkbenchHost } from '../host'
import { followChanges } from '../../testState'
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
    editor?: () => EditorWorkspace | null
    panes?: { left: string | null; right: string | null }
  } = {}
) {
  const scope = createLifetime()
  disposers.push(() => scope.dispose())
  return scope.run(() => {
    const [tick, setTick] = createSignal(1200),
      [dirty, setDirty] = createSignal(0),
      [cursor, setCursor] = createSignal({ line: 1, column: 1 })
    const host = createWorkbenchHost()
    const menus = vi.fn((_label: string, context: { dirtyCount: number }) => [
      {
        type: 'action',
        action: { id: 'save', title: `Save ${context.dirtyCount}`, run: vi.fn() }
      }
    ])
    const catalog = vi.fn(() => [{ id: 'other', name: 'Other', lastOpenedAt: 1 }])
    const editorSnapshot = vi.fn(options.editor ?? (() => null))
    const session = {
      layout: { windowChromeStyle: () => ({}), mobileViewport: () => false },
      agent: () => null,
      shortcuts: { pending: () => null },
      shell: {
        panels: {
          primarySide: () => 'left',
          activePanel: () => 'editor',
          regionPanes: () => options.panes ?? { left: null, right: null }
        },
        actionContext: () => ({ hasProject: true, dirtyCount: dirty() }),
        ideActions: {
          registry: { menuLabels: () => ['File'], menuEntries: menus, get: () => null },
          run: vi.fn()
        },
        hasProject: () => true,
        hasEditor: () => true,
        dirtyCount: () => 0,
        restorePhase: () => options.restorePhase?.() ?? 'idle',
        initialProjectId: 'current'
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
        icons: () => ({}),
        visible: () => false
      },
      sidebar: {},
      navigation: {
        sidebarPrimaryItems: () => [],
        sidebarFooterItems: () => [],
        mobileTabItems: () => []
      },
      sidebarLayout: {
        desktopSidebarPaneId: () => null,
        desktopSecondaryPaneId: () => null,
        mobileSidebarPaneId: () => null
      },
      editor: {
        colorMode: 'dark',
        language: {
          indexing: () => null,
          status: () => 'ready',
          busy: () => false,
          error: () => null
        }
      },
      files: { intake: { dragging: () => false } },
      output: {
        panel: { open: () => true, activeTab: () => 'build', size: () => 208 },
        tabs: () => [],
        maximized: () => false,
        build: {
          state: createSignal({
            phase: 'building',
            startedAt: 1000,
            finishedAt: null,
            progress: null,
            error: null
          })[0],
          elapsedMs: () => tick() - 1000,
          watchEnabled: () => true,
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
          return cursor()
        },
        hints: () => []
      },
      git: { gitStatus: () => null },
      projectDiagnostics: { counts: () => ({ errors: 0, warnings: 0, infos: 0 }) }
    }
    const context = {
      session,
      host,
      safely: vi.fn(),
      commandBar: {},
      explorer: null,
      workflows: { requests: () => [] },
      panels: null,
      editorWorkspace: editorSnapshot,
      outputContent: null,
      notices: { state: null },
      savedPlan: loadRestorePlan(session.shell.initialProjectId)
    } as unknown as SessionContext
    host.show(createSessionState(context))
    return { host, setTick, setDirty, setCursor, menus, catalog, editorSnapshot, context }
  })
}

it('a build tick changes the elapsed time and nothing else', async () => {
  const f = fixture()
  await whenSettled()
  const changed = await followChanges(f.host.state)
  const calls = {
    catalog: f.catalog.mock.calls.length,
    editor: f.editorSnapshot.mock.calls.length
  }
  for (const time of [1300, 1400, 1500]) {
    expect(await changed(() => f.setTick(time))).toEqual(['build.elapsedMs'])
    expect(f.host.state.build.elapsedMs).toBe(time - 1000)
  }
  expect(f.menus).not.toHaveBeenCalled()
  expect(f.catalog).toHaveBeenCalledTimes(calls.catalog)
  expect(f.editorSnapshot).toHaveBeenCalledTimes(calls.editor)
})

it('moving the caret changes the caret position and nothing else', async () => {
  const f = fixture()
  await whenSettled()
  const changed = await followChanges(f.host.state)
  expect(await changed(() => f.setCursor({ line: 3, column: 4 }))).toEqual(['status.cursor'])
  expect(f.host.state.status.cursor).toEqual({ line: 3, column: 4 })
})

it('makes a menu when it opens, with what its actions may do by then', async () => {
  const f = fixture()
  await whenSettled()
  const { menus } = f.host.state
  f.setDirty(1)
  await whenSettled()
  expect(f.host.state.menus).toBe(menus)
  expect(f.menus).not.toHaveBeenCalled()
  expect(menus[0]!.items()[0]![0]).toMatchObject({ id: 'save', label: 'Save 1' })
})

const liveEditor = (tabIds: string[]) =>
  testEditorWorkspace(() => ({
    groups: [
      {
        id: 'main',
        activeTabId: tabIds[0] ?? null,
        kind: tabIds.length ? 'file' : 'empty',
        sections: tabIds.map(id => ({ id, tabs: [{ id }] }))
      }
    ]
  }))

it('renders the saved project and tabs in place while the initial restore runs', async () => {
  saveRestoreLayout(
    restoreLayoutOf({ id: 'current', name: 'Current' }, liveEditor(['a.json', 'b.json']))
  )
  const [phase, setPhase] = createSignal<'idle' | 'opening' | 'tabs'>('opening')
  const [project, setProject] = createSignal<{ id: string; name: string } | null>(null)
  const [editor, setEditor] = createSignal<EditorWorkspace | null>(liveEditor([]))
  const f = fixture({ restorePhase: phase, project, editor })
  await whenSettled()
  const snapshot = f.host.state
  expect(snapshot.restore).toEqual({
    phase: 'opening',
    project: { id: 'current', name: 'Current' }
  })
  expect(snapshot.editor?.groups()[0]?.kind()).toBe('restoring')
  expect(
    snapshot.editor
      ?.groups()[0]
      ?.sections()
      .flatMap(section => section.tabs().map(tab => tab.label()))
  ).toEqual(['a.json', 'b.json'])
  setProject({ id: 'current', name: 'Current' })
  setPhase('tabs')
  await whenSettled()
  expect(snapshot.restore.phase).toBe('tabs')
  expect(snapshot.editor?.groups()[0]?.kind()).toBe('restoring')
  // The restored (or a user-opened) layout replaces the placeholder as soon as it has tabs.
  setEditor(liveEditor(['a.json']))
  await whenSettled()
  expect(f.host.state.editor?.groups()[0]?.kind()).toBe('file')
  setPhase('idle')
  await whenSettled()
  expect(f.host.state.restore).toEqual({ phase: 'idle', project: null })
})

it('keeps the place of the sidebars while the saved project opens', async () => {
  const panes = { left: 'explorer', right: null }
  const opening = { restorePhase: () => 'opening' as const, project: () => null, panes }
  const unknown = fixture(opening)
  saveRestoreLayout(restoreLayoutOf({ id: 'current', name: 'Current' }, liveEditor(['a.json'])))
  const saved = fixture(opening)
  await whenSettled()
  expect({ ...unknown.host.state.navigation.regions }).toEqual({ left: null, right: null })
  expect({ ...saved.host.state.navigation.regions }).toEqual(panes)
})

it('ignores a saved plan for another project', async () => {
  saveRestoreLayout(restoreLayoutOf({ id: 'other', name: 'Other' }, liveEditor(['x.json'])))
  const f = fixture({ restorePhase: () => 'opening', project: () => null })
  await whenSettled()
  const snapshot = f.host.state
  expect(snapshot.restore).toEqual({ phase: 'opening', project: null })
  expect(snapshot.editor).toBeNull()
})

it('saves the settled layout once the restore is done, never the placeholder', async () => {
  vi.useFakeTimers()
  const [phase, setPhase] = createSignal<'idle' | 'opening' | 'tabs'>('tabs')
  const [editor, setEditor] = createSignal<EditorWorkspace | null>(liveEditor([]))
  fixture({ restorePhase: phase, editor })
  await vi.runAllTimersAsync()
  expect(localStorage.getItem(RESTORE_PLAN_KEY)).toBeNull()
  expect(localStorage.getItem(RESTORE_SELECTION_KEY)).toBeNull()
  setEditor(liveEditor(['a.json', 'c.json']))
  setPhase('idle')
  await vi.runAllTimersAsync()
  const saved = JSON.parse(localStorage.getItem(RESTORE_PLAN_KEY)!)
  expect(saved.projectId).toBe('current')
  expect(JSON.parse(localStorage.getItem(RESTORE_SELECTION_KEY)!).projectId).toBe('current')
  expect(saved.groups[0].sections.map((section: { id: string }) => section.id)).toEqual([
    'a.json',
    'c.json'
  ])
})

it('shows the new name of a project that stays open', async () => {
  const current = { id: 'current', name: 'Current' }
  const [project, setProject] = createSignal(current, { equals: false })
  const f = fixture({ project })
  await whenSettled()
  expect(f.host.state.project?.name).toBe('Current')
  current.name = 'Renamed'
  setProject(() => current)
  await whenSettled()
  expect(f.host.state.project?.name).toBe('Renamed')
})
