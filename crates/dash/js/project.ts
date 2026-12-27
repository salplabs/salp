// The project description plugins query: config.json, pack types and file types.

import { isMatch } from './glob'
import { fileTypes, packTypes, type FileDefinition, type PackDefinition } from './tables'
import { extname, isInside, join } from './path'

export class ProjectConfig {
  constructor(private data: any) {}

  get() {
    return this.data
  }
  getRelativePackRoot(id: string): string {
    const pack = packTypes.find(type => type.id === id)
    return this.data.packs?.[id] ?? (pack && `./${pack.defaultPackPath}`)
  }
  getAbsolutePackRoot(id: string) {
    return this.resolvePackPath(id)
  }
  resolvePackPath(id?: string, path?: string): string {
    return join(id ? this.getRelativePackRoot(id) : '.', path)
  }
  getAvailablePacks(): Record<string, string> {
    return Object.fromEntries(
      Object.keys(this.data.packs ?? {}).map(id => [id, this.resolvePackPath(id)])
    )
  }
  getAvailablePackPaths() {
    return Object.values(this.getAvailablePacks())
  }
}

export class PackType {
  readonly all: PackDefinition[] = packTypes
  /** Deepest first, so a pack inside another one keeps its files. */
  private roots: [string, string][]

  constructor(config: ProjectConfig) {
    this.roots = Object.entries(config.getAvailablePacks())
      .map(([id, root]): [string, string] => [id, root.replace(/^\.?\/?$|\/$/, '')])
      .sort(([, left], [, right]) => right.length - left.length)
  }

  getFromId(id: string) {
    return this.all.find(type => type.id === id)
  }
  get(path: string) {
    const pack = this.roots.find(([, root]) => isInside(path, root))
    return pack && this.getFromId(pack[0])
  }
  getId(path: string) {
    return this.get(path)?.id ?? 'unknown'
  }
}

interface Rule {
  type: FileDefinition
  matches(path: string): boolean
}

function list<T>(value: T | T[] | undefined): T[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value]
}

export class FileType {
  private added = new Set<FileDefinition>()
  private rules: Rule[] | undefined
  /** The rules a file with an extension can match, in order. */
  private byExtension = new Map<string, Rule[]>()
  private found = new Map<string, FileDefinition | undefined>()

  constructor(private config: ProjectConfig) {}

  get all(): FileDefinition[] {
    return [...fileTypes, ...this.added]
  }

  addPluginFileType(type: FileDefinition) {
    this.added.add(type)
    this.reset()
    return {
      dispose: () => {
        this.added.delete(type)
        this.reset()
      }
    }
  }

  private reset() {
    this.rules = undefined
    this.byExtension.clear()
    this.found.clear()
  }

  private rule(type: FileDefinition): Rule {
    const { packType, scope, matcher } = type.detect
    const packs = packType === undefined ? [undefined] : list(packType)
    const resolve = (patterns: string[]) =>
      packs.flatMap(pack => patterns.map(pattern => this.config.resolvePackPath(pack, pattern)))
    if (scope) {
      const scopes = resolve(list(scope))
      return { type, matches: path => scopes.some(scope => path.startsWith(scope)) }
    }
    const include = resolve(list(matcher).filter(pattern => !pattern.startsWith('!')))
    const exclude = resolve(
      list(matcher).flatMap(pattern => (pattern.startsWith('!') ? [pattern.slice(1)] : []))
    )
    return { type, matches: path => isMatch(path, include) && !isMatch(path, exclude) }
  }

  private allRules() {
    return (this.rules ??= this.all.map(type => this.rule(type)))
  }

  private rulesFor(extension: string) {
    let rules = this.byExtension.get(extension)
    if (!rules) {
      rules = this.allRules().filter(
        ({ type }) => type.detect.fileExtensions?.includes(extension) ?? true
      )
      this.byExtension.set(extension, rules)
    }
    return rules
  }

  /** The first type `path` belongs to, or the one with id `search`. */
  get(path?: string | null, search?: string, checkExtension = true): FileDefinition | undefined {
    const extension = path ? extname(path) : ''
    if (!path || !extension) return
    if (search !== undefined) {
      const named = this.all.find(type => type.id === search)
      if (named) return named
    }
    const key = checkExtension ? path : `${path}*`
    if (!this.found.has(key)) {
      const rules = checkExtension ? this.rulesFor(extension) : this.allRules()
      this.found.set(key, rules.find(rule => rule.matches(path))?.type)
    }
    return this.found.get(key)
  }
  getId(path?: string | null) {
    return this.get(path)?.id ?? 'unknown'
  }
  getIds() {
    return this.all.map(type => type.id)
  }
  isJsonFile(path: string) {
    const language = this.get(path)?.meta?.language
    return language ? language === 'json' : path.endsWith('.json')
  }
}
