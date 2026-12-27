/**
 * Return whether the editor's block-face preview should apply height relief
 * for the current texture object. Bedrock does not apply heightmaps to
 * item-like texture objects; unknown paths remain enabled because the editor
 * cannot safely infer their render target.
 */
export function supportsHeightmapPreview(sourcePath: string | null | undefined): boolean {
  const normalized = sourcePath?.replaceAll('\\', '/') ?? ''
  return !/(^|\/)textures\/(?:items|entity|particle)\//i.test(normalized)
}
