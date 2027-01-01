/** The shell classifies documents before the code editor loads. */
function documentPath(uri: string): string {
  try {
    return decodeURIComponent(uri).toLowerCase()
  } catch {
    return uri.toLowerCase()
  }
}

function isJson(path: string): boolean {
  return path.endsWith('.json') || path.endsWith('.jsonc') || path.endsWith('.material')
}

export function isJsonDocumentPath(uri: string): boolean {
  return isJson(documentPath(uri))
}

export function isScriptDocumentPath(uri: string): boolean {
  return /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(uri)
}

export function isFormattableDocumentPath(uri: string): boolean {
  const path = documentPath(uri)
  return isJson(path) || path.endsWith('.mcfunction') || isScriptDocumentPath(uri)
}
