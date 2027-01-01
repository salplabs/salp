import { strict as assert } from 'node:assert'
import { test } from 'vite-plus/test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  globSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { loadConfigFromFile } from 'vite'
import exceptions from '../../../lint/exceptions.mjs'

// Load the production lint config, then exercise it through the actual Vite+ CLI.
// Isolated directories let pilot probes use real paths without overwriting sources.
const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const vp = fileURLToPath(
  new URL('./bin/vp', pathToFileURL(require.resolve('vite-plus/package.json')))
)
const loaded = await loadConfigFromFile(
  { command: 'serve', mode: 'test' },
  join(root, '../../vite.config.ts')
)
assert.ok(loaded?.config.lint)
/** Lints `files`, a source text by path from the root of the repository. */
const lintFiles = (files, config = loaded.config.lint) => {
  const directory = mkdtempSync(join(tmpdir(), 'salp-lint-'))
  try {
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({ name: 'lint-probe', private: true, type: 'module' })
    )
    symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'junction')
    writeFileSync(
      join(directory, 'vite.config.mjs'),
      'export default ' + JSON.stringify({ lint: config })
    )
    for (const [file, source] of Object.entries(files)) {
      const path = join(directory, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, source)
    }
    const args = [vp, 'lint', ...Object.keys(files), '--format', 'json']
    const result = spawnSync(process.execPath, args, { cwd: directory, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.ok(result.status === 0 || result.status === 1, result.stderr)
    let report
    try {
      report = JSON.parse(result.stdout)
    } catch {
      assert.fail(result.stderr + result.stdout)
    }
    assert.ok(Array.isArray(report.diagnostics), result.stdout)
    return report.diagnostics.map(message => ({
      ...message,
      ruleId: message.code?.replace(/^([^()]+)\(([^)]+)\)$/, '$1/$2')
    }))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
const lint = async (source, file = 'app/shell/ui/lintProbe.tsx') =>
  lintFiles({ [file.startsWith('packages/') ? file : join('apps/ide', file)]: source })

for (const [name, source, rule] of [
  [
    'removed v1 APIs',
    `import { onMount } from 'solid-js'; export function useBad() { onMount(() => {}); }`,
    'solid/removed-api'
  ],
  [
    'one-phase effects from signals',
    `import { createEffect } from '@solidjs/signals'; export function useBad() { createEffect(() => {}); }`,
    'solid/no-single-arg-create-effect'
  ],
  [
    'writes inside derivations',
    `import { createSignal, createMemo } from '@solidjs/signals'; export function useBad() { const [count, setCount] = createSignal(0); return createMemo(() => { setCount(2); return count(); }); }`,
    'solid/no-write-in-pure-computation'
  ],
  [
    'store writes outside draft setters',
    `import { createStore } from '@solidjs/signals'; export function createBad() { const [state] = createStore({ count: 0 }); state.count = 1; return state; }`,
    'solid/no-store-mutation-outside-setter'
  ],
  [
    'accessor values passed as props',
    `import { createSignal } from 'solid-js'; export function Example() { const [count, setCount] = createSignal(0); return <input value={count} onInput={() => setCount(1)} />; }`,
    'solid/no-accessor-as-prop'
  ],
  [
    'boolean enumerated DOM attributes',
    `export function Example() { return <img draggable={false} alt="" />; }`,
    'solid/no-boolean-enumerated-attribute'
  ]
]) {
  test(`Solid 2 correctness rejects ${name}`, async () => {
    const messages = await lint(source)
    assert.ok(
      messages.some(message => message.ruleId === rule),
      JSON.stringify({ rule, messages })
    )
  })
}

test('the reactivity pilot catches frozen props and accepts native async derivations', async () => {
  const file = 'app/project/library/ui/ProjectLibrary.tsx'
  const bad = `export function Example(props) { const text = props.text; return <p>{text}</p>; }`
  assert.ok((await lint(bad, file)).some(message => message.ruleId === 'solid/reactivity'))
  const good = `import { createDeferred, createSignal } from '@solidjs/signals'; export function Example() { const [query, setQuery] = createSignal(''); const results = createDeferred(() => Promise.resolve(query())); return <><input value={query()} onInput={event => setQuery(event.currentTarget.value)} /><p>{results()}</p></>; }`
  assert.deepEqual(await lint(good, file), [])
})

test('correct boolean-string attributes and split effects remain valid', async () => {
  const source = `import { createEffect, createSignal } from '@solidjs/signals'; export function Example() { const [count, setCount] = createSignal(0); createEffect(count, value => { document.title = String(value); }); return <button onClick={() => setCount(value => value + 1)}><img draggable="false" alt="" />{count()}</button>; }`
  assert.deepEqual(await lint(source), [])
})

test('native draft store setters remain valid', async () => {
  const source = `import { createStore } from '@solidjs/signals'; export function Example() { const [state, setState] = createStore({ count: 0 }); return <button onClick={() => setState(draft => { draft.count++; })}>{state.count}</button>; }`
  assert.deepEqual(await lint(source), [])
})

for (const [name, source, rule] of [
  ['var declarations', 'export var count = 1', 'eslint/no-var'],
  ['unchanged let bindings', 'let count = 1; export { count }', 'eslint/prefer-const'],
  ['unused bindings', 'const unused = 1; export {}', 'eslint/no-unused-vars']
]) {
  test(`IDE lint rejects ${name}`, async () => {
    const messages = await lint(source)
    assert.ok(
      messages.some(message => message.ruleId === rule),
      JSON.stringify({ rule, messages })
    )
  })
}

for (const [name, file, source] of [
  [
    'browser storage in the workspace',
    'packages/ide-core/src/workspace/x.ts',
    "import('@salplabs/ide-runtime/browser')"
  ],
  [
    'native calls in the workspace',
    'packages/ide-core/src/workspace/x.ts',
    "export * from '@tauri-apps/api/core'"
  ],
  [
    'other packages in layout',
    'packages/ide-core/src/layout/x.ts',
    "import '@salplabs/task-queue'"
  ],
  ['gallery code in components', 'packages/ui/src/x.ts', "import('../gallery/demo')"],
  ['UI internals', 'app/probe.ts', "export * from '../../../packages/ui/src/tree'"],
  ['vendor controls', 'app/probe.ts', "import('@ui-sdk/solid/dialog')"],
  ['gallery code', 'app/probe.ts', "import('../../../packages/ui/gallery/workbench')"],
  ['example packages', 'app/probe.ts', "import('@salplabs/example-ui-extension')"],
  ['IDE code in components', 'packages/ui/src/x.ts', "import '@salplabs/ide-core'"],
  ['editor code in components', 'packages/ui/src/x.ts', "import('@salplabs/editor-model/view')"],
  ['app code in the gallery', 'packages/ui/gallery/x.ts', "export * from '~/features'"],
  ['the root runtime barrel', 'app/lintProbe.ts', "import { x } from '@salplabs/ide-runtime'"],
  [
    'the root runtime barrel dynamically',
    'app/lintProbe.ts',
    "export const x = () => import('@salplabs/ide-runtime')"
  ],
  [
    'host registration in editor packages',
    'packages/editor-probe/src/index.ts',
    "import { x } from '@salplabs/ide-core'"
  ],
  [
    'application aliases in editor packages',
    'packages/editor-probe/src/index.ts',
    "import { x } from '~/utils/x'"
  ],
  [
    'the runtime in editor packages',
    'packages/editor-probe/src/index.ts',
    "import { x } from '@salplabs/ide-runtime/protocol'"
  ],
  [
    'application aliases in feature models',
    'app/features/probe/model/index.ts',
    "import { x } from '~/utils/x'"
  ],
  [
    'feature folders from feature models',
    'app/features/probe/model/index.ts',
    "import { x } from '../registration'"
  ]
]) {
  test(`import boundaries reject ${name}`, async () => {
    const messages = await lint(source, file)
    assert.ok(
      messages.some(message => message.ruleId === 'eslint/no-restricted-imports'),
      JSON.stringify(messages)
    )
  })
}

test('desktop transport imports must be dynamic outside tests', async () => {
  const eager = "import { desktop } from '@salplabs/ide-runtime/desktop'; export { desktop }"
  const rule = 'salp/no-eager-desktop-import'
  assert.ok((await lint(eager, 'app/lintProbe.ts')).some(message => message.ruleId === rule))
  assert.deepEqual(await lint(eager, 'app/lintProbe.test.ts'), [])
  for (const source of [
    "export const load = () => import('@salplabs/ide-runtime/desktop')",
    "import type { Desktop } from '@salplabs/ide-runtime/desktop'; export type { Desktop }"
  ])
    assert.deepEqual(await lint(source, 'app/lintProbe.ts'), [])
})

test('class names are joined with the helper', async () => {
  const rule = 'salp/no-class-list'
  const probe = value => `export const Example = props => <p class={${value}} />`
  for (const list of ["['a', props.class]", '{ a: props.isA }'])
    assert.ok(
      (await lint(probe(list))).some(message => message.ruleId === rule),
      list
    )
  const good = "import { classes } from '@salplabs/ui'; " + probe("classes('a', props.class)")
  assert.deepEqual(await lint(good), [])
})

test('the setup of a component or hook does not copy state', async () => {
  const rule = 'salp/no-state-copy'
  const probe = body => `export function useProbe(props) { ${body} }`
  for (const copy of [
    'const { busy } = props.model.state; return busy',
    'return { ...props.model.state }'
  ])
    assert.ok(
      (await lint(probe(copy))).some(message => message.ruleId === rule),
      copy
    )
  // A function runs again for each reader.
  for (const read of [
    'return () => { const { busy } = props.model.state; return busy }',
    'return () => props.model.state.busy'
  ])
    assert.deepEqual(await lint(probe(read)), [])
})

/** The probes that break `rule`, linted in one run. `probes` has source texts by path in the app. */
const breaking = (rule, probes) => {
  const files = Object.entries(probes).map(([file, source]) => [`apps/ide/${file}`, source])
  return lintFiles(Object.fromEntries(files))
    .filter(message => message.ruleId === rule)
    .map(message => message.filename.replaceAll('\\', '/').replace('apps/ide/', ''))
    .sort()
}

test('a signal is taken apart where it is made', () => {
  const probe = (code, name = 'createSignal') =>
    `import { ${name} } from '@solidjs/signals'; export function useProbe() { ${code} }`
  const probes = {
    'app/alias.ts': probe('const busy = ref(false); return busy', 'createSignal as ref'),
    'app/object.ts': probe('return { busy: createSignal(false) }'),
    'app/tuple.ts': probe('const busy = createSignal(false); return busy'),
    'app/valid.ts': probe('const [busy, setBusy] = createSignal(false); return { busy, setBusy }')
  }
  assert.deepEqual(breaking('salp/no-signal-tuple', probes), [
    'app/alias.ts',
    'app/object.ts',
    'app/tuple.ts'
  ])
})

test('memos, effects and components do not read current values', () => {
  const hook = code =>
    `import { createEffect, createMemo, untrack } from '@solidjs/signals'; export function useProbe(busy, docs, list) { ${code} }`
  const view = jsx => `export const Probe = props => ${jsx}`
  const probes = {
    'app/callback.ts': hook('return createMemo(() => list().filter(id => docs.isDirtyNow(id)))'),
    'app/effect.ts': hook('createEffect(() => busy.now, () => {})'),
    'app/memo.ts': hook('return createMemo(() => docs.isDirtyNow("a"))'),
    'app/shell/ui/attribute.tsx': view('<button disabled={props.busy.now}>Save</button>'),
    'app/shell/ui/content.tsx': view('<p>{props.draftsNow().length}</p>'),
    'app/shell/ui/render.tsx': view('<props.List each={() => props.list.now} />'),
    'app/valid.ts': hook(`
      createEffect(() => busy.value, () => docs.save(busy.now))
      createMemo(() => untrack(() => busy.now))
      createMemo(() => list().then(() => busy.now))
      createMemo(() => Date.now() + performance.now())
      return () => docs.isDirtyNow('a')
    `),
    'app/shell/ui/valid.tsx': view(
      '<button ref={node => props.show(node, props.busy.now)} onClick={() => props.list().forEach(id => props.isDirtyNow(id))}>{props.busy.value}</button>'
    )
  }
  assert.deepEqual(breaking('salp/no-tracked-now', probes), [
    'app/callback.ts',
    'app/effect.ts',
    'app/memo.ts',
    'app/shell/ui/attribute.tsx',
    'app/shell/ui/content.tsx',
    'app/shell/ui/render.tsx'
  ])
})

test('editor groups call typed actions and keep pane events structured', () => {
  const probes = {
    'app/workbench/editor/commands.ts': 'export const __exposed = {}',
    'app/workbench/editor/group.ts': "export const focus = emit => emit('focus')",
    'app/workbench/editor/menu.ts': "export const close = api => api.emit('request-close')",
    'app/workbench/editor/pane.ts': "export const open = api => api.emit({ type: 'open-path' })",
    'app/workbench/editor/tabs.ts':
      'export const select = (actions, id) => actions.activateTab(id)',
    'app/other.ts': "export const log = events => events.emit('log')"
  }
  assert.deepEqual(breaking('salp/direct-editor-commands', probes), [
    'app/workbench/editor/commands.ts',
    'app/workbench/editor/group.ts',
    'app/workbench/editor/menu.ts'
  ])
})

test('state and logic know no components', () => {
  const component = './project/library/ui/ProjectLibrary'
  const load = `export const load = () => import('${component}')`
  const probes = {
    'app/alias.ts': `export * from '~/${component.slice(2)}'`,
    'app/dynamic.ts': load,
    'app/features/flow/logic.ts': "export * from './ui/FlowEditor'",
    'app/features/flow/ui/valid.ts':
      "export * from '../../model/ui/parts'; export * from '~/shell/ui/ShellLayout'",
    'app/feature.ts': "export const load = () => import('~/features/flow/ui/parts')",
    'app/boot/valid.ts': "export * from '../shell/ui/ShellLayout'",
    'app/jsx.tsx': 'export const Text = () => <p />',
    'app/session/workbench/valid.ts': "export * from '~/shell/ui/ShellLayout'",
    'app/static.ts': `import { ProjectLibrary } from '${component}'; export { ProjectLibrary }`,
    'app/type.ts': `export type { ProjectLibrary } from '${component}'`,
    'app/typeImport.ts': `export type Library = import('${component}').ProjectLibrary`,
    'app/valid.ts': "export { createSignal } from 'solid-js'; export * from '@salplabs/ui/theme'",
    'app/valid.test.ts': load,
    'app/valid.fixture.ts': load,
    'app/validFixture.ts': load
  }
  assert.deepEqual(breaking('salp/no-component-in-model', probes), [
    'app/alias.ts',
    'app/dynamic.ts',
    'app/feature.ts',
    'app/features/flow/logic.ts',
    'app/jsx.tsx',
    'app/static.ts',
    'app/type.ts',
    'app/typeImport.ts'
  ])
})

for (const [rule, files] of Object.entries(exceptions)) {
  test(`every exception of ${rule} is still needed`, () => {
    const { jsPlugins } = loaded.config.lint
    const sources = files.map(file => [file, readFileSync(join(root, '../..', file), 'utf8')])
    const messages = files.length
      ? lintFiles(Object.fromEntries(sources), {
          categories: { correctness: 'off' },
          jsPlugins,
          rules: { [rule]: 'error' }
        })
      : []
    const broken = new Set(messages.map(message => message.filename.replaceAll('\\', '/')))
    assert.deepEqual(
      files.filter(file => !broken.has(file)),
      [],
      'Remove these files from lint/exceptions.mjs'
    )
  })
}

test('rows name their attributes', async () => {
  const rule = 'salp/no-row-spread'
  const probe = name =>
    `import { omit } from 'solid-js'; export function ${name}(props) { const rest = omit(props, 'class'); return <p {...rest} class={props.class} /> }`
  assert.ok((await lint(probe('FileRow'))).some(message => message.ruleId === rule))
  assert.deepEqual(await lint(probe('FileDialog')), [])
  assert.deepEqual(await lint(probe('FileRow').replace('<p ', '<props.as ')), [])
})

test('feature models may import other feature models and libraries', async () => {
  const source =
    "import { a } from '../../other/model/a'; import { b } from './b'; import { c } from '@salplabs/protocol'; export { a, b, c }"
  assert.deepEqual(await lint(source, 'app/features/probe/model/index.ts'), [])
})

test('package correctness rules use the shared workspace config', async () => {
  const messages = await lint('debugger', 'packages/task-queue/src/lintProbe.ts')
  assert.ok(messages.some(message => message.ruleId === 'eslint/no-debugger'))
})

// Solid JSX drops whitespace that contains a line break, so text and `{expression}` children on
// separate lines render joined ("Ln12"). Keep mixed text in one template literal instead.
test('Solid JSX keeps text and expressions on one line', () => {
  const app = join(root, 'app')
  const text = line =>
    /^[^<>{}=;`'"[\]]+$/.test(line) &&
    !/[\w$]\(/.test(line) &&
    !/^(?:\/\/|\/\*|\*|[()?:|]|&&|\.\.\.)/.test(line) &&
    !/[,(]$/.test(line) &&
    !/^[\w$]+\??:/.test(line)
  // Formatted object literals and index expressions are arguments, not JSX children.
  const expression = (line = '') => /^\{(?!' '\}|\/\*|\.\.\.)./.test(line) && !/[,[]$/.test(line)
  // Other tests keep temporary files in folders with a dot.
  const joined = globSync('**/*.tsx', {
    cwd: app,
    exclude: name => name.startsWith('.')
  }).flatMap(file => {
    const lines = readFileSync(join(app, file), 'utf8')
      .split('\n')
      .map(line => line.trim())
    return lines.flatMap((line, index) =>
      text(line) && (expression(lines[index - 1]) || expression(lines[index + 1]))
        ? [`${file}:${index + 1}: ${line}`]
        : []
    )
  })
  assert.deepEqual(joined, [])
})

test('native titles on elements, aliased controls and DOM mutations bypass shared tooltips', () => {
  const source = `import { IconButton as Action } from '@salplabs/ui'
    export const view = <><div title="Full name" /><Action title="Close" />
      <Card title="Project" /><Window title="Settings" /><svg><title>Warning</title></svg>
      <Tooltip content="Save"><IconButton label="Save" icon="save" /></Tooltip></>
    button.setAttribute('title', 'Save')`
  for (const file of [
    'apps/ide/app/shell/ui/probe.tsx',
    'packages/ui/src/probe.tsx',
    'packages/ui/gallery/probe.tsx'
  ]) {
    const messages = lintFiles({ [file]: source })
    assert.equal(
      messages.filter(message => message.ruleId === 'salp/no-native-tooltip').length,
      3,
      JSON.stringify(messages)
    )
  }
})

test('extension tests can mount the example and workspace code can schedule tasks', () => {
  assert.deepEqual(
    lintFiles({
      'apps/ide/app/extensions/ui/probe.test.ts': "import '@salplabs/example-ui-extension'",
      'packages/ide-core/src/workspace/probe.ts': "import '@salplabs/task-queue'",
      'packages/ui/src/probe.ts': "import '@ui-sdk/solid/menu'"
    }),
    []
  )
})
