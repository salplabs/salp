const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * The text of a file, together with its byte order mark. Fails for bytes that are not UTF-8, as the
 * desktop app does: they would turn into other characters, and the next save would write those.
 */
export function decodeFileText(path: string, bytes: ArrayBuffer | Uint8Array): string {
  try {
    return decoder.decode(bytes)
  } catch {
    throw new Error(`path \`${path}\` is not valid UTF-8`)
  }
}
