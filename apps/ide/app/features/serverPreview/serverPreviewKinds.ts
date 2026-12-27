/** Behavior-pack entity files can preview their static coordinate declarations. */
export function supportsServerEntityPreviewType(id: string | null | undefined): boolean {
  return id === 'entity'
}

/** Behavior-pack block files can preview their static collision/selection boxes. */
export function supportsServerBlockPreviewType(id: string | null | undefined): boolean {
  return id === 'block'
}
