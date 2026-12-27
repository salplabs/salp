import type { Request } from './host'
import type { CompiledFiles, ProjectFiles } from './files'
import type { FileType, PackType, ProjectConfig } from './project'
import type { Runtime } from './runtime'

export interface FileHandle {
  /** `null` if the file does not exist. */
  getFile(): Promise<File | null>
}

/** A Dash compiler plugin. Every hook may also return a promise. */
export interface Plugin {
  buildStart?(): unknown
  /** More files to compile. Virtual files exist only in the build. */
  include?(): any
  /** Leave `path` to the other plugins. */
  ignore?(path: string): any
  /** Where the file lands. `null` omits it. */
  transformPath?(path: string): any
  /** A file no plugin reads is copied. */
  read?(path: string, file?: FileHandle): any
  load?(path: string, content: any): any
  /** Other names the file is required by. */
  registerAliases?(path: string, content: any): any
  /** Paths, globs and aliases of the files `transform` needs. */
  require?(path: string, content: any): any
  transform?(path: string, content: any, dependencies: Record<string, any>): any
  /** What to write. `null` omits the file. */
  finalizeBuild?(path: string, content: any): any
  buildEnd?(): unknown
}

/** Which numbers of a JSON file need a decimal point. */
export interface FloatRule {
  /** Matches the keys leading to a number. */
  pathGlob: string
  /** Decides by the objects around it, outermost first. */
  apply?(path: string, holders: any[]): boolean
}

/** What plugins can ask the compiler. */
export interface CompilerServices {
  /** Compile these files as well, from `buildEnd`. */
  compileFiles(paths: string[], virtual?: boolean): Promise<void>
  getAliases(path: string): string[]
  getAliasesWhere(keep: (alias: string) => boolean): string[]
  getFileMetadata(path: string): {
    get(key: string): unknown
    set(key: string, value: unknown): void
    delete(key: string): void
  }
  addFileDependencies(path: string, paths: string[], clear?: boolean): void
  getOutputPath(path: string): Promise<string | undefined>
  unlinkOutputFiles(paths: string[]): Promise<void>
}

export interface PluginContext extends CompilerServices {
  options: Record<string, any> & { mode: Request['mode']; buildType: 'fullBuild' }
  jsRuntime: Runtime
  console: Pick<Console, 'log' | 'error' | 'warn'>
  fileSystem: ProjectFiles
  outputFileSystem: CompiledFiles
  projectConfig: ProjectConfig
  projectRoot: string
  packType: PackType
  fileType: FileType
  targetVersion?: string
  hasComMojangDirectory: boolean
  requestJsonData(path: string): Promise<unknown>
  jsonStringifyWithFloatFix(json: unknown, rules: FloatRule[], spacing?: string | number): string
}

export type PluginFactory = (context: PluginContext) => Plugin | Promise<Plugin>
