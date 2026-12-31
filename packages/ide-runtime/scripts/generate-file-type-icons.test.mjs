import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, test } from 'vite-plus/test'
import {
  checkFileTypeIcons,
  generateFileTypeIcons,
  generatePackTypes,
  projectFileTypeIcon,
  readFileTypeIconSources,
  serializeCatalog
} from './generate-file-type-icons.mjs'

function definition(id, overrides = {}) {
  const { icon = 'mdi-cube', detect = {}, ...rest } = overrides
  return {
    id,
    icon,
    detect: {
      packType: 'behaviorPack',
      scope: 'entities/',
      matcher: ['entities/**/*', 'entities/*'],
      fileExtensions: ['.json'],
      ...detect
    },
    ...rest
  }
}

test('the checked-in projections cover every authored definition and pack and are current', () => {
  const { definitions, packs } = readFileTypeIconSources()
  const icons = generateFileTypeIcons(definitions)
  const packTypes = generatePackTypes(packs)
  assert.ok(definitions.length > 0)
  assert.deepEqual(
    icons.map(entry => entry.id),
    [...new Set(definitions.map(item => item.id))].sort()
  )
  assert.deepEqual(
    packTypes.map(entry => entry.id),
    packs.map(pack => pack.id)
  )
  const checked = checkFileTypeIcons()
  assert.equal(checked.icons, serializeCatalog(icons))
  assert.equal(checked.packTypes, serializeCatalog(packTypes))
  assert.equal(icons.find(entry => entry.id === 'entity').icon, 'mdi-minecraft')
  assert.equal(packTypes.find(entry => entry.id === 'behaviorPack').hex, '#ff5252')
})

test('projection normalizes scalar matchers/scopes and defaults missing icons', () => {
  const entry = projectFileTypeIcon({
    id: 'example',
    icon: null,
    detect: {
      packType: 'resourcePack',
      scope: 'texts/',
      matcher: 'texts/**/*',
      fileExtensions: ['.lang']
    }
  })
  assert.deepEqual(entry, {
    id: 'example',
    icon: 'mdi-file-outline',
    packType: 'resourcePack',
    matchers: ['texts/**/*'],
    scopes: ['texts/'],
    extensions: ['.lang']
  })
  assert.deepEqual(
    projectFileTypeIcon({
      id: 'sound',
      icon: 'mdi-file-music-outline',
      detect: { packType: 'resourcePack', scope: ['sounds/'], fileExtensions: ['.ogg'] }
    }).matchers,
    []
  )
})

test('pack type arrays and null pack types are preserved exactly', () => {
  assert.deepEqual(
    projectFileTypeIcon(
      definition('multi', {
        detect: {
          packType: ['behaviorPack', 'resourcePack'],
          scope: 'molang/',
          matcher: ['molang/*'],
          fileExtensions: ['.json']
        }
      })
    ).packType,
    ['behaviorPack', 'resourcePack']
  )
  assert.equal(
    projectFileTypeIcon({
      id: 'bridgeConfig',
      icon: 'mdi-cog-outline',
      detect: { matcher: ['config.json'] }
    }).packType,
    null
  )
})

test('projection order is deterministic', () => {
  const definitions = [definition('zebra'), definition('mouse')]
  const first = generateFileTypeIcons(definitions)
  assert.deepEqual(
    first.map(entry => entry.id),
    ['mouse', 'zebra']
  )
  assert.equal(
    serializeCatalog(first),
    serializeCatalog(generateFileTypeIcons([...definitions].reverse()))
  )
})

test('duplicate classifier aliases must agree after projection', () => {
  const first = definition('same')
  assert.deepEqual(
    generateFileTypeIcons([first, definition('same')]).map(entry => entry.id),
    ['same']
  )
  assert.throws(
    () => generateFileTypeIcons([first, definition('same', { icon: 'mdi-other' })]),
    /duplicate classifier aliases/
  )
})

test('aliases that only differ by pack type merge into a sorted pack list', () => {
  const first = definition('volume', { detect: { packType: 'worldTemplate' } })
  const second = definition('volume', { detect: { packType: 'behaviorPack' } })
  assert.deepEqual(generateFileTypeIcons([first, second])[0].packType, [
    'behaviorPack',
    'worldTemplate'
  ])
  assert.deepEqual(generateFileTypeIcons([second, first])[0].packType, [
    'behaviorPack',
    'worldTemplate'
  ])
})

test('pack accents require a known hex for every pack definition', () => {
  const packs = [
    { id: 'behaviorPack', defaultPackPath: 'BP', icon: 'mdi-wrench', color: 'behaviorPack' }
  ]
  assert.deepEqual(generatePackTypes(packs), [
    {
      id: 'behaviorPack',
      defaultPackPath: 'BP',
      icon: 'mdi-wrench',
      color: 'behaviorPack',
      hex: '#ff5252'
    }
  ])
  assert.throws(
    () =>
      generatePackTypes([
        { id: 'unknownPack', defaultPackPath: 'UP', icon: 'mdi-help', color: 'unknown' }
      ]),
    /missing IDE accent hex/
  )
})

test('freshness check rejects stale projections and accepts the regenerated content', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-file-type-icons-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'packages/data/source')
  const generated = join(root, 'packages/ide-runtime/src/generated')
  for (const folder of ['bedrock', 'salp'])
    mkdirSync(join(data, folder, 'fileDefinition'), { recursive: true })
  mkdirSync(generated, { recursive: true })
  const definitions = [definition('example')]
  const packs = [
    { id: 'behaviorPack', defaultPackPath: 'BP', icon: 'mdi-wrench', color: 'behaviorPack' }
  ]
  writeFileSync(join(data, 'bedrock/fileDefinition/example.json'), JSON.stringify(definitions[0]))
  writeFileSync(join(data, 'bedrock/packDefinitions.json'), JSON.stringify(packs))
  writeFileSync(join(generated, 'fileTypeIcons.json'), '[]\n')
  writeFileSync(join(generated, 'packTypes.json'), '[]\n')
  assert.throws(
    () => checkFileTypeIcons(root),
    /is stale; run pnpm -C packages\/ide-runtime generate/
  )
  const icons = serializeCatalog(generateFileTypeIcons(definitions))
  const packTypes = serializeCatalog(generatePackTypes(packs))
  writeFileSync(join(generated, 'fileTypeIcons.json'), icons)
  writeFileSync(join(generated, 'packTypes.json'), packTypes)
  assert.deepEqual(checkFileTypeIcons(root), {
    icons: readFileSync(join(generated, 'fileTypeIcons.json'), 'utf8'),
    packTypes: readFileSync(join(generated, 'packTypes.json'), 'utf8')
  })
})
