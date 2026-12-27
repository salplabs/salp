// Dash's compiler: which files there are, what happens to them, and in which order.

import { isGlob, isMatch } from './glob'
import type { Log, Request } from './host'
import type { CompiledFiles, ProjectFiles } from './files'
import type { CompilerServices, Plugin } from './plugin'

type Hook = keyof Plugin
type Named = { id: string; plugin: Plugin }

const HOOKS: Hook[] = [
  'buildStart',
  'include',
  'ignore',
  'transformPath',
  'read',
  'load',
  'registerAliases',
  'require',
  'transform',
  'finalizeBuild',
  'buildEnd'
]

export class CompiledFile {
  /** Where the file lands in its pack, or `null` if it is omitted. */
  output: string | null
  done = false
  data: any
  requires = new Set<string>()
  aliases = new Set<string>()
  metadata = new Map<string, unknown>()
  ignoredBy = new Set<Named>()
  private file: Promise<File | null> | undefined

  constructor(
    readonly path: string,
    readonly virtual: boolean,
    private files: ProjectFiles
  ) {
    this.output = path
  }

  get handle() {
    if (this.virtual) return
    return { getFile: () => (this.file ??= this.files.readFile(this.path).catch(() => null)) }
  }

  reset() {
    this.done = false
    this.data = null
    this.file = undefined
    this.requires.clear()
    this.aliases.clear()
  }
}

function writable(data: unknown) {
  return (
    typeof data === 'string' ||
    data instanceof Blob ||
    data instanceof ArrayBuffer ||
    ArrayBuffer.isView(data)
  )
}

function each<T>(value: T | T[] | undefined | null): T[] {
  return value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]
}

/** Files and hooks are many and most answer at once, so waiting is the exception. */
function isPromise(value: any): value is Promise<any> {
  return typeof value?.then === 'function'
}

export class Compiler {
  private hooks = new Map<Hook, Named[]>()
  private files = new Map<string, CompiledFile>()
  private aliases = new Map<string, CompiledFile>()
  private globs = new Map<string, CompiledFile[]>()

  constructor(
    private request: Request,
    private project: ProjectFiles,
    private compiled: CompiledFiles,
    private log: Log
  ) {}

  use(id: string, plugin: Plugin) {
    const named = { id, plugin }
    for (const hook of HOOKS) {
      if (typeof plugin[hook] !== 'function') continue
      const plugins = this.hooks.get(hook)
      if (plugins) plugins.push(named)
      else this.hooks.set(hook, [named])
    }
  }

  /** The plugins with `hook`, without those that ignore `file`. */
  private having(hook: Hook, file?: CompiledFile): Named[] {
    const plugins = this.hooks.get(hook) ?? []
    return file?.ignoredBy.size ? plugins.filter(named => !file.ignoredBy.has(named)) : plugins
  }

  async build() {
    for (const named of this.having('buildStart')) await this.run(named, 'buildStart')
    const included = []
    for (const named of this.having('include')) {
      included.push(...each(await this.run(named, 'include')))
    }
    for (const file of included) {
      if (Array.isArray(file)) this.add(file[0], !!file[1]?.isVirtual)
    }
    for (const path of this.request.files) this.add(path)
    for (const path of included) if (typeof path === 'string') this.add(path)
    await this.compile([...this.files.values()])
    for (const named of this.having('buildEnd')) await this.run(named, 'buildEnd')
  }

  /** What plugins can ask about the build. */
  services(): CompilerServices {
    const known = (path: string) => {
      const file = this.get(path)
      if (!file) throw new Error(`${path} is not part of the build`)
      return file
    }
    return {
      compileFiles: async (paths, virtual = true) => {
        const files = paths.map(path => this.add(path, virtual))
        for (const file of files) {
          for (const alias of file.aliases) {
            if (this.aliases.get(alias) === file) this.aliases.delete(alias)
          }
          file.reset()
        }
        await this.compile(files)
      },
      getAliases: path => [...(this.get(path)?.aliases ?? [])],
      getAliasesWhere: keep => [...this.aliases.keys()].filter(keep),
      getFileMetadata: path => {
        // File-local metadata belongs to the exact path even if another
        // file has registered that path as an alias.
        const { metadata } = this.files.get(path) ?? known(path)
        return {
          get: key => metadata.get(key),
          set: (key, value) => void metadata.set(key, value),
          delete: key => void metadata.delete(key)
        }
      },
      addFileDependencies: (path, paths, clear = false) => {
        const file = known(path)
        if (clear) file.requires = new Set()
        for (const required of paths) file.requires.add(required)
      },
      getOutputPath: async path => (await this.outputPath(path)) ?? undefined,
      unlinkOutputFiles: async paths => {
        for (const path of paths) {
          const output = await this.outputPath(path)
          if (output) await this.compiled.unlink(output)
        }
      }
    }
  }

  private get(id: string) {
    return this.aliases.get(id) ?? this.files.get(id)
  }

