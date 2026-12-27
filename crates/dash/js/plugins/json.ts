// The built-in plugins that adjust JSON files, one small fix each.

import type { Log } from '../host'
import { isMatch } from '../glob'
import { parseJson } from '../json5'
import type { FileHandle, FloatRule, PluginContext, PluginFactory } from '../plugin'

/** The parsed file, or nothing, which leaves an unreadable file as it is. */
export async function readJson(
  path: string,
  file: FileHandle | undefined,
  console: PluginContext['console']
) {
  const content = await file?.getFile()
  if (!content) return
  try {
    return parseJson(await content.text())
  } catch (error) {
    console.error(`${path} is not valid JSON and was copied: ${(error as Error).message}`)
  }
}

/** Lets files require an entity by its identifier. */
export const entityIdentifierAlias: PluginFactory = ({ fileType }) => ({
  ignore: path => fileType.getId(path) !== 'entity',
  registerAliases: (_path, content) => content?.['minecraft:entity']?.description?.identifier
})

/** Replaces format versions Minecraft does not know. */
export const formatVersionCorrection: PluginFactory = ({ fileType, console }) => {
  const versions = (path: string) => fileType.get(path)?.formatVersionMap
  return {
    ignore: path => !versions(path),
    read: (path, file) => readJson(path, file, console),
    transform(path, content) {
      const version = versions(path)?.[content?.format_version]
      if (version) content.format_version = version
    },
    finalizeBuild: (_path, content) => JSON.stringify(content)
  }
}

/** `JSON.stringify`, with a decimal point in the numbers the rules apply to. */
export function jsonStringifyWithFloatFix(
  log: Log,
  json: unknown,
  rules: FloatRule[],
  spacing: string | number = '\t'
) {
  /** The objects around the current value and their keys, outermost first. */
  const holders: any[] = []
  const keys: string[] = []
  return JSON.stringify(
    json,
    function (this: any, key, value) {
      while (holders.length > 0 && holders[holders.length - 1] !== this) {
        holders.pop()
        keys.pop()
      }
      if (typeof value === 'object' && value !== null) {
        holders.push(value)
        keys.push(key)
      } else if (Number.isInteger(value)) {
        // The root's own key is empty.
        const path = [...keys.slice(1), key].join('/')
        const applies = (rule: FloatRule) =>
          isMatch(path, rule.pathGlob) && (rule.apply?.(path, holders) ?? true)
        if (!rules.some(applies)) return value
        const spelling = String(value)
        if (spelling.includes('.')) return value
        const { rawJSON } = JSON as JSON & { rawJSON?(text: string): unknown }
        if (!rawJSON) {
          const message = 'Dash float formatting needs Chrome or Edge 114, Firefox 135, Safari 18.4 or newer.'
          log.fail(message)
          throw new Error(message)
        }
        return rawJSON(spelling.replace(/e|$/, '.0$&'))
      }
      return value
    },
    spacing
  )
}

/** Keeps the decimal point of the player's float properties, which Minecraft needs. */
export const floatPropertyTruncationFix: PluginFactory = ({ fileType, jsonStringifyWithFloatFix }) => ({
  finalizeBuild(path, content) {
    if (fileType.getId(path) !== 'entity') return
    if (!path.endsWith('player.json') || typeof content === 'string') return content
    const properties = 'minecraft:entity/description/properties/*'
    return jsonStringifyWithFloatFix(content, [
      {
        pathGlob: `${properties}/value`,
        apply: (_path, holders) => holders[holders.length - 1]?.type === 'float'
      },
      {
        pathGlob: `${properties}/range/*`,
        apply: (_path, holders) => holders[holders.length - 2]?.type === 'float'
      }
    ])
  }
})
