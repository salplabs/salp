import type { Log } from '../host'
import { setObjectAt } from '../json'
import type { PluginFactory } from '../plugin'
import type { Runtime } from '../runtime'
import { commandLocations } from '../tables'
import { readJson } from './json'
import { v1Command } from './v1'

/** Split a command at spaces outside quotes, `{}` and `[]`. */
export function tokenizeCommand(command: string): string[] {
  const words: string[] = []
  let word = ''
  const depth = { curly: 0, square: 0 }
  let quoted = false
  let escaped = false
  for (const char of command) {
    if (quoted) {
      word += char
      if (!escaped && char === '"') quoted = false
      escaped = !escaped && char === '\\'
    } else if (char === '"') {
      quoted = true
      word += char
    } else if ((char === '^' || char === '~') && word[0] === char) {
      words.push(word)
      word = char
    } else if (char === ' ' || char === '\t') {
      if (depth.curly === 0 && depth.square === 0 && word !== '') {
        words.push(word)
        word = ''
      }
    } else {
      if (char === '{') depth.curly++
      else if (char === '}') depth.curly--
      else if (char === '[') depth.square++
      else if (char === ']') depth.square--
      if (char.trim() !== '') word += char
    }
  }
  if (word) words.push(word)
  return words
}

/** The value an argument stands for: a boolean, a number or text. */
export function castType(value: string): unknown {
  if (value === 'true') return true
  if (value === 'false') return false
  if (value === 'null') return null
  if (value === 'undefined') return undefined
  if (!Number.isNaN(Number(value))) return Number(value)
  return value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value
}

const withSlash = (command: string) => (command.startsWith('/') ? command : `/${command}`)
const withoutSlash = (command: string) => (command.startsWith('/') ? command.slice(1) : command)

type Commands = Record<string, unknown>

/** One script in `commands/`. */
class Command {
  name = 'unknown'
  private template?: (args: unknown[], helpers: any) => unknown

  constructor(
    private path: string,
    private mode: string,
    private v1: boolean,
    private log: Log
  ) {}

  async load(runtime: Runtime, console: unknown) {
    let registered: any
    try {
      const module = await runtime.run(this.path, {
        console,
        defineCommand: (command: unknown) => command,
        Bridge: this.v1
          ? { register: (definition: any) => void (registered = definition) }
          : undefined
      })
      const define = registered ? v1Command(registered) : module.__default__
      if (typeof define !== 'function') throw new Error('its default export is not a function')
      await define({
        name: (name: string) => (this.name = name),
        schema: () => {},
        template: (template: (args: unknown[], helpers: any) => unknown) =>
          (this.template = template)
      })
    } catch (error) {
      this.log.fail(`cannot run command ${this.path}: ${error}`)
    }
  }

  expand([, ...args]: string[], commands: Commands, depth: number): string[] {
    let result: unknown
    try {
      result = this.template?.(args.map(castType), {
        compilerMode: this.mode,
        commandNestingDepth: depth,
        compileCommands: (nested: string[]) =>
          expandCommands(nested.map(withSlash), commands, false, depth + 1).map(withoutSlash)
      })
    } catch (error) {
      this.log.error(`command ${this.path} failed: ${error}`)
      result = []
    }
    if (typeof result === 'string') result = result.split('\n')
    if (!Array.isArray(result)) {
      this.log.error(`command ${this.path} returned ${typeof result} instead of commands`)
      return []
    }
    return result
      .filter(command => typeof command === 'string')
      .map(command => (command.startsWith('#') ? command : withSlash(command)))
  }
}

/** Replace the custom commands in `written`. Commands start with a slash. */
function expandCommands(written: string[], commands: Commands, comments: boolean, depth = 0) {
  const expanded: string[] = []
  for (const command of written) {
    const words = command.startsWith('/') ? tokenizeCommand(command.slice(1)) : []
    let nested = 0
    // `execute <target> <x y z> [detect <x y z> <block> <data>] <command>`
    if (words[0] === 'execute') nested = words[5] === 'detect' ? 11 : 5
    const definition = commands[`command#${words[nested]}`]
    if (!(definition instanceof Command)) {
      expanded.push(command)
    } else if (nested === 0) {
      expanded.push(...definition.expand(words, commands, depth))
    } else {
      const prefix = `/${words.slice(0, nested).join(' ')} `
      for (const inner of definition.expand(words.slice(nested), commands, depth + 1)) {
        expanded.push(inner.startsWith('/') ? prefix + inner.slice(1) : inner)
      }
    }
  }
  return expanded
    .filter(command => comments || !command.startsWith('#'))
    .map(command => command.trim())
}

/** Custom commands: scripts in `commands/` that expand into vanilla ones. */
export const customCommands =
  (log: Log): PluginFactory =>
  ({ projectConfig, jsRuntime, console, fileType, options }) => {
    const include: Record<string, string[]> = { ...commandLocations, ...options.include }
    const isCommand = (path: string) => fileType.getId(path) === 'customCommand'
    const isFunction = (path: string) => fileType.getId(path) === 'function'
    const locations = (path: string) => include[fileType.getId(path)]

    return {
      ignore: path => !isCommand(path) && !isFunction(path) && !locations(path),
      transformPath: path => (isCommand(path) ? null : undefined),
      async read(path, file) {
        if (isCommand(path) ? path.endsWith('.js') : isFunction(path)) {
          return (await file?.getFile())?.text()
        }
        if (locations(path)) return readJson(path, file, console)
      },
      async load(path) {
        if (!isCommand(path)) return
        const command = new Command(path, options.mode, !!options.v1CompatMode, log)
        await command.load(jsRuntime, console)
        return command
      },
      registerAliases: (path, content) => (isCommand(path) ? `command#${content.name}` : undefined),
      require(path) {
        if (!locations(path) && !isFunction(path)) return
        return projectConfig.resolvePackPath('behaviorPack', 'commands/**/*.[jt]s')
      },
      transform(path, content, dependencies) {
        const places = locations(path)
        if (places && places.length > 0) {
          const slashes = fileType.get(path)?.meta?.commandsUseSlash ?? false
          for (const place of places) {
            setObjectAt(place, content, value => {
              if (!value) return value
              const commands = (Array.isArray(value) ? value : [value]).filter(command => {
                if (typeof command === 'string') return true
                console.error(`${path} contains a command that is not text; it was removed`)
                return false
              })
              const written = slashes ? commands : commands.map(withSlash)
              const expanded = expandCommands(written, dependencies, false)
              return slashes ? expanded : expanded.map(command => command.slice(1))
            })
          }
        } else if (isFunction(path) && typeof content === 'string') {
          const commands = content
            .split('\n')
            .map(command => command.trim())
            .filter(command => command !== '' && !command.startsWith('#'))
          return expandCommands(
            commands.map(command => `/${command}`),
            dependencies,
            true
          )
            .map(withoutSlash)
            .join('\n')
        }
      },
      // Only other files use a command.
      finalizeBuild: path => (isCommand(path) ? null : undefined)
    }
  }
