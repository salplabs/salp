import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { onTestFinished, test, vi } from 'vite-plus/test'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  discoverSolidIcons,
  dynamicSolidIconNames,
  localSolidIconCollection,
  selectedSolidIconCollections,
  solidIcons
} from './solidIcons.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
/** Scanning every app and package source takes seconds of wall time on a busy machine. */
const FULL_SCAN = { timeout: 30_000 }

test('selects complete static app and package glyphs from local collections', FULL_SCAN, () => {
  const { names, files } = discoverSolidIcons(root)
  assert.equal(
    files.some(file => /\/gallery\/|\.(?:test|spec)\./.test(file)),
    false,
    'gallery and test icons belong to their own entry'
  )
  const selected = selectedSolidIconCollections(root, names)
  const icons = new Map(
    selected.flatMap(collection =>
      Object.entries(collection.icons).map(([name, icon]) => [`${collection.prefix}:${name}`, icon])
    )
  )
  for (const name of [
    'lucide:bot',
    'lucide:files',
    'lucide:arrow-down',
    'lucide:move-horizontal',
    'mdi:code-json',
    'mdi:minecraft'
  ]) {
    assert.ok(icons.get(name)?.body, `${name} is present offline`)
  }
  assert.equal(icons.size, names.length)
  assert.ok(icons.size < 1000, 'the bundle contains a selected subset, not entire collections')
  assert.deepEqual(
    selectedSolidIconCollections(root, ['lucide:globe-2'])[0].icons['globe-2'],
    selectedSolidIconCollections(root, ['lucide:earth'])[0].icons.earth
  )
  assert.throws(
    () => selectedSolidIconCollections(root, ['lucide:this-is-not-an-icon']),
    /Missing local Solid icons/
  )
})

test('leaves the shared line style out of icons, and only out of those that all of it applies to', () => {
  const [{ icons }] = selectedSolidIconCollections(root, ['lucide:check', 'lucide:search'])
  assert.deepEqual(icons.check, {
    body: '<path d="M20 6L9 17l-5-5"/>',
    width: 24,
    height: 24,
    isLine: true
  })
  assert.equal(icons.search.isLine, true)
  assert.ok(!/stroke|<g/.test(icons.search.body))
  const [mdi] = selectedSolidIconCollections(root, ['mdi:minecraft'])
  assert.equal(mdi.icons.minecraft.isLine, undefined)
  assert.ok(mdi.icons.minecraft.body.includes('fill="currentColor"'))
})

test('emits plain selected SVG data and tracks source files for Vite rebuilds', FULL_SCAN, () => {
  const plugin = solidIcons({ root })
  plugin.configResolved({ command: 'serve' })
  assert.equal(plugin.resolveId('some-other-module'), undefined)
  const id = plugin.resolveId('virtual:salp-solid-icons')
  const watched = []
  const source = plugin.load.call({ addWatchFile: path => watched.push(path) }, id)
  assert.ok(source.startsWith('export default ['))
  assert.ok(!source.includes('import '), 'no Iconify runtime collection imports')
  assert.ok(watched.some(path => path.endsWith('fileDefinition/entity.json')))
  assert.ok(watched.some(path => path.endsWith('sidebarPanes.ts')))
})

