/**
 * Hidden language-server documents that editors use to ask schema questions
 * about values that are not in a real file yet (drafts, library probes).
 *
 * A scratch document sits next to its source file in a reserved folder so the
 * server applies the same file-type schema. Its diagnostics are never user
 * problems and must not reach the Problems panel.
 */
const LSP_SCRATCH_FOLDER = '.salp-scratch'

/** Scratch URI for `uri`, e.g. `…/entities/demo.json` → `…/entities/.salp-scratch/demo.json`. */
export function lspScratchUri(uri: string, name?: string): string {
  const slash = uri.lastIndexOf('/')
  return `${uri.slice(0, slash + 1)}${LSP_SCRATCH_FOLDER}/${name ?? uri.slice(slash + 1)}`
}

export function isLspScratchUri(uri: string): boolean {
  return uri.includes(`/${LSP_SCRATCH_FOLDER}/`)
}
