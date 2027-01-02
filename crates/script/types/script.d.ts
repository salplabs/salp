// SPDX-License-Identifier: MIT
interface Console {
  log(...data: unknown[]): void
  info(...data: unknown[]): void
  warn(...data: unknown[]): void
  error(...data: unknown[]): void
  debug(...data: unknown[]): void
}

declare var console: Console

interface ImportMeta {
  /** Eagerly import every matching module as a map from path to module namespace. */
  globEager<T = Record<string, unknown>>(
    pattern: string | readonly string[],
    options?: { eager?: true; import?: '*' }
  ): Record<string, T>
  /** Eagerly import a single named export from every matching module. */
  globEager<T = unknown>(
    pattern: string | readonly string[],
    options: { eager?: true; import: string }
  ): Record<string, T>
  /** Eagerly import every matching module as a map from path to module namespace. */
  glob<T = Record<string, unknown>>(
    pattern: string | readonly string[],
    options: { eager: true; import?: '*' }
  ): Record<string, T>
  /** Eagerly import a single named export from every matching module. */
  glob<T = unknown>(
    pattern: string | readonly string[],
    options: { eager: true; import: string }
  ): Record<string, T>
}
