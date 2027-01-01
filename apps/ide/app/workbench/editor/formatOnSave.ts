import { isScriptDocumentPath } from '~/language/client/documentPathKinds'

type FormatOnSaveSettings = {
  json: boolean
  jsonc: boolean
  mcfunction?: boolean
  script?: boolean
}

/** Installed packages and build output, which `salp fmt` leaves alone too. */
const FOREIGN_FOLDER = /(?:^|[\\/])(?:\.git|node_modules|\.pnpm|target)[\\/]/

/** Resolve the independent save-format preference for a project path. */
export function formatOnSaveEnabled(path: string, settings: FormatOnSaveSettings): boolean {
  const lower = path.toLowerCase()
  // Materials are JSON with comments.
  if (lower.endsWith('.jsonc') || lower.endsWith('.material')) return settings.jsonc
  if (lower.endsWith('.json')) return settings.json
  if (lower.endsWith('.mcfunction')) return settings.mcfunction ?? true
  if (isScriptDocumentPath(path)) return (settings.script ?? true) && !FOREIGN_FOLDER.test(path)
  return false
}
