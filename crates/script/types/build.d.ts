// SPDX-License-Identifier: MIT
declare module '@salplabs/build' {
  export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
  export type BuildContent = Json | Uint8Array
  /**
   * `options` are the loader's options from `salp.build.loaders` in config.json. By
   * convention, `options.transformers` lists transformer statements to apply
   * to every file: pass them to `setTransformers`.
   */
  export type Loader<Result = BuildContent> = (
    path: string,
    source: string | Uint8Array,
    options: Record<string, Json>
  ) => Result
  export type Transformer<Content = BuildContent> = (
    path: string,
    content: Content,
    args: string[],
    options: Record<string, Json>
  ) => BuildContent | undefined

  /** For a transformer with an argumentsSchema. File slots contain resolved paths. */
  export type SchemaTransformer<Args extends readonly Json[], Content = BuildContent> = (
    path: string,
    content: Content,
    args: Args,
    options: Record<string, Json>,
    inputs: string[]
  ) => BuildContent | undefined

  /** Rewrite an argument before Salp indexes the transformer's dependencies. */
  export type TransformerResolver = (path: string, argument: string) => string | undefined
  export type BuildMode = 'debug' | 'production'
  export type Encoder = (
    path: string,
    content: BuildContent,
    mode: BuildMode
  ) => string | Uint8Array | undefined

  export interface Finding {
    message: string
    /** UTF-16 string offsets into the original source. */
    start?: number
    end?: number
    replacement?: string
  }
  export type Rule = (path: string, source: string) => Finding | Finding[] | null

  export interface Pack {
    readonly id: string
    readonly root: string
    readonly files: readonly string[]
  }
  export type Finalizer = (pack: Pack, options: Record<string, Json>) => Record<string, string | Uint8Array>

  /** Collect files emitted by a generator script. */
  export class Collection {
    add(
      path: string,
      content: object | string | number | boolean | null,
      transformers?: readonly string[]
    ): void
  }

  /** Resolve a relative dependency path against a project file path. */
  export function resolveRelative(file: string, dependency: string): string

  /** Read a path from the finalizer's filtered pack snapshot. */
  export function read(path: string): string | Uint8Array | undefined

  export function passthrough(): void
  export function omitFile(): void
  export function setTransformers(headers: string[]): void
  export function createVirtualFile(path: string, content: string | Uint8Array): void
  export function dependency(path: string): BuildContent | undefined
  export function omitDependency(path: string): void
}
