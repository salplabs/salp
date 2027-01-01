// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { testEditorWorkspace, type GroupValues } from '../../../test/editorGroup'
import { loadShown } from './loadShown'
import {
  loadRestorePlan,
  restoreLayoutOf,
  restoreSelectionOf,
  saveRestoreLayout,
  saveRestoreSelection
} from './restorePlan'

const preloadPanel = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('~/shell/sidebar/ui/SidebarPanel', () => ({ preloadPanel }))
afterEach(() => localStorage.clear())

function load(projectId: string | null, editor: GroupValues['editor'], panes: (string | null)[]) {
  const project = { id: 'saved', name: 'Saved' }
  const workspace = testEditorWorkspace(() => ({
    groups: [{ id: 'main', activeTabId: 'a', editor, sections: [{ id: 's', tabs: [{ id: 'a' }] }] }]
  }))
  saveRestoreLayout(restoreLayoutOf(project, workspace))
  saveRestoreSelection(restoreSelectionOf(project, workspace))
  preloadPanel.mockClear()
  const agent = { load: vi.fn(async () => ({}) as never) }
  const threads = { load: vi.fn(async () => ({}) as never) }
  const preload = vi.fn(async () => {
    throw new Error('offline')
  })
  const ensure = vi.fn(async () => {})
  loadShown({
    plan: loadRestorePlan(projectId),
    panes,
    agent,
    threads,
    editors: {
      ensure,
      parts: () => ({ component: Object.assign(() => null, { preload }) }) as never
    }
  })
  return { agent, threads, ensure, preload }
}

it('fetches the panes and editors that a restored project has open', () => {
  const f = load('saved', 'image', ['search', null])
  expect(preloadPanel.mock.calls).toEqual([['search']])
  expect(f.ensure).toHaveBeenCalledExactlyOnceWith('image')
  expect(f.preload).toHaveBeenCalledOnce()
  expect(f.agent.load).not.toHaveBeenCalled()
})

it('starts the agent for its tab or its pane', () => {
  expect(load('saved', 'agent', ['explorer']).agent.load).toHaveBeenCalled()
  expect(load('saved', 'file', ['explorer', 'agent']).threads.load).toHaveBeenCalled()
})

it('fetches nothing for the library or another project', () => {
  for (const id of [null, 'other']) {
    const f = load(id, 'agent', ['search', 'agent'])
    expect(preloadPanel).not.toHaveBeenCalled()
    expect(f.ensure).not.toHaveBeenCalled()
    expect(f.agent.load).not.toHaveBeenCalled()
  }
})
