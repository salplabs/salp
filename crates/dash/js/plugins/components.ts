import { clone, deepMerge } from '../json'
import { parseJson } from '../json5'
import type { Log } from '../host'
import { join } from '../path'
import type { PluginFactory } from '../plugin'
import type { ProjectConfig } from '../project'
import type { Runtime } from '../runtime'
import { readJson } from './json'
import { v1Component } from './v1'

type Kind = 'entity' | 'item' | 'block'
type Condition = string | false | undefined
type Merge = (merge: typeof deepMerge, base: any, next: any) => any

interface Services {
  log: Log
  sha1(text: string): string
  /** The bridge. v1 components scripts registered, by path. */
  registered: Map<string, any>
}

interface Settings extends Services {
  kind: Kind
  console: unknown
  mode: string
  v1: boolean
  config: ProjectConfig
  targetVersion?: string
}

/** A file a component adds to a pack. */
type Added = Map<string, string | undefined>

/**
 * The first version with dialogue files. Every later one reads this format,
 * so a project without a `targetVersion` gets it instead of the latest stable.
 */
const DIALOGUE_FORMAT = '1.17.10'

function atLeast(version: string, minimum: number[]) {
  const parts = version.split('.').map(Number)
  const at = minimum.findIndex((part, index) => (parts[index] || 0) !== part)
  return at === -1 || (parts[at] || 0) > minimum[at]!
}

/** The object at `keys`, creating what is missing on the way. */
function objectAt(root: any, keys: string[]): any {
  let current = root
  for (const key of keys) {
    current[key] ??= {}
    current = current[key]
  }
  return current
}

function create(content: any, template: any, location: string, operation?: Merge) {
  const keys = location.split('/')
  const last = keys.pop()!
  const parent = objectAt(content, keys)
  const base = parent[last] ?? {}
  parent[last] = operation
    ? operation(deepMerge, base, template ?? {})
    : deepMerge(base, template ?? {})
}

/** One script in `components/`, and what its uses have added so far. */
export class Component {
  name?: string
  private template?: (args: any, helpers: any) => void
  private animations: [any, Condition][] = []
  private controllers: [any, Condition][] = []
  private playerCompiled = false
  private playerChanges: [string, any, Merge | undefined][] = []
  private scenes = new Map<string, any[]>()
  private serverFiles: [string, any][] = []
  private clientFiles = new Map<string, any>()
  private lifecycleEvents = { activated: 0, deactivated: 0 }

  constructor(
    private source: string,
    private path: string,
    private settings: Settings
  ) {}

  toString() {
    return this.source
  }

  async load(runtime: Runtime) {
    const { kind, console, v1, log, registered } = this.settings
    try {
      const module = await runtime.run(this.path, {
        console,
        defineComponent: (component: unknown) => component,
        Bridge: v1
          ? { register: (definition: any) => registered.set(this.path, definition) }
          : undefined
      })
      const definition = registered.get(this.path)
      if (definition && (definition.type ?? 'entity') !== kind) return false
      const define = definition ? v1Component(definition, kind) : module.__default__
      if (typeof define !== 'function') throw new Error('its default export is not a function')
      await define({
        name: (name: string) => (this.name = name),
        schema: () => {},
        template: (template: (args: any, helpers: any) => void) => (this.template = template)
      })
      return true
    } catch (error) {
      log.fail(`cannot run component ${this.path}: ${error}`)
      return false
    }
  }

  reset() {
    // What items add to the player is collected until the player is compiled.
    if (this.settings.kind !== 'item') {
      this.animations = []
      this.controllers = []
    }
    this.clientFiles.clear()
    this.serverFiles = []
  }

  private get namespace(): string {
    return this.settings.config.get().namespace ?? 'bridge'
  }
  /** `studio_pack` namespaces get the folders the marketplace asks for. */
  private get folder(): string {
    const [studio, ...pack] = this.namespace.split('_')
    return pack.length > 0 ? `${studio}/${pack.join('_')}` : 'bridge'
  }
  private identifier(content: any): string {
    const { kind } = this.settings
    return content[`minecraft:${kind}`]?.description?.identifier ?? 'bridge:no_identifier'
  }
  private shortName(file: string, category: string, id: number) {
    return `${file.slice(0, 16)}_${category}_${id}`
  }

