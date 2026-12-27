/** Labels for the pack ids `salp create` writes; other ids show as written. */
const PACK_LABELS: Record<string, string> = {
  behaviorPack: 'Behavior pack',
  resourcePack: 'Resource pack',
  skinPack: 'Skin pack',
  worldTemplate: 'World template'
}

export function packLabel(id: string): string {
  return PACK_LABELS[id] ?? id
}
