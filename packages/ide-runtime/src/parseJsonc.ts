import { openJsonBuffer, type FormatSourceRequest } from '@salplabs/protocol'
import { statelessRequest } from './runtimeService'

/**
 * Parse Minecraft-oriented JSONC (comments) with the shared `salp_json`
 * parser, in Tauri or the language worker (never WASM on the main thread).
 *
 * The response is the parser's arena buffer, not a serialized value: the
 * result is a lazy view that decodes members as they are read and otherwise
 * behaves like `JSON.parse` output. Clone or post it with `cloneJson` /
 * `jsonTransfer` from `@salplabs/protocol` rather than `structuredClone`.
 */
export async function parseJsonc(source: string): Promise<unknown> {
  const result = await statelessRequest({
    domain: 'language',
    request: { type: 'parseJsonc', source }
  })
  return openJsonBuffer(result.buffer, source)
}

/**
 * Format a file's text as `salp fmt` does, without an open language session.
 * `config` is the project's `config.json`, whose `salp.format.indent` applies.
 * Null when the path has no formatter; rejects text that does not parse.
 */
export async function formatSource(input: FormatSourceRequest): Promise<string | null> {
  return (
    (await statelessRequest({ domain: 'language', request: { type: 'formatSource', ...input } }))
      .text ?? null
  )
}
