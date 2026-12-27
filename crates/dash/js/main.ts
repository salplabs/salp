// Dash, bridge.'s compiler, reduced to one full build that returns its outputs.
// Ported from bridge-core/dash-compiler 0.13.0; see README.md.

import { Compiler } from './compiler'
import { CompiledFiles, ProjectFiles, type Pack } from './files'
import { hostJson, Log, type Host, type Request, type Result } from './host'
import { clone } from './json'
import { parseJson, useJsonNormalizer } from './json5'
import { join } from './path'
import type { PluginContext, PluginFactory } from './plugin'
import { customCommands } from './plugins/commands'
import { customComponents } from './plugins/components'
import { generatorScripts } from './plugins/generators'
import {
  entityIdentifierAlias,
  floatPropertyTruncationFix,
  formatVersionCorrection,
  jsonStringifyWithFloatFix
} from './plugins/json'
import { molang } from './plugins/molang'
import { typeScript } from './plugins/scripts'
import { FileType, PackType, ProjectConfig } from './project'
import { Runtime } from './runtime'
import { commandLocations, molangLocations, packTypes } from './tables'
import { Molang, expressions } from './vendor/molang'
import { installWebApis } from './web'

/** Extensions released before this had `load` instead of `read`. */
const READ_HOOK_RELEASED = 1637595273000

/** Salp's profiles decide where packs end up; production leaves out GameTests. */
const rewrite: PluginFactory = ({ options, projectConfig }) => {
  const tests = projectConfig.resolvePackPath('behaviorPack', 'scripts/gametests/')
  return {
    transformPath: path =>
      options.mode === 'production' && path.startsWith(tests) ? null : undefined
  }
}

function builtInPlugins(host: Host, log: Log): Record<string, PluginFactory> {
  const services = {
    log,
    sha1: (text: string) => host.call('sha1', text, ''),
    registered: new Map()
  }
  return {
    simpleRewrite: rewrite,
    rewriteForPackaging: rewrite,
    moLang: molang(log),
    molang: molang(log),
    entityIdentifierAlias,
    customEntityComponents: customComponents('entity', services),
    customItemComponents: customComponents('item', services),
    customBlockComponents: customComponents('block', services),
    customCommands: customCommands(log),
    typeScript: typeScript((path, source, mapped) => {
      try {
        return host.call(mapped ? 'transpile-mapped' : 'transpile', path, source)
      } catch (error) {
        log.fail(`cannot transpile ${path}: ${error}`)
        return ''
      }
    }),
    // Minecraft does not need contents.json, and Dash writes the list over other files.
    contentsFile: () => ({}),
    formatVersionCorrection,
    generatorScripts: generatorScripts(log),
    floatPropertyTruncationFix
  }
}

interface Extension {
  path: string
  legacy: boolean
}

/** The compiler plugins of the extensions in the project, by name. */
async function extensionPlugins(files: ProjectFiles): Promise<Map<string, Extension>> {
  const plugins = new Map<string, Extension>()
  for (const root of ['.bridge/extensions', 'extensions']) {
    const folders = await files.readdir(root).catch(() => [])
    const manifests = await Promise.all(
      folders
        .filter(({ kind }) => kind === 'directory')
        .map(async ({ name }) => {
          const folder = join(root, name)
          const entries = await files.readdir(folder)
          const manifest = entries.some(entry => entry.name === 'manifest.json')
            ? await files.readJson(`${folder}/manifest.json`)
            : undefined
          return { folder, manifest }
        })
    )
    for (const { folder, manifest } of manifests) {
      for (const [name, path] of Object.entries<string>(manifest?.compiler?.plugins ?? {})) {
        const legacy = manifest.releaseTimestamp < READ_HOOK_RELEASED
        plugins.set(name, { path: join(folder, path), legacy })
      }
    }
  }
  return plugins
}

export default async function run(input: string, host: Host): Promise<string> {
  const request: Request = JSON.parse(input)
  const log = new Log()
  installWebApis(host, log)
  const previousNormalizer = useJsonNormalizer(text => host.call('json', text, ''))
  try {
    return await runWithHost(request, host, log)
  } finally {
    useJsonNormalizer(previousNormalizer)
  }
}

async function runWithHost(request: Request, host: Host, log: Log): Promise<string> {
  const settings = parseJson(request.config)
  // Plugins expect the form bridge. writes.
  for (const id in settings.packs) settings.packs[id] = `./${join(settings.packs[id])}`
  const projectConfig = new ProjectConfig(settings)
  const used: [string, any][] = settings.compiler.plugins.map((plugin: any) =>
    Array.isArray(plugin) ? plugin : [plugin, {}]
  )
  const suffixes = used.find(([name]) => name === 'simpleRewrite')?.[1]?.packNameSuffix
  const packs = Object.entries(projectConfig.getAvailablePacks()).map(([id, path]): Pack => {
    const root = path.replace(/^\.?\/?$|\/$/, '')
    const suffix = packTypes.find(type => type.id === id)?.defaultPackPath
    return { id, root, suffixes: [suffix, suffixes?.[id]].filter(Boolean) }
  })

  const project = new ProjectFiles(host)
  const compiled = new CompiledFiles(project, packs, log)
  const compiler = new Compiler(request, project, compiled, log)
  const molangModule = { Molang, ...expressions }
  const jsRuntime = new Runtime(host, project, {
    '@molang/expressions': expressions,
    '@molang/core': { Molang },
    molang: molangModule,
    '@bridge/compiler': { mode: request.mode }
  })
  const context: Omit<PluginContext, 'options'> = {
    ...compiler.services(),
    jsRuntime,
    console: log,
    fileSystem: project,
    outputFileSystem: compiled,
    projectConfig,
    projectRoot: '.',
    packType: new PackType(projectConfig),
    fileType: new FileType(projectConfig),
    // A blank one chooses nothing.
    targetVersion: settings.targetVersion?.trim() || undefined,
    hasComMojangDirectory: true,
    jsonStringifyWithFloatFix: jsonStringifyWithFloatFix.bind(null, log),
    async requestJsonData(path: string) {
      if (path.endsWith('/validCommand.json')) return clone(commandLocations)
      if (path.endsWith('/validMolang.json')) return clone(molangLocations)
      throw new Error(`${path} is not available`)
    }
  }

  const builtIn = builtInPlugins(host, log)
  const extensions = await extensionPlugins(project)
  const plugins = new Runtime(host, project)
  for (const [name, options] of used) {
    const extension = extensions.get(name)
    try {
      let create = Object.hasOwn(builtIn, name) ? builtIn[name] : undefined
      if (extension) create = (await plugins.run(extension.path, { console: log })).__default__
      if (typeof create !== 'function') {
        throw new Error(
          extension
            ? `${extension.path} has no function as its default export`
            : 'no extension in this project provides it. Copy the extension from bridge. into .bridge/extensions, or remove the plugin from "compiler" in config.json'
        )
      }
      const plugin = await create({
        ...context,
        options: { mode: request.mode, buildType: 'fullBuild', ...options }
      })
      if (extension?.legacy && plugin.load && !plugin.read) {
        plugin.read = plugin.load
        delete plugin.load
      }
      compiler.use(name, plugin)
    } catch (error) {
      log.fail(`compiler plugin "${name}": ${(error as Error).message ?? error}`)
    }
  }
  if (log.failures.size === 0) await compiler.build()
  if (log.failures.size > 0) throw new Error([...log.failures].join('\n'))
  const result: Result = { outputs: compiled.finish(host), warnings: [...log.messages] }
  return hostJson(result)
}