  private add(path: string, virtual = false) {
    let file = this.files.get(path)
    if (!file) {
      file = new CompiledFile(path, virtual, this.project)
      this.files.set(path, file)
      this.globs.clear()
    }
    return file
  }

  /** The files an alias, a path or a glob names. */
  private query(id: string): CompiledFile[] {
    const file = this.get(id)
    if (file) return [file]
    if (!isGlob(id)) return []
    let files = this.globs.get(id)
    if (!files) {
      files = [...this.files.values()].filter(({ path }) => isMatch(path, id))
      this.globs.set(id, files)
    }
    return files
  }

  /** One hook of one plugin. Dash carries on without the result if it throws. */
  private run({ id, plugin }: Named, hook: Hook, ...args: any[]): any {
    const failed = (error: unknown) => {
      const file = typeof args[0] === 'string' ? ` for ${args[0]}` : ''
      this.log.error(`plugin "${id}" failed in "${hook}"${file}: ${error}`)
    }
    try {
      const result = (plugin[hook] as (...args: any[]) => any)(...args)
      return isPromise(result) ? result.then(undefined, failed) : result
    } catch (error) {
      failed(error)
    }
  }

  private async outputPath(path: string): Promise<string | null> {
    for (const named of this.having('transformPath', this.files.get(path))) {
      let next = this.run(named, 'transformPath', path)
      if (isPromise(next)) next = await next
      if (next === null) return null
      if (next !== undefined) path = next
    }
    return path
  }

  private async compile(files: CompiledFile[]) {
    await Promise.all(files.map(file => file.done || this.load(file)))
    // Requirements may name aliases, which only exist once everything loaded.
    for (const file of files) {
      for (const named of this.having('require', file)) {
        let requires = this.run(named, 'require', file.path, file.data)
        if (isPromise(requires)) requires = await requires
        for (const id of each<string>(requires)) file.requires.add(id)
      }
    }
    for (const file of this.inOrder(files)) {
      if (!file.done) await this.transform(file)
    }
  }

  private async load(file: CompiledFile) {
    const { path } = file
    file.ignoredBy.clear()
    for (const named of this.having('ignore')) {
      let ignored = this.run(named, 'ignore', path)
      if (isPromise(ignored)) ignored = await ignored
      if (ignored) file.ignoredBy.add(named)
    }
    file.output = await this.outputPath(path)
    for (const named of this.having('read', file)) {
      file.data = await this.run(named, 'read', path, file.handle)
      if (file.data !== undefined && file.data !== null) break
    }
    if (file.data === undefined || file.data === null) {
      file.done = true
      if (!file.virtual && this.isWritten(file)) this.compiled.copy(path, file.output!)
      return
    }
    let data = file.data
    for (const named of this.having('load', file)) {
      const loaded = await this.run(named, 'load', path, data)
      if (loaded !== undefined) data = loaded
    }
    file.data = data ?? file.data
    for (const named of this.having('registerAliases', file)) {
      const aliases = each<string>(await this.run(named, 'registerAliases', path, file.data))
      for (const alias of aliases) {
        file.aliases.add(alias)
        this.aliases.set(alias, file)
      }
    }
  }

  /** A file outside the packs that no plugin moves into one is only an input. */
  private isWritten({ path, output }: CompiledFile) {
    return output !== null && (output !== path || this.compiled.accepts(path))
  }

  /** Every file after the files it requires. */
  private inOrder(files: CompiledFile[]): Set<CompiledFile> {
    const ordered = new Set<CompiledFile>()
    const open = new Set<CompiledFile>()
    const visit = (file: CompiledFile) => {
      open.add(file)
      for (const id of file.requires) {
        for (const required of this.query(id)) {
          if (ordered.has(required)) continue
          if (!open.has(required)) visit(required)
          else if (required !== file) {
            this.log.error(`${file.path} and ${required.path} require each other`)
          }
        }
      }
      open.delete(file)
      ordered.add(file)
    }
    for (const file of files) if (!file.done && !ordered.has(file)) visit(file)
    return ordered
  }

  private async transform(file: CompiledFile) {
    const { path } = file
    const dependencies: Record<string, any> = {}
    for (const id of file.requires) {
      for (const required of this.query(id)) {
        dependencies[required.path] = required.data
        for (const alias of required.aliases) dependencies[alias] = required.data
      }
    }
    let data = file.data
    for (const named of this.having('transform', file)) {
      const next = await this.run(named, 'transform', path, data, dependencies)
      if (next !== undefined) data = next
    }
    file.data = data ?? file.data
    let content: any
    for (const named of this.having('finalizeBuild', file)) {
      content = await this.run(named, 'finalizeBuild', path, file.data)
      if (content !== undefined) break
    }
    if (content === undefined) content = file.data
    file.done = true
    if (content === undefined || content === null || !this.isWritten(file)) return
    const text = writable(content) ? content : JSON.stringify(content)
    await this.compiled.compiled(path, file.output!, text)
  }
}
