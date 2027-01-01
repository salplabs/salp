/**
 * Path-kind helpers used by workspace / session registration.
 * Kept free of the code editor so shell cold paths can classify documents
 * without pulling the editor graph.
 */

export function isJsonDocumentPath(uri: string): boolean {
  let value = uri
  try {
    value = decodeURIComponent(uri)
  } catch {
    // Keep the original URI when it contains malformed escape sequences.
  }
  const lower = value.toLowerCase()
  return lower.endsWith('.json') || lower.endsWith('.jsonc') || lower.endsWith('.material')
}

export function isMcfunctionDocumentPath(uri: string): boolean {
  let value = uri
  try {
    value = decodeURIComponent(uri)
  } catch {
    // Keep the original URI when it contains malformed escape sequences.
  }
  return value.toLowerCase().endsWith('.mcfunction')
}

export function isScriptDocumentPath(uri: string): boolean {
  return /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(uri)
}

export function isFormattableDocumentPath(uri: string): boolean {
  return isJsonDocumentPath(uri) || isMcfunctionDocumentPath(uri) || isScriptDocumentPath(uri)
}
