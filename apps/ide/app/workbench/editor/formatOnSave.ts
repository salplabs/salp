type FormatOnSaveSettings = {
  json: boolean
  jsonc: boolean
  mcfunction?: boolean
}

/** CodeMirror/LSP documents use LF line endings even when the loaded file did not. */
export function normalizeSaveSource(source: string): string {
  return source.replace(/\r\n?/g, '\n')
}

/** Resolve the independent save-format preference for a project path. */
export function formatOnSaveEnabled(path: string, settings: FormatOnSaveSettings): boolean {
  const lower = path.toLowerCase()
  // Materials are JSON with comments.
  if (lower.endsWith('.jsonc') || lower.endsWith('.material')) return settings.jsonc
  if (lower.endsWith('.json')) return settings.json
  if (lower.endsWith('.mcfunction')) return settings.mcfunction ?? true
  return false
}

/** Avoid applying a formatter response over either side of a changed snapshot. */
export function formatSnapshotIsCurrent(
  source: string,
  retainedSource: string | undefined,
  modelSource: string | undefined
): boolean {
  return retainedSource === source && modelSource === source
}
