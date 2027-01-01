/**
 * Reserved folder for documents the IDE opens in the language server only to query
 * them (the agent's schema lookups). They never exist on disk, and their
 * diagnostics are dropped before they reach editors or Problems.
 */
export const SCRATCH_DOCUMENT = '__salp_agent_schema__'

/** Preserve the entire classification path, including exact names such as textures/terrain_texture.json. */
export function agentSchemaScratchPath(path: string): string {
  return `${SCRATCH_DOCUMENT}/${crypto.randomUUID()}/${path}`
}