test('refreshes newly discovered dev glyphs through accepted HMR, including new and removed files', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'salp-solid-icons-')))
  const fixture = join(directory, 'apps/ide')
  for (const path of ['apps/ide/app', 'apps/ide/solid', 'packages'])
    mkdirSync(join(directory, path), { recursive: true })
  writeFileSync(join(fixture, 'package.json'), '{"type":"module"}')
  symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir')
  const file = join(fixture, 'solid/Filters.tsx')
  writeFileSync(file, 'const icon = "i-lucide-file"')
  const plugin = solidIcons({ root: fixture })
  plugin.configResolved({ command: 'serve' })
  const id = plugin.resolveId('virtual:salp-solid-icons')
  const collection = { id }
  const source = { id: file }
  const invalidations = []
  const environment = {
    name: 'client',
    moduleGraph: {
      getModuleById: queried => (queried === id ? collection : undefined),
      invalidateModule: (...args) => invalidations.push(args)
    }
  }
  const context = { environment, addWatchFile() {} }
  const load = () =>
    JSON.parse(plugin.load.call(context, id).slice('export default '.length, -1))[0].icons
  const update = (changed, type = 'update', modules = [source]) =>
    plugin.hotUpdate.call(context, {
      file: changed,
      type,
      modules,
      timestamp: 123,
      read: () => readFileSync(changed, 'utf8')
    })
  try {
    const watched = []
    plugin.configureServer({
      middlewares: { use() {} },
      watcher: { add: paths => watched.push(...paths) }
    })
    assert.ok(watched.includes(join(directory, 'packages')), 'new package files are watched')
    assert.equal(load()['list-filter'], undefined)
    writeFileSync(file, '<ToolbarButton icon="list-filter" label="Filter" />')
    assert.deepEqual(
      await update(file),
      [source, collection],
      'retain the source HMR boundary and update the accepted virtual dependency'
    )
    assert.deepEqual(invalidations[0], [collection, undefined, 123, true])
    assert.ok(load()['list-filter'].body, 'a newly named glyph is included without a page reload')
    writeFileSync(file, '<ToolbarButton icon="list-filter" label="Filter updated" />')
    assert.equal(await update(file), undefined, 'ordinary edits do not refresh identical icon data')
    const added = join(directory, 'packages/NewActions.tsx')
    writeFileSync(added, 'const icon = "i-lucide-list-x"')
    assert.deepEqual(await update(added, 'create', []), [collection])
    assert.ok(load()['list-x'].body)
    unlinkSync(added)
    assert.deepEqual(
      await update(added, 'delete', [collection]),
      [collection],
      'virtual updates are deduplicated'
    )
    assert.equal(load()['list-x'], undefined)
    assert.equal(invalidations.length, 3)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('discovers semantic icon props and descriptors without treating labels or resource names as glyphs', async () => {
  const { semanticIconNames } = await import('./semanticIcons.mjs')
  const names = semanticIconNames(
    'Actions.tsx',
    `
    const actions = [{iconName: 'file-clock'}, {icon: ready ? 'check' : 'loader-circle'}]
    const view = <><Icon name="move-horizontal"/><ToolbarButton icon={'rotate-cw'} label="Not an icon"/><FileTab backIcon="layers"/><Input name="person-standing"/></>
  `
  )
  assert.deepEqual(names.sort(), [
    'check',
    'file-clock',
    'layers',
    'loader-circle',
    'move-horizontal',
    'rotate-cw'
  ])
})

test('emits only the finite runtime metadata allowlist without SVG bodies in startup modules', () => {
  const plugin = solidIcons({ root })
  const emitted = []
  const id = plugin.resolveId('virtual:salp-solid-icon-loader')
  const source = plugin.load.call(
    {
      emitFile: asset => {
        emitted.push(asset)
        return 'asset' + emitted.length
      }
    },
    id
  )
  const expected = dynamicSolidIconNames(root).names
  assert.equal(emitted.length, 2)
  assert.ok(source.includes('import.meta.ROLLUP_FILE_URL_asset1'))
  assert.equal(source.includes('<path'), false)
  const lucide = JSON.parse(emitted.find(asset => asset.name === 'salp-icons-lucide.json').source)
  assert.equal(lucide.icons.airplay, undefined)
  assert.ok(lucide.icons.cloud?.body)
  const actual = emitted
    .flatMap(asset => {
      const collection = JSON.parse(asset.source)
      return Object.keys(collection.icons).map(name => `${collection.prefix}:${name}`)
    })
    .sort()
  assert.deepEqual(actual, expected)
  assert.ok(actual.length < 500, 'unused installed glyphs are not production assets')
  assert.equal(localSolidIconCollection(root, 'unknown'), undefined)
})

test('the dev fallback serves the same local data and never treats arbitrary URLs as an icon source', () => {
  const plugin = solidIcons({ root })
  let handle
  plugin.configResolved({ command: 'serve' })
  plugin.configureServer({
    watcher: { add() {} },
    middlewares: {
      use(handler) {
        handle = handler
      }
    }
  })
  let body
  const response = {
    setHeader() {},
    end(value) {
      body = JSON.parse(value)
    }
  }
  handle({ url: '/__salp-icons/lucide.json' }, response, () => assert.fail('expected local route'))
  assert.ok(body.icons.airplay.body)
  let next = false
  handle({ url: '/__salp-icons/unknown.json' }, response, () => {
    next = true
  })
  assert.equal(next, true)
  const source = plugin.load.call({}, plugin.resolveId('virtual:salp-solid-icon-loader'))
  assert.ok(source.includes('/__salp-icons/lucide.json'))
  assert.equal(source.includes('https://'), false)
})

test('production loader URLs point at emitted assets without eagerly importing collections', async () => {
  const { build } = await import('vite')
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'salp-icon-production-')))
  const fixture = join(directory, 'entry.mjs')
  writeFileSync(
    fixture,
    `import { loadIcon } from 'virtual:salp-solid-icon-loader'; window.loadIcon = loadIcon;`
  )
  try {
    const result = await build({
      configFile: false,
      root: directory,
      logLevel: 'silent',
      plugins: [solidIcons({ root })],
      build: {
        write: false,
        minify: false,
        rolldownOptions: { input: fixture, output: { format: 'es', entryFileNames: 'loader.js' } }
      }
    })
    const output = Array.isArray(result) ? result.flatMap(item => item.output) : result.output
    const assets = output.filter(item => item.type === 'asset')
    const chunks = output.filter(item => item.type === 'chunk')
    assert.equal(assets.length, 2)
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].dynamicImports.length, 0)
    assert.equal(chunks[0].code.includes('ROLLUP_FILE_URL_'), false)
    for (const asset of assets) {
      assert.ok(
        chunks[0].code.includes(asset.fileName),
        `${asset.fileName} has a resolved local URL`
      )
      assert.ok(Object.keys(JSON.parse(asset.source).icons).length < 500)
    }
    assert.equal(chunks[0].code.includes('<path'), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('local loader shares collection requests, retries failures and never resolves inherited object keys', async () => {
  const plugin = solidIcons({ root })
  plugin.configResolved({ command: 'serve' })
  const source = plugin.load.call({}, plugin.resolveId('virtual:salp-solid-icon-loader'))
  const { loadIcon } = await import(
    `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  )
  let requests = 0
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    assert.equal(url, '/__salp-icons/lucide.json')
    if (++requests === 1) throw new Error('temporary failure')
    return { ok: true, json: async () => ({ icons: { airplay: { body: '<path/>' } } }) }
  })
  onTestFinished(() => fetch.mockRestore())
  await assert.rejects(loadIcon('lucide:airplay'), /temporary failure/)
  const result = await Promise.all([loadIcon('i-lucide-airplay'), loadIcon('airplay')])
  assert.deepEqual(result, [{ body: '<path/>' }, { body: '<path/>' }])
  assert.equal(requests, 2)
  assert.equal(await loadIcon('constructor'), undefined)
  assert.equal(await loadIcon('https://example.com/icon.svg'), undefined)
  assert.equal(requests, 2)
})

test('production shakes glyphs with dead exports/modules and keeps lazy glyphs in their owner chunk', async () => {
  const { build } = await import('vite')
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'salp-icon-shaking-')))
  const fixture = join(directory, 'apps/ide')
  for (const path of ['apps/ide/app', 'apps/ide/solid', 'packages/ui/src'])
    mkdirSync(join(directory, path), { recursive: true })
  writeFileSync(join(fixture, 'package.json'), '{"type":"module"}')
  mkdirSync(join(directory, 'packages/data/source/bedrock/fileDefinition'), { recursive: true })
  writeFileSync(
    join(directory, 'packages/data/source/bedrock/fileDefinition/entity.json'),
    '{"icon":"mdi-minecraft"}'
  )
  symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir')
  writeFileSync(
    join(directory, 'packages/ui/src/icons.ts'),
    readFileSync(join(root, '../../packages/ui/src/icons.ts'))
  )
  writeFileSync(
    join(fixture, 'app/entry.ts'),
    `import { builtinIcon } from '../../../packages/ui/src/icons'; import { used } from './actions'; import icons from 'virtual:salp-solid-icons'; import { loadIcon } from 'virtual:salp-solid-icon-loader'; window.result = {used, icons, loadIcon, resolve: builtinIcon}; window.studio = () => import('../solid/studio');`
  )
  writeFileSync(
    join(fixture, 'app/actions.ts'),
    `export const used = {icon: 'files'}; export const unused = {icon: 'airplay'};`
  )
  writeFileSync(join(fixture, 'app/unreachable.ts'), `export const unseen = {icon: 'plane'};`)
  writeFileSync(join(fixture, 'solid/studio.ts'), `export const studio = {icon: 'paintbrush'};`)
  try {
    const result = await build({
      configFile: false,
      root: fixture,
      logLevel: 'silent',
      plugins: [solidIcons({ root: fixture })],
      build: {
        write: false,
        minify: true,
        rolldownOptions: { input: join(fixture, 'app/entry.ts') }
      }
    })
    const output = Array.isArray(result) ? result.flatMap(item => item.output) : result.output
    const chunks = output.filter(item => item.type === 'chunk')
    const code = chunks.map(chunk => chunk.code).join('\n')
    assert.ok(code.includes('files'))
    const body = selectedSolidIconCollections(root, ['lucide:files'])[0].icons.files.body
    assert.ok(
      code.includes(/\bd="([^"]+)"/.exec(body)[1]),
      'minification preserves the used registration and SVG'
    )
    assert.ok(code.includes('paintbrush'))
    assert.equal(code.includes('airplay'), false, 'unused export drops its glyph dependency')
    assert.equal(
      code.includes('plane'),
      false,
      'unreachable source is never scanned into production'
    )
    assert.equal(
      code.includes('mdi-weather-dust'),
      false,
      'unused shared default glyphs are eliminated'
    )
    assert.equal(
      chunks.find(chunk => chunk.isEntry).code.includes('paintbrush'),
      false,
      'studio SVG stays behind its dynamic import'
    )
    const icons = output
      .filter(item => item.type === 'asset')
      .flatMap(asset => {
        const collection = JSON.parse(asset.source)
        return Object.keys(collection.icons).map(name => `${collection.prefix}:${name}`)
      })
    assert.deepEqual(
      icons,
      ['mdi:minecraft'],
      'runtime data contributes exactly its finite allowlist'
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('runtime assets cover protocol metadata owners rather than a copied glyph inventory', () => {
  const dynamic = dynamicSolidIconNames(root)
  for (const name of [
    'mdi:minecraft',
    'mdi:wrench',
    'mdi:alarm',
    'mdi:arrow-projectile',
    'mdi:ab-testing',
    'lucide:wand-sparkles',
    'lucide:cloud',
    'lucide:shirt',
    'lucide:earth'
  ])
    assert.ok(dynamic.names.includes(name), name)
  for (const owner of [
    'fileDefinition/entity.json',
    'packDefinitions.json',
    'experimentalGameplay.json',
    'studio/particle/templates.json',
    'studio/particle/sprites.json',
    'project/src/scaffold.rs'
  ])
    assert.ok(
      dynamic.files.some(file => file.endsWith(owner)),
      owner
    )
  assert.equal(
    dynamic.names.includes('mdi:panda'),
    false,
    'an obsolete hand-copied glyph is not shipped'
  )
})

test('rewrites semantic JSX literals and finite computed maps without changing labels', async () => {
  const { semanticIconReferences } = await import('./semanticIcons.mjs')
  const source = `const iconFor = tone => ({success: 'circle-check', default: 'info'})[tone]; const view = <Icon name="move-horizontal" label="Move" />;`
  assert.deepEqual(
    semanticIconReferences('Actions.tsx', source).map(item => item.name),
    ['circle-check', 'info', 'move-horizontal']
  )
  const plugin = solidIcons({ root })
  const output = plugin.transform(source, join(root, 'solid/IconFixture.tsx')).code
  assert.match(output, /name=\{__salpGlyph2\}/)
  assert.ok(output.includes('label="Move"'))
  const panelSource = readFileSync(
    join(root, '../../packages/ui/src/editor-panels/model.ts'),
    'utf8'
  )
  for (const edge of ['left', 'right', 'bottom'])
    assert.ok(
      semanticIconReferences('model.ts', panelSource).some(
        item => item.name === `i-lucide-panel-${edge}-open`
      )
    )
})

test('production bundles the device page glyphs', () => {
  const file = join(root, 'sidecar/Sidecar.tsx')
  const output = solidIcons({ root }).transform(readFileSync(file, 'utf8'), file)?.code ?? ''
  for (const name of ['i-lucide-tag', 'i-lucide-layers'])
    assert.ok(output.includes(`virtual:salp-solid-glyph/${name}`), name)
})

test('bundles glyphs in a checkout below a folder that is skipped inside of it', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'salp-solid-icons-')))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const fixture = join(directory, '.cache/apps/ide')
  mkdirSync(join(fixture, 'solid'), { recursive: true })
  writeFileSync(join(fixture, 'package.json'), '{"type":"module"}')
  symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir')
  const plugin = solidIcons({ root: fixture })
  const source = '<Icon name="move-horizontal" />'
  assert.ok(plugin.transform(source, join(fixture, 'solid/View.tsx'))?.code.includes('glyph/'))
  assert.equal(plugin.transform(source, join(fixture, 'solid/dist/View.tsx')), undefined)
})
