// What the Rust side provides. Everything else in this folder is portable.

export type Value = string | Uint8Array

export interface Host {
  /**
   * `read` takes a JSON array of paths and answers with their contents.
   * `list` takes a directory and answers with its entries as JSON.
   */
  load(what: 'read' | 'list', argument: string): Promise<(Value | undefined)[]>
  /**
   * `module` turns the module `source` at `path` into an async function body,
   * `transpile` and `transpile-mapped` turn TypeScript into JavaScript, `sha1`
   * hashes text to hex, and `json` turns JSONC into strict compact JSON.
   */
  call(
    what: 'module' | 'transpile' | 'transpile-mapped' | 'sha1' | 'json',
    first: string,
    second: string
  ): string
  /** Hand over an output's contents and get its index in the result. */
  emit(value: Value): number
  /** Only QuickJS, which has no Web APIs, needs these two. */
  randomBytes?(length: number): Uint8Array
  decodeText?(bytes: Uint8Array): string
}

export interface Request {
  /** The project's config.json as written. */
  config: string
  mode: 'development' | 'production'
  /** Every file in the configured packs. */
  files: string[]
}

/** One compiled file. Without a `value` it is a copy of `source`. */
export interface Output {
  path: string
  source?: string
  value?: number
}

export interface Result {
  outputs: Output[]
  warnings: string[]
}

/**
 * JSON for the host. Its text is Unicode, so half of a surrogate pair, which
 * JavaScript strings can hold, becomes U+FFFD.
 */
export function hostJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    typeof item === 'string' ? item.toWellFormed() : item
  )
}

/** Collects what Dash would only log, once per message. */
export class Log {
  readonly messages = new Set<string>()
  /** Problems that leave the packs unusable, which fail the build. */
  readonly failures = new Set<string>()

  fail(message: string) {
    this.failures.add(message)
  }

  error = (...values: unknown[]) => {
    this.messages.add(values.map(String).join(' '))
  }
  warn = this.error
  log = () => {}
  info = () => {}
  debug = () => {}
  time = () => {}
  timeEnd = () => {}
}
