// The two file systems plugins see: the authored project, and the packs
// being compiled. Outputs keep their path in the pack; Salp's profiles decide
// where packs end up.

import { hostJson, type Host, type Log, type Output, type Value } from './host'
import { parseJson } from './json5'
import { basename, below, isInside, join, normalize } from './path'

interface Entry {
  name: string
  kind: 'file' | 'directory'
}

function inProject(raw: string): string {
  const path = normalize(raw).replace(/\/$/, '')
  if (path.startsWith('/') || path === '..' || path.startsWith('../')) {
    throw new Error(`${raw} is outside the project`)
  }
  return path === '.' ? '' : path
}

abstract class FileSystem {
  abstract readFile(path: string): Promise<File>
  abstract writeFile(path: string, content: unknown): Promise<void>
  abstract unlink(path: string): Promise<void>
  abstract readdir(path: string): Promise<Entry[]>

  async mkdir(_path: string) {}
  async lastModified(_path: string) {
    return 0
  }
  watchDirectory() {}

  async allFiles(path: string): Promise<string[]> {
    const files: string[] = []
    for (const { name, kind } of await this.readdir(path)) {
      if (kind === 'file') files.push(join(path, name))
      else files.push(...(await this.allFiles(join(path, name))))
    }
    return files
  }
  async directoryHasAnyFile(path: string) {
    return (await this.readdir(path).catch(() => [])).length > 0
  }
  async copyFile(from: string, to: string, output: FileSystem = this) {
    await output.writeFile(to, await this.readFile(from))
  }
  async writeJson(path: string, content: unknown, beautify = true) {
    await this.writeFile(path, JSON.stringify(content, null, beautify ? '\t' : 0))
  }
  async readJson(path: string): Promise<any> {
    const text = await (await this.readFile(path)).text()
    try {
      return parseJson(text)
    } catch (error) {
      throw new Error(`${path} is not valid JSON: ${(error as Error).message}`)
    }
  }
}

/** The authored project. Builds never change it. */
export class ProjectFiles extends FileSystem {
  private waiting: { path: string; resolve(value?: Value): void; reject(error: unknown): void }[] =
    []

  constructor(private host: Host) {
    super()
  }

  /** Reads requested together are answered by one request to the host. */
  private read(path: string): Promise<Value | undefined> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ path, resolve, reject })
      if (this.waiting.length === 1) void Promise.resolve().then(() => this.flush())
    })
  }

  private async flush() {
    const batch = this.waiting
    this.waiting = []
    try {
      const values = await this.host.load('read', hostJson(batch.map(({ path }) => path)))
      batch.forEach(({ resolve }, index) => resolve(values[index]))
    } catch (error) {
      for (const { reject } of batch) reject(error)
    }
  }

  async readFile(raw: string): Promise<File> {
    const path = inProject(raw)
    const value = await this.read(path)
    if (value === undefined) throw new Error(`${path} does not exist`)
    return new File([value as BlobPart], basename(path))
  }
  async readdir(raw: string): Promise<Entry[]> {
    const path = inProject(raw)
    const [entries] = await this.host.load('list', path)
    if (entries === undefined) throw new Error(`${path} is not a folder`)
    return JSON.parse(entries as string)
  }
  async copyFile(from: string, to: string, output: FileSystem = this) {
    if (output instanceof CompiledFiles) output.copy(inProject(from), to, true)
    else await super.copyFile(from, to, output)
  }
  async writeFile(path: string): Promise<void> {
    throw new Error(`a build cannot change ${path}; write to outputFileSystem`)
  }
  async unlink(path: string): Promise<void> {
    return this.writeFile(path)
  }
}

export interface Pack {
  id: string
  root: string
  /** The folder names Dash's own layouts give the compiled pack. */
  suffixes: string[]
}

/** Folders of com.mojang that Dash compiles packs into. */
const GAME_FOLDERS: Record<string, string> = {
  behaviorPack: 'development_behavior_packs',
  resourcePack: 'development_resource_packs',
  skinPack: 'skin_packs',
  worldTemplate: 'minecraftWorlds'
}

export async function contentOf(value: unknown): Promise<Value> {
  if (typeof value === 'string') return value
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer())
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  return new Uint8Array(value as ArrayBuffer)
}

interface CompiledOutput {
  source?: string
  value?: Value
  explicitCopy?: boolean
}

/** The compiled packs. */
export class CompiledFiles extends FileSystem {
  private files = new Map<string, CompiledOutput>()

  constructor(
    private project: ProjectFiles,
    private packs: Pack[],
    private log: Log
  ) {
    super()
  }

  /**
   * The pack path a plugin means. Plugins that write their own outputs often
   * spell out where Dash would put a pack: `development_behavior_packs/<name>
   * BP/…`, `builds/dist/<name> BP/…` or `builds/dist/behaviorPack/…`.
   */
  private locate(raw: string): string | undefined {
    const path = inProject(raw)
    if (this.packs.some(pack => isInside(path, pack.root))) return path
    const [top, ...rest] = path.split('/')
    const [folder, ...file] = top === 'builds' ? rest.slice(1) : rest
    const pack = this.packs.find(({ id, suffixes }) =>
      top === 'builds'
        ? folder === id || suffixes.some(suffix => folder?.endsWith(` ${suffix}`))
        : top === GAME_FOLDERS[id] && suffixes.some(suffix => folder?.endsWith(` ${suffix}`))
    )
    return pack && join(pack.root, ...file)
  }

  /** Whether a build can put a file at `path`. */
  accepts(path: string) {
    return this.locate(path) !== undefined
  }

  private put(raw: string, file: CompiledOutput) {
    const path = this.locate(raw)
    if (path === undefined) this.log.warn(`${raw} is outside the packs and was not written`)
    else this.files.set(path, file)
  }

  copy(source: string, to: string, explicitCopy = false) {
    this.put(to, { source, explicitCopy })
  }
  async compiled(source: string, to: string, content: unknown) {
    this.put(to, { source, value: await contentOf(content) })
  }
  async writeFile(path: string, content: unknown) {
    this.put(path, { value: await contentOf(content) })
  }
  /** Drop only outputs still owned by the omitted input, even after a rewrite. */
  omitSources(paths: ReadonlySet<string>) {
    for (const [file, { source, explicitCopy }] of this.files) {
      if (!explicitCopy && source !== undefined && paths.has(source)) this.files.delete(file)
    }
  }
  async unlink(raw: string) {
    const path = this.locate(raw)
    if (path === undefined) return
    for (const file of this.files.keys()) {
      if (isInside(file, path)) this.files.delete(file)
    }
  }
  async readFile(raw: string): Promise<File> {
    const file = this.files.get(this.locate(raw) ?? '')
    if (!file) throw new Error(`${raw} has not been compiled`)
    if (file.value === undefined) return this.project.readFile(file.source!)
    return new File([file.value as BlobPart], basename(raw))
  }
  async readdir(raw: string): Promise<Entry[]> {
    const path = this.locate(raw)
    const entries = new Map<string, Entry>()
    for (const file of path === undefined ? [] : this.files.keys()) {
      if (file === path || !isInside(file, path!)) continue
      const [name = '', ...rest] = below(file, path!).split('/')
      entries.set(name, { name, kind: rest.length > 0 ? 'directory' : 'file' })
    }
    return [...entries.values()]
  }

  finish(host: Host): Output[] {
    return Array.from(this.files, ([path, { source, value }]) => ({
      path,
      source,
      value: value === undefined ? undefined : host.emit(value)
    }))
  }
}
