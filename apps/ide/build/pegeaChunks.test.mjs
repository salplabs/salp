import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { checkPegeaRegistrations, startupPreloads } from './pegeaChunks.ts'

const html = '<script type="module" src="/main.js"></script>'
const pegea = '/repo/packages/pegea/src/'
const lsp = '/repo/packages/pegea-lsp/src/'
const chunk = (fileName, moduleIds, imports = []) => ({
  type: 'chunk',
  fileName,
  moduleIds,
  imports
})

// Deliberately omit the pure index and document re-exports.
function fixture() {
  return {
    'main.js': { ...chunk('main.js', ['main.ts']), dynamicImports: ['boot.js', 'view.js'] },
    'boot.js': chunk('boot.js', ['shell.ts'], ['text.js']),
    'text.js': chunk('text.js', [pegea + 'model/document.ts', pegea + 'model/selection.ts']),
    'view.js': chunk(
      'view.js',
      [pegea + 'view/palette.ts', pegea + 'view/editorView.ts'],
      ['text.js']
    ),
    'features.js': chunk(
      'features.js',
      [
        ...['selectionMatches', 'search', 'split', 'diff/changeMarkers', 'diff/diffView'].map(
          name => pegea + 'extensions/' + name + '.ts'
        ),
        ...['diagnostics', 'links', 'local', 'snippet'].map(name => lsp + name + '.ts')
      ],
      ['view.js']
    )
  }
}

test('allows split editor implementations but requires each registration exactly once', () => {
  const bundle = fixture()
  checkPegeaRegistrations(bundle)
  for (const id of [pegea + 'view/palette.ts', pegea + 'extensions/search.ts', lsp + 'links.ts']) {
    const duplicate = chunk('copy.js', [id.replaceAll('/', '\\') + '?copy'])
    assert.throws(
      () => checkPegeaRegistrations({ ...bundle, 'copy.js': duplicate }),
      /Duplicate registration .* and copy.js/
    )
  }
  bundle['features.js'].moduleIds.pop()
  assert.throws(() => checkPegeaRegistrations(bundle), /Missing registration .*snippet.ts/)
})

test('web preloads only the boot closure and rejects an indirect UI import', () => {
  const bundle = fixture()
  const roots = new Set(['shell.ts'])
  assert.deepEqual([...startupPreloads(bundle, html, '/', roots)], ['/boot.js', '/text.js'])
  bundle['text.js'].imports.push('boot.js', 'view.js')
  assert.throws(
    () => startupPreloads(bundle, html, '/', roots),
    /editor UI reached startup through view.js/
  )
})

test('requires every web boot import, HTML root and static dependency to resolve', () => {
  const bundle = fixture()
  assert.throws(() => startupPreloads(bundle, html, '/', new Set()), /No web boot imports/)
  assert.throws(
    () => startupPreloads(bundle, html, '/', new Set(['shell.ts', 'missing.ts'])),
    /Missing boot module: missing.ts/
  )
  assert.throws(
    () => startupPreloads(bundle, html.replace('main.js', 'missing.js'), '/'),
    /Missing startup chunk: missing.js/
  )
  bundle['main.js'].imports.push('missing.js')
  assert.throws(() => startupPreloads(bundle, html, '/'), /Missing startup chunk: missing.js/)
})

test('resolves HTML modules under the configured base path', () => {
  const bundle = fixture()
  const page = html.replace('/main.js', '/app/main.js')
  assert.deepEqual(
    [...startupPreloads(bundle, page, '/app/', new Set(['shell.ts']))],
    ['/app/boot.js', '/app/text.js']
  )
  bundle['main.js'].imports.push('view.js')
  assert.throws(() => startupPreloads(bundle, page, '/app/'), /editor UI reached startup/)
})

test('checks static desktop scripts and explicit HTML preloads without adding links', () => {
  const bundle = fixture()
  bundle['main.js'].imports.push('boot.js')
  assert.equal(startupPreloads(bundle, html, '/').size, 0)
  const preload = '<link rel="modulepreload" href="/features.js">'
  assert.throws(
    () => startupPreloads(bundle, html + preload, '/'),
    /editor UI reached startup through features.js/
  )
  bundle['text.js'].moduleIds.push(pegea + 'model/editorModel.ts')
  assert.throws(
    () => startupPreloads(bundle, html, '/'),
    /editor UI reached startup through text.js/
  )
})
