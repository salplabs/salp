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
        panels: {
          primarySide: () => 'left',
          activePanel: () => 'editor',
          regionPanes: () => options.panes ?? { left: null, right: null }
        },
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
        agent: () => null,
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
          busy: () => false,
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
          elapsedMs: () => tick[0]() - 1000,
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
      safely: vi.fn(),
      commandBar: {},
      explorer: null,
      workflows: { requests: () => [] },
      panels: null,
      editorWorkspace: editorSnapshot,
      outputContent: null,
      notices: { state: null },
      savedPlan: loadRestorePlan(page.shell.initialProjectId)
    } as unknown as SessionContext
    host.show(createSessionState(context))
    return { host, tick, dirty, cursor, menus, catalog, editorSnapshot, context }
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
    expect(await changed(() => f.tick[1](time))).toEqual(['build.elapsedMs'])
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
  expect(await changed(() => f.cursor[1]({ line: 3, column: 4 }))).toEqual(['status.cursor'])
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
  const phase = createSignal<'idle' | 'opening' | 'tabs'>('opening')
  const project = createSignal<{ id: string; name: string } | null>(null)
  const editor = createSignal<EditorWorkspace | null>(liveEditor([]))
  const f = fixture({ restorePhase: phase[0], project: project[0], editor: editor[0] })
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
  project[1]({ id: 'current', name: 'Current' })
  phase[1]('tabs')
  await whenSettled()
  expect(snapshot.restore.phase).toBe('tabs')
  expect(snapshot.editor?.groups()[0]?.kind()).toBe('restoring')
  // The restored (or a user-opened) layout replaces the placeholder as soon as it has tabs.
  editor[1](liveEditor(['a.json']))
  await whenSettled()
  expect(f.host.state.editor?.groups()[0]?.kind()).toBe('file')
  phase[1]('idle')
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
  const phase = createSignal<'idle' | 'opening' | 'tabs'>('tabs')
  const editor = createSignal<EditorWorkspace | null>(liveEditor([]))
  fixture({ restorePhase: phase[0], editor: editor[0] })
  await vi.runAllTimersAsync()
  expect(localStorage.getItem(RESTORE_PLAN_KEY)).toBeNull()
  expect(localStorage.getItem(RESTORE_SELECTION_KEY)).toBeNull()
  editor[1](liveEditor(['a.json', 'c.json']))
  phase[1]('idle')
  await vi.runAllTimersAsync()
  const saved = JSON.parse(localStorage.getItem(RESTORE_PLAN_KEY)!)
  expect(saved.projectId).toBe('current')
  expect(JSON.parse(localStorage.getItem(RESTORE_SELECTION_KEY)!).projectId).toBe('current')
  expect(saved.groups[0].sections.map((section: { id: string }) => section.id)).toEqual([
    'a.json',
    'c.json'
  ])
})
