/** A material of the pack's own, inheriting from the one most entities use. */
const MATERIAL = `{
  "materials": {
    "version": "1.0.0",
    "NAME:entity_alphatest": {
      "+defines": [],
      "+states": []
    }
  }
}
`

function materialName(stem: string): string {
  const name = stem.toLowerCase().replace(/[^a-z0-9_]+/g, '_')
  return `my_${name.replace(/^_+|_+$/g, '') || 'material'}`
}

export function initialFileContents(path: string): string {
  const material = /([^/\\]+)\.material$/i.exec(path)
  // Vanilla's files are named after what they hold; `entity` would replace its base material.
  if (material) return MATERIAL.replace('NAME', () => materialName(material[1]!))
  return /\.jsonc?$/i.test(path) ? '{}' : ''
}
