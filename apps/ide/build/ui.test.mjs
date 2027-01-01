import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { readFile } from 'node:fs/promises'
import {
  createEditorPanelLayoutState,
  setEditorPanelCollapsed
} from '@salplabs/ui/editor-panel-model'
import { createEditorPanelActionGroup } from '../app/workbench/editorPanels/editorPanels'

test('editor panel layout and commands work without a DOM', () => {
  const descriptor = {
    id: 'outline',
    label: 'Outline',
    placement: 'left',
    defaultSize: 240,
    minSize: 180,
    maxSize: 420,
    collapsible: true
  }
  const state = createEditorPanelLayoutState([descriptor])
  setEditorPanelCollapsed(state, [descriptor], 'outline', true)
  assert.equal(state.collapsed.outline, true)
  assert.equal(
    createEditorPanelActionGroup([descriptor], state, { namespace: 'test' }).actions[0].id,
    'test.panel.outline'
  )
})

test('the shared base focus fallback rings every keyboard stop in a neutral color', async () => {
  const css = await readFile(
    new URL('../../../packages/ui/src/styles.css', import.meta.url),
    'utf8'
  )
  assert.doesNotMatch(css, /\.salp-[\w-]+[^{}]*\{/)
  const base = css.match(/@layer base\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
  // Focus moved to a non-stop, like a dialog or a tree, shows no ring; keyboard stops do.
  const end = base.indexOf('):focus-visible')
  const selector = end < 0 ? '' : base.slice(base.lastIndexOf(':is(', end), base.indexOf('}', end))
  assert.match(base, /:focus\s*\{[^}]*outline-color:\s*var\(--salp-focus-outline\)/)
  for (const stop of ['button', 'input', "[role='treeitem']", "[tabindex]:not([tabindex='-1'])"])
    assert.ok(selector.includes(stop), `${stop} keeps the focus ring`)
  assert.match(selector, /outline:\s*2px solid var\(--salp-focus-outline\)/)
  assert.match(css, /--salp-focus-outline:\s*color-mix\([^;]*var\(--salp-text-muted\)/)
  assert.doesNotMatch(selector, /outline(?:-width|-style)?:\s*(?:none|0)(?:;|\s*\})/)
})