  /** Run the template for one use of the component, at `location` in `content`. */
  apply(content: any, args: any, location: string) {
    if (!this.template) return
    const { kind, mode, targetVersion, sha1, log } = this.settings
    const identifier = this.identifier(content)
    const file = sha1(`${this.name}/${identifier}`)
    const eventName = sha1(`${this.name}/${location}`).slice(0, 16)

    const animation = (animation: any, condition?: Condition) => {
      this.animations.push([animation, condition])
      return this.shortName(file, 'a', this.animations.length - 1)
    }
    const animationController = (controller: any, condition?: Condition) => {
      this.controllers.push([controller, condition])
      return this.shortName(file, 'ac', this.controllers.length - 1)
    }
    const serverFile = (folder: string, category: string) => (definition: any) => {
      const name = this.shortName(file, category, this.serverFiles.length)
      const path = `${folder}/${this.folder}/${name}.json`
      this.serverFiles.push([path, definition])
      return path
    }
    const recipes = serverFile('recipes', 'recipe')
    const spawnRules = serverFile('spawn_rules', 'sr')
    const on = (type: 'activated' | 'deactivated') => (response: any) =>
      this.addLifecycleEvent(content, location, response, eventName, type)
    const onActivated = on('activated')

    const shared = {
      mode,
      compilerMode: mode,
      create: (template: any, at = `minecraft:${kind}`, operation?: Merge) =>
        create(content, template, at, operation),
      location,
      identifier,
      projectNamespace: this.namespace,
      lootTable: serverFile('loot_tables', 'lt')
    }
    const source = () => clone(content)
    const recipe = (definition: any) => void recipes(definition)
    const helpers = {
      entity: () => ({
        ...shared,
        sourceEntity: source,
        animationController,
        animation,
        tradeTable: serverFile('trading', 'tt'),
        spawnRule: (definition: any) => void spawnRules(definition),
        dialogueScene:
          !targetVersion || atLeast(targetVersion, [1, 17, 10])
            ? (scene: any, open = true) => {
                this.scenes.set(file, [...(this.scenes.get(file) ?? []), scene])
                if (!scene.scene_tag || !open) return
                const command = [`/dialogue open @s @p ${scene.scene_tag}`]
                onActivated({ run_command: { command } })
              }
            : undefined,
        onActivated,
        onDeactivated: on('deactivated'),
        client: {
          create: (entity: any, formatVersion = '1.10.0') =>
            void this.clientFiles.set(`entity/${this.folder}/${file}.json`, {
              format_version: formatVersion,
              'minecraft:client_entity': { description: { identifier }, ...entity }
            })
        }
      }),
      item: () => ({
        ...shared,
        sourceItem: source,
        recipe,
        player: {
          animationController,
          animation,
          create: (template: any, at = 'minecraft:entity', operation?: Merge) => {
            if (this.playerCompiled)
              log.warn(`${identifier}: the player was already compiled. Changes from ${this.name} may be missing.`)
            this.playerChanges.push([at, template, operation])
          }
        }
      }),
      block: () => ({ ...shared, sourceBlock: source, recipe })
    }
    try {
      this.template(args ?? {}, helpers[kind]())
    } catch (error) {
      log.error(`component ${this.path} failed for ${identifier}: ${error}`)
    }
  }

  /** Add what the uses in `content` need, both to it and as files of their own. */
  addFiles(added: Added, content: any, isPlayer = false) {
    const { kind, config, targetVersion, sha1 } = this.settings
    const identifier = isPlayer ? 'minecraft:player' : this.identifier(content)
    const hash = sha1(`${this.name}/${identifier}`)
    const file = hash.slice(0, 25)
    const inPack = (pack: string, path: string) => config.resolvePackPath(pack, path)
    const write = (value: unknown) => JSON.stringify(value, null, '\t')
    // Several uses can share a path; one without content keeps the other's.
    const add = (path: string, text: string | undefined) => added.set(path, text ?? added.get(path))

    if (identifier === 'minecraft:player') {
      if (isPlayer) this.playerCompiled = true
      for (const change of this.playerChanges) create(content, change[1], change[0], change[2])
    }
    if (kind !== 'item' || identifier === 'minecraft:player') {
      const animations = this.register(content, file, this.animations, 'a', 'animation')
      const controllers = this.register(content, file, this.controllers, 'ac', 'controller.animation')
      const name = `${this.folder}/${file}.json`
      add(
        inPack('behaviorPack', `animations/${name}`),
        animations && write({ format_version: '1.10.0', animations })
      )
      add(
        inPack('behaviorPack', `animation_controllers/${name}`),
        controllers && write({ format_version: '1.10.0', animation_controllers: controllers })
      )
    }
    // Dash looks these up by the shortened hash and never finds them.
    const scenes = this.scenes.get(hash)
    if (scenes) {
      add(
        inPack('behaviorPack', `dialogue/${this.folder}/${file}.json`),
        write({ format_version: targetVersion ?? DIALOGUE_FORMAT, 'minecraft:npc_dialogue': { scenes } })
      )
    }
    for (const [path, definition] of this.serverFiles) {
      add(inPack('behaviorPack', path), write(definition))
    }
    for (const [path, definition] of this.clientFiles) {
      add(inPack('resourcePack', path), write(definition))
    }
  }

