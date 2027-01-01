#!/usr/bin/env node
/** Project file-definition icons and pack accents into the IDE runtime. */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

const DATA_PATH = 'packages/data/source'
const ICONS_OUTPUT = 'packages/ide-runtime/src/generated/fileTypeIcons.json'
const PACKS_OUTPUT = 'packages/ide-runtime/src/generated/packTypes.json'
/** IDE pack accent colors; keyed by pack id from packDefinitions.json. */
const PACK_HEX = {
  behaviorPack: '#ff5252',
  resourcePack: '#0073FF',
  skinPack: '#fb8c00',
  worldTemplate: '#4caf50'
}
const DEFAULT_ICON = 'mdi-file-outline'

function object(value, context) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${context}: expected an object`)
  return value
}

function text(value, context) {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value) {
    throw new Error(`${context}: expected a nonempty string without surrounding whitespace`)
  }
  return value
}

function strings(value, context) {
  if (value == null) return []
  const items = Array.isArray(value) ? value : [value]
  return items.map((item, index) => text(item, `${context}[${index}]`))
}

function packTypes(value, context) {
  if (value == null) return []
  return (Array.isArray(value) ? value : [value]).map((item, index) =>
    text(item, `${context}[${index}]`)
  )
}

function mergePackType(left, right) {
  const merged = [
    ...new Set([...packTypes(left, 'packType'), ...packTypes(right, 'packType')])
  ].sort()
  return merged.length === 0 ? null : merged.length === 1 ? merged[0] : merged
}

/** Normalize detect/icon fields into the runtime icon catalog entry. */
export function projectFileTypeIcon(definition) {
  object(definition, 'file definition')
  const id = text(definition.id, 'file definition id')
  const detect = object(definition.detect ?? {}, `${id}.detect`)
  const icon =
    definition.icon == null || definition.icon === ''
      ? DEFAULT_ICON
      : text(definition.icon, `${id}.icon`)
  const packs = [...new Set(packTypes(detect.packType, `${id}.detect.packType`))].sort()
  return {
    id,
    icon,
    packType: packs.length === 0 ? null : packs.length === 1 ? packs[0] : packs,
    matchers: strings(detect.matcher, `${id}.detect.matcher`),
    scopes: strings(detect.scope, `${id}.detect.scope`),
    extensions: strings(detect.fileExtensions, `${id}.detect.fileExtensions`),
    // Features rooted at this type can be duplicated; the Explorer names the action with it.
    ...(definition.duplicate == null
      ? {}
      : {
          duplicate: text(
            object(definition.duplicate, `${id}.duplicate`).label,
            `${id}.duplicate.label`
          )
        })
  }
}

/** Build a deterministic icon catalog from authored file definitions. */
export function generateFileTypeIcons(definitions) {
  if (!Array.isArray(definitions)) throw new Error('file definitions: expected an array')
  const entries = new Map()
  for (const definition of definitions) {
    const entry = projectFileTypeIcon(definition)
    const previous = entries.get(entry.id)
    if (previous) {
      const withoutPack = ({ packType: _packType, ...rest }) => rest
      if (JSON.stringify(withoutPack(previous)) !== JSON.stringify(withoutPack(entry))) {
        throw new Error(
          `${entry.id}: duplicate classifier aliases declare conflicting icon metadata`
        )
      }
      entries.set(entry.id, {
        ...previous,
        packType: mergePackType(previous.packType, entry.packType)
      })
    } else {
      entries.set(entry.id, entry)
    }
  }
  return [...entries.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** Project packDefinitions plus IDE accent hex into the runtime pack catalog. */
export function generatePackTypes(definitions) {
  if (!Array.isArray(definitions)) throw new Error('pack definitions: expected an array')
  return definitions.map((definition, index) => {
    object(definition, `pack definitions[${index}]`)
    const id = text(definition.id, `pack definitions[${index}].id`)
    const hex = PACK_HEX[id]
    if (!hex) throw new Error(`pack definitions[${index}].id: missing IDE accent hex for ${id}`)
    return {
      id,
      defaultPackPath: text(definition.defaultPackPath, `${id}.defaultPackPath`),
      icon: text(definition.icon, `${id}.icon`),
      color: text(definition.color, `${id}.color`),
      hex
    }
  })
}

export function readFileTypeIconSources(root = ROOT) {
  const data = join(root, DATA_PATH)
  const definitions = ['bedrock/fileDefinition', 'salp/fileDefinition'].flatMap(folder =>
    readdirSync(join(data, folder))
      .filter(name => name.endsWith('.json'))
      .sort()
      .map(name => JSON.parse(readFileSync(join(data, folder, name), 'utf8')))
  )
  const packs = JSON.parse(readFileSync(join(data, 'bedrock/packDefinitions.json'), 'utf8'))
  return { definitions, packs }
}

export function serializeCatalog(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function checkOutput(root, path, expected) {
  if (readFileSync(join(root, path), 'utf8') !== expected) {
    throw new Error(`${path} is stale; run pnpm -C packages/ide-runtime generate`)
  }
}

export function checkFileTypeIcons(root = ROOT) {
  const { definitions, packs } = readFileTypeIconSources(root)
  const icons = serializeCatalog(generateFileTypeIcons(definitions))
  const packTypes = serializeCatalog(generatePackTypes(packs))
  checkOutput(root, ICONS_OUTPUT, icons)
  checkOutput(root, PACKS_OUTPUT, packTypes)
  return { icons, packTypes }
}

function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({
    args,
    options: { check: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
  })
  if (values.help) return console.log('Usage: pnpm -C packages/ide-runtime generate [--check]')
  if (values.check) checkFileTypeIcons()
  else {
    const { definitions, packs } = readFileTypeIconSources()
    writeFileSync(join(ROOT, ICONS_OUTPUT), serializeCatalog(generateFileTypeIcons(definitions)))
    writeFileSync(join(ROOT, PACKS_OUTPUT), serializeCatalog(generatePackTypes(packs)))
  }
  console.log(`File type icon catalogs ${values.check ? 'are current' : 'generated'}.`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
