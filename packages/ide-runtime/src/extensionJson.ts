import { blankJsoncComments } from '@salplabs/json-source'

export const EXTENSION_JSON_LIMIT = 1024 * 1024

export type ExtensionError = {
  message: string
  path?: string
}

export function error(message: string, path?: string): ExtensionError {
  return path ? { message, path } : { message }
}

export function parseJson(
  text: string,
  path: string,
  allowComments = false
): { value: unknown; errors: ExtensionError[] } {
  // A UTF-16 code unit needs at most three UTF-8 bytes.
  if (
    text.length > EXTENSION_JSON_LIMIT ||
    (text.length * 3 > EXTENSION_JSON_LIMIT &&
      new TextEncoder().encode(text).byteLength > EXTENSION_JSON_LIMIT)
  ) {
    return {
      value: null,
      errors: [error(`JSON file exceeds the ${EXTENSION_JSON_LIMIT} byte limit.`, path)]
    }
  }
  if (text.startsWith('\uFEFF')) text = text.slice(1)
  try {
    return {
      value: JSON.parse(allowComments ? blankJsoncComments(text, 'strict') : text) as unknown,
      errors: []
    }
  } catch (cause) {
    return {
      value: null,
      errors: [error(cause instanceof Error ? cause.message : 'Invalid JSON.', path)]
    }
  }
}