  /** Give the entity its animations, and return them by their full names. */
  private register(
    content: any,
    file: string,
    entries: [any, Condition][],
    category: string,
    prefix: string
  ) {
    if (entries.length === 0) return
    const named: Record<string, any> = {}
    entries.forEach(([animation, condition], id) => {
      if (!animation) return
      const name = `${prefix}.${this.namespace}.${file}_${id}`
      const short = this.shortName(file, category, id)
      named[name] = animation
      create(content, { animations: { [short]: name } }, 'minecraft:entity/description')
      if (condition === false) return
      const animate = [condition ? { [short]: condition } : short]
      create(content, { scripts: { animate } }, 'minecraft:entity/description')
    })
    return named
  }

  private addLifecycleEvent(
    content: any,
    location: string,
    response: any,
    name: string,
    type: 'activated' | 'deactivated'
  ) {
    const root = `minecraft:${this.settings.kind}`
    const events = (content[root].events ??= {})
    if (type === 'activated' && location === `${root}/components`) {
      respond((events['minecraft:entity_spawned'] ??= {}), response)
    } else if (this.settings.kind === 'entity' && location.startsWith(`${root}/component_groups/`)) {
      const group = location.slice(location.lastIndexOf('/') + 1)
      const change = type === 'activated' ? 'add' : 'remove'
      for (const event of changing(events, change, group)) respond(event, response)
    } else if (location.startsWith(`${root}/permutations/`)) {
      const keys = location.split('/').slice(0, -1)
      const { condition } = objectAt(content, keys)
      const event = `bridge:${name}_${type}_${this.lifecycleEvents[type]++}`
      if (condition) {
        const states = { default: { on_entry: [`@s ${event}`] } }
        this.controllers.push([{ states }, type === 'activated' ? condition : `!(${condition})`])
      }
      events[event] = response
    }
  }
}

/** Make `event` also do what `response` does. */
function respond(event: any, response: any) {
  if (Array.isArray(event.sequence)) {
    event.sequence.push(response)
  } else if (Object.keys(event).length === 0) {
    Object.assign(event, response)
  } else {
    const previous = { ...event, filters: undefined }
    for (const key in event) if (key !== 'filters') event[key] = undefined
    event.sequence = [previous, response]
  }
}

/** The events that add or remove a component group. */
function changing(events: any, change: 'add' | 'remove', group: string): any[] {
  return Object.values<any>(events).flatMap(event => {
    if (Array.isArray(event.sequence)) return changing(event.sequence, change, group)
    if (Array.isArray(event.randomize)) return changing(event.randomize, change, group)
    return (event[change]?.component_groups ?? []).includes(group) ? [event] : []
  })
}

/** Where a file of this kind can use components. */
function componentLocations(kind: Kind, content: any): [string, any][] {
  const root = `minecraft:${kind}`
  const definition = content?.[root]
  const locations: [string, any][] = [[`${root}/components`, definition?.components]]
  if (kind === 'entity') {
    for (const [name, group] of Object.entries(definition?.component_groups ?? {})) {
      locations.push([`${root}/component_groups/${name}`, group])
    }
  }
  if (kind !== 'item') {
    ;(definition?.permutations ?? []).forEach((permutation: any, index: number) => {
      locations.push([`${root}/permutations/${index}/components`, permutation?.components])
    })
  }
  return locations
}

