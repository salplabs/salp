import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import {
  checkIdeStartup,
  EXTENSION_IMPLEMENTATIONS,
  STUDIO_CONTRIBUTIONS
} from './checkWebBuild.mjs'

function fixture() {
  const manifest = {
    '_main-hash.js': {
      name: 'main',
      file: 'assets/main-hash.js',
      dynamicImports: [
        '_compose-hash.js',
        '_composition-hash.js',
        'solid/runtime/host.ts',
        'solid/runtime/mount.ts',
        'solid/shell/mountShell.tsx',
        'solid/extensions/createUiExtensions.ts'
      ]
    },
    '_compose-hash.js': { name: 'composeIdeContributions', file: 'assets/compose-hash.js' },
    '_composition-hash.js': { name: 'ideComposition', file: 'assets/composition-hash.js' }
  }
  for (const source of [
    'solid/runtime/host.ts',
    'solid/runtime/mount.ts',
    'solid/shell/mountShell.tsx',
    'solid/extensions/createUiExtensions.ts'
  ]) {
    manifest[source] = {
      src: source,
      file: `assets/${source.split('/').at(-1)}.js`,
      isDynamicEntry: true
    }
  }
  for (const source of EXTENSION_IMPLEMENTATIONS) {
    manifest[source] = {
      src: source,
      file: `assets/${source.split('/').at(-1)}.js`,
      isDynamicEntry: true
    }
  }
  for (const [name, { source }] of Object.entries(STUDIO_CONTRIBUTIONS)) {
    manifest[source] = { src: source, file: `assets/${name}-hash.js`, isDynamicEntry: true }
  }
  manifest['_compose-hash.js'].dynamicImports = Object.keys(manifest).filter(key =>
    key.startsWith('app/features/')
  )
  return {
    manifest,
    html: '<script type="module" src="/assets/main-hash.js"></script>',
    readChunk: () =>
      'const icons={"folder-tree":{body:"svg"},"hard-drive":{body:"svg"},"file-code":`svg`};'
  }
}

test('reads hashed shared entry keys from HTML and follows asynchronous Solid bootstrap imports', () => {
  const result = checkIdeStartup(fixture())
  assert.equal(result.studios.length, 8)
  assert.equal(result.reachable.has('_compose-hash.js'), true)
  assert.equal(result.reachable.has('solid/shell/mountShell.tsx'), true)
  assert.equal(result.reachable.has('solid/extensions/createUiExtensions.ts'), true)
})
test('recognizes the workbench loader inlined into the HTML entry', () => {
  const input = fixture()
  input.manifest['index.html'] = {
    ...input.manifest['_main-hash.js'],
    src: 'index.html',
    name: 'app',
    imports: ['_other-main.js']
  }
  delete input.manifest['_main-hash.js']
  input.manifest['_other-main.js'] = { name: 'main', file: 'assets/other-main.js' }
  const { reachable } = checkIdeStartup(input)
  assert.ok(reachable.has('solid/runtime/mount.ts'))
})

test('detects a studio reached through an async shell bootstrap and through a new main async module', () => {
  for (const edge of ['shell', 'main']) {
    const input = fixture(),
      studio = 'app/features/flow/flowFeatureContribution.ts'
    if (edge === 'shell') input.manifest['solid/shell/mountShell.tsx'].imports = [studio]
    else {
      input.manifest['new-bootstrap'] = { file: 'assets/new.js', imports: [studio] }
      input.manifest['_main-hash.js'].dynamicImports.push('new-bootstrap')
    }
    assert.throws(
      () => checkIdeStartup(input),
      /flowFeatureContribution.ts leaked onto the startup import graph/
    )
  }
})
test('rejects missing manifest references, absent bootstrap modules, and missing studios', () => {
  const input = fixture()
  input.manifest['solid/runtime/mount.ts'].imports = ['missing-node']
  assert.throws(() => checkIdeStartup(input), /manifest import missing-node is missing/)
  const missingBootstrap = fixture()
  missingBootstrap.manifest['_main-hash.js'].dynamicImports = missingBootstrap.manifest[
    '_main-hash.js'
  ].dynamicImports.filter(key => key !== '_compose-hash.js')
  assert.throws(
    () => checkIdeStartup(missingBootstrap),
    /startup bootstrap app\/features\/composeIdeContributions.ts is missing/
  )
  const missingStudio = fixture()
  delete missingStudio.manifest['app/features/flow/flowFeatureContribution.ts']
  assert.throws(() => checkIdeStartup(missingStudio), /exactly one flow studio/)
  assert.throws(
    () =>
      checkIdeStartup({
        ...fixture(),
        html: '<script type="module" src="/assets/unknown.js"></script>'
      }),
    /HTML module .* is missing/
  )
})
test('requires offline icons in the startup graph and rejects contribution HTML preloads', () => {
  const input = fixture()
  input.readChunk = () => '"folder-tree":{body:"svg"},"hard-drive":{body:"svg"}'
  assert.throws(() => checkIdeStartup(input), /file-code must be bundled/)
  const preload = fixture()
  preload.html += '<link rel="modulepreload" href="/assets/flow-hash.js">'
  assert.throws(() => checkIdeStartup(preload), /flowFeatureContribution.ts leaked/)
})

test('requires the separately lazy server preview and rejects loading it through bootstrap', () => {
  const input = fixture(),
    source = 'app/features/serverPreview/serverPreviewFeatureContribution.ts'
  input.manifest['solid/runtime/mount.ts'].imports = [source]
  assert.throws(() => checkIdeStartup(input), /serverPreviewFeatureContribution.ts leaked/)
  delete input.manifest[source]
  assert.throws(() => checkIdeStartup(input), /exactly one server-preview studio/)
})

test('accepts reachable per-glyph registrations and rejects name-only icon inventories', () => {
  const input = fixture()
  input.readChunk = () =>
    'const a=g(`folder-tree`,{body:`<path/>`}),b=g("i-lucide-hard-drive",{body:"<path/>"}),c=g("file-code",{body:"<path/>"});'
  assert.doesNotThrow(() => checkIdeStartup(input))
  input.readChunk = () =>
    'g(`folder-tree`,`<path d="M1 1"/>`);g("hard-drive","<path/>");g("file-code","<path/>");'
  assert.doesNotThrow(() => checkIdeStartup(input))
  input.readChunk = () => 'g("folder-tree","not geometry");'
  assert.throws(() => checkIdeStartup(input), /folder-tree must be bundled/)
  input.readChunk = () => 'const names=["folder-tree","hard-drive","file-code"];'
  assert.throws(() => checkIdeStartup(input), /folder-tree must be bundled/)
})

test('keeps extension implementations out of the eager registration chunk', () => {
  const input = fixture()
  input.manifest['solid/extensions/createUiExtensions.ts'].imports = [EXTENSION_IMPLEMENTATIONS[0]]
  assert.throws(() => checkIdeStartup(input), /unwrap.ts leaked/)
})
