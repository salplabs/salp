import type { Log } from '../host'
import { parseJson } from '../json5'
import { basename, dirname, extname, join, normalize, relative } from '../path'
import type { PluginFactory } from '../plugin'

/** The files a generator script returns instead of its own content. */
class Collection {
  readonly __isCollection = true
  private files = new Map<string, unknown>()
  constructor(private warn: (message: string) => void) {}

  get hasFiles() {
    return this.files.size > 0
  }
  getAll() {
    return [...this.files]
  }
  get(path: string): any {
    return this.files.get(path)
  }
  has(path: string) {
    return this.files.has(path)
  }
  clear() {
    this.files.clear()
  }
  add(path: string, content: unknown) {
    if (this.files.has(path)) this.warn(`${path} is generated twice; the first one is used`)
    else this.files.set(path, content)
  }
  addFrom(collection: Collection, directory?: string) {
    for (const [path, content] of collection.getAll()) {
      this.add(directory ? join(directory, path) : path, content)
    }
  }
}

const NOT_GENERATORS = ['gameTest', 'customCommand', 'customComponent', 'molangAstScript']

/** Scripts outside `scripts/` whose default export is the file they stand for. */
export const generatorScripts =
  (log: Log): PluginFactory =>
  ({ options, fileType, console, jsRuntime, fileSystem, outputFileSystem, compileFiles, getFileMetadata }) => {
    const ignored = new Set([...NOT_GENERATORS, ...(options.ignoredFileTypes ?? [])])
    const generated = new Collection(message => console.warn(message))
    const omitted = new Set<string>()
    const isScript = (path: string) => /\.[jt]s$/.test(path) && !ignored.has(fileType.getId(path))
    /** Modules that scripts share, such as `components/lib/`, only look like generators. */
    const failed = (path: string, message: string) =>
      fileType.getId(path) === 'generatorScript' ? log.fail(message) : log.error(message)
    const outputPath = (path: string) => {
      const type = fileType.get(path, undefined, false)
      const json = type && (type.type ?? 'json') === 'json'
      const extension = json ? '.json' : (type?.detect.fileExtensions?.[0] ?? '.txt')
      return path.replace(/\.[jt]s$/, extension)
    }

    jsRuntime.registerModule('@bridge/generate', ({ __directory }) => ({
      createCollection: () => new Collection(message => console.warn(message)),
      async useTemplate(path: string, { omitTemplate = true } = {}) {
        const template = join(__directory as string, path)
        if (omitTemplate) omitted.add(template)
        const text = await (await fileSystem.readFile(template)).text()
        return path.endsWith('.json') ? parseJson(text) : text
      }
    }))
    const path = { basename, dirname, extname, join, normalize, relative }
    jsRuntime.registerModule('path-browserify', { ...path, __default__: path })
    jsRuntime.registerModule('pathe', { ...path, __default__: path })

    return {
      ignore: path => !isScript(path) && !omitted.has(path) && !generated.has(path),
      transformPath: path => (isScript(path) ? outputPath(path) : undefined),
      async read(path, file) {
        if (isScript(path) && file) return (await file.getFile())?.text()
        return generated.get(path)
      },
      async load(path, content) {
        if (!isScript(path)) return
        const metadata = getFileMetadata(path)
        metadata.delete('salp:generatorOutput')
        if (!content) return
        try {
          const environment = { console, __directory: dirname(path) }
          const module = await jsRuntime.run(path, environment, content)
          if (module.__default__ !== undefined && module.__default__ !== null) {
            metadata.set('salp:generatorOutput', true)
            return module.__default__
          }
          failed(path, `generator script ${path} has no default export`)
        } catch (error) {
          failed(path, `cannot run generator script ${path}: ${error}`)
        }
      },
      finalizeBuild(path, content) {
        if (generated.has(path)) {
          return path.endsWith('.json') && typeof content !== 'string'
            ? JSON.stringify(content, null, '\t')
            : content
        }
        if (omitted.has(path)) return null
        if (!isScript(path)) return
        if (content?.__isCollection) {
          generated.addFrom(content, dirname(path))
          return null
        }
        return typeof content === 'object' ? JSON.stringify(content) : content
      },
      async buildEnd() {
        if (generated.hasFiles) {
          const paths = generated.getAll().map(([path]) => path)
          await compileFiles(paths)
          // A collection can replace its template at the very same path.
          for (const path of paths) omitted.delete(path)
        }
        // A generator inside a collection can also omit an earlier input.
        if (omitted.size) outputFileSystem.omitSources(omitted)
      }
    }
  }