/** Custom components: scripts in `components/` that expand into vanilla ones. */
export const customComponents =
  (kind: Kind, services: Services): PluginFactory =>
  ({
    console,
    projectConfig,
    options,
    jsRuntime,
    targetVersion,
    fileType,
    fileSystem,
    compileFiles,
    getAliases,
    getAliasesWhere,
    addFileDependencies
  }) => {
    const settings: Settings = {
      ...services,
      kind,
      console,
      mode: options.mode,
      v1: !!options.v1CompatMode,
      config: projectConfig,
      targetVersion
    }
    const added: Added = new Map()
    const used = new Map<string, [string, any][]>()
    let hasComponents = false
    let playerPath: string | undefined

    const isComponent = (path: string) =>
      settings.v1
        ? path.includes('/components/')
        : path.includes(`/${kind}/`) && fileType.getId(path) === 'customComponent'
    const usesComponents = (path: string) => fileType.getId(path) === kind
    /** Items can change the player, whose identifier is only known once loaded. */
    const isPlayer = (path: string) =>
      kind === 'item' &&
      fileType.getId(path) === 'entity' &&
      getAliases(path).includes('minecraft:player')

    return {
      async buildStart() {
        const folder = projectConfig.resolvePackPath('behaviorPack', 'components')
        hasComponents = await fileSystem.directoryHasAnyFile(folder)
      },
      ignore: path =>
        !added.has(path) &&
        !isComponent(path) &&
        !usesComponents(path) &&
        !(kind === 'item' && fileType.getId(path) === 'entity'),
      transformPath: path => (isComponent(path) ? null : undefined),
      async read(path, file) {
        if (!file) {
          const text = added.get(path)
          return text === undefined ? undefined : parseJson(text)
        }
        if (isComponent(path)) return (await file.getFile())?.text()
        if (usesComponents(path)) return readJson(path, file, console)
      },
      async load(path, content) {
        if (!isComponent(path) || typeof content !== 'string') return
        const component = new Component(content, path, settings)
        if (await component.load(jsRuntime)) return component
      },
      registerAliases(path, content) {
        if (content instanceof Component && isComponent(path)) {
          return `${kind}Component#${content.name}`
        }
      },
      require(path, content) {
        if (!hasComponents) return
        // The player consumes the changes that item templates produce. The
        // compiler collects all requirements before sorting either file.
        if (isPlayer(path)) {
          playerPath = path
          const definitions = getAliasesWhere(alias => alias.startsWith('itemComponent#'))
          return [...definitions, ...used.keys()]
        }
        if (!usesComponents(path)) return
        const components = componentLocations(kind, content).flatMap(([location, components]) =>
          Object.keys(components ?? {})
            .filter(name => !name.startsWith('minecraft:') && !name.startsWith('tag:'))
            .map((name): [string, any] => [name, location])
        )
        if (components.length === 0) {
          used.delete(path)
          return
        }
        if (playerPath) addFileDependencies(playerPath, [path])
        used.set(path, components)
        return components.map(([name]) => `${kind}Component#${name}`)
      },
      transform(path, content, dependencies) {
        if (!hasComponents) return
        const component = (name: string) => {
          const component = dependencies[`${kind}Component#${name}`]
          return component instanceof Component ? component : undefined
        }
        if (isPlayer(path)) {
          for (const id in dependencies) {
            if (!id.startsWith('itemComponent#')) continue
            component(id.slice('itemComponent#'.length))?.addFiles(added, content, true)
          }
        } else if (usesComponents(path)) {
          const applied = new Set<Component>()
          for (const [name, location] of used.get(path) ?? []) {
            const definition = component(name)
            if (!definition) continue
            // Looked up anew: earlier components replace the objects they add to.
            const locations = new Map(componentLocations(kind, content))
            const parent = locations.get(location)
            const args = parent[name]
            delete parent[name]
            definition.apply(content, args, location)
            applied.add(definition)
          }
          for (const component of applied) component.addFiles(added, content)
          for (const component of applied) component.reset()
        }
      },
      finalizeBuild(path, content) {
        if (!hasComponents || isComponent(path)) return
        if (usesComponents(path) || added.has(path)) return JSON.stringify(content, null, '\t')
      },
      async buildEnd() {
        for (const [path, text] of added) if (text === undefined) added.delete(path)
        if (added.size > 0) await compileFiles([...added.keys()].map(path => join(path)))
      }
    }
  }
