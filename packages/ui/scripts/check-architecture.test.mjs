import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkImports, checkTooltips } from './check-architecture.mjs'

test('generic UI rejects IDE/Vue dependencies in imports, exports and lazy loads', () => {
  assert.equal(
    checkImports(
      "import { x } from '@salplabs/ide-core'; export * from '~/features'; import('vue')",
      { generic: true }
    ).length,
    3
  )
  assert.deepEqual(
    checkImports(
      "import { x } from '@ui-sdk/solid/menu'; import type { JSX } from '@solidjs/web'",
      {
        generic: true
      }
    ),
    []
  )
})
test('native Solid views consume public UI rather than Vue or vendor internals', () => {
  assert.equal(
    checkImports(
      "import X from './Legacy.vue'; import('@ui-sdk/solid/dialog'); export * from '../../../packages/ui/src/tree'"
    ).length,
    3
  )
  assert.deepEqual(
    checkImports(
      "import { Tree } from '@salplabs/ui'; import type { LegacyHost } from '../legacy/host'"
    ),
    []
  )
})

test('editor panel model and retained Vue action helpers execute without a DOM or Solid renderer', async () => {
  const { readFile } = await import('node:fs/promises')
  const { default: ts } = await import('typescript')
  const asModule = source =>
    `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, verbatimModuleSyntax: false } }).outputText).toString('base64')}`
  const modelSource = await readFile(
    new URL('../src/editor-panels/model.ts', import.meta.url),
    'utf8'
  )
  assert.deepEqual(checkImports(modelSource, { generic: true }), [])
  const modelUrl = asModule(modelSource)
  const model = await import(modelUrl)
  const descriptor = {
    id: 'outline',
    label: 'Outline',
    placement: 'left',
    defaultSize: 240,
    minSize: 180,
    maxSize: 420,
    collapsible: true
  }
  const state = model.createEditorPanelLayoutState([descriptor])
  model.setEditorPanelCollapsed(state, [descriptor], 'outline', true)
  assert.equal(state.collapsed.outline, true)
  const hostSource = await readFile(
    new URL('../../../apps/ide/app/workbench/panels/editorPanels.ts', import.meta.url),
    'utf8'
  )
  const host = await import(
    asModule(hostSource.replaceAll('@salplabs/ui/editor-panel-model', modelUrl))
  )
  assert.equal(
    host.createEditorPanelActionGroup([descriptor], state, { namespace: 'test' }).actions[0].id,
    'test.panel.outline'
  )
})

test('native title hints must use UI tooltips, including aliased controls and DOM mutation', () => {
  const source = `import { IconButton as Action } from '@salplabs/ui'
    const a = <div title="Full name" />
    const b = <Action title="Close" icon="x" label="Close" />
    button.setAttribute('title', 'Save')`
  assert.equal(checkTooltips(source).length, 3)
})

test('semantic titles, SVG accessible names and shared tooltips remain valid', () => {
  assert.deepEqual(
    checkTooltips(`
    const card = <Card title="Project" />
    const dialog = <Window title="Settings" />
    const icon = <svg><title>Warning</title></svg>
    const action = <Tooltip content="Save"><IconButton label="Save" icon="save" /></Tooltip>
  `),
    []
  )
})

test('the shared base focus fallback rings every keyboard stop in a neutral color', async () => {
  const { readFile } = await import('node:fs/promises')
  const css = await readFile(new URL('../src/styles.css', import.meta.url), 'utf8')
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
