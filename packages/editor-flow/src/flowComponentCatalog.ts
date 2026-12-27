import type { JsonEditorModel, JsonEditorProperty } from '@salpland/protocol'

type FlowComponentCatalog = {
  properties: JsonEditorProperty[]
  dynamicProperties: JsonEditorModel['dynamicProperties']
  names: string[]
}

function findComponentsProperty(properties: JsonEditorProperty[]): JsonEditorProperty | undefined {
  for (const property of properties) {
    if (property.name === 'components') return property
    const nested = findComponentsProperty(property.properties)
    if (nested) return nested
  }
  return undefined
}

/**
 * Resolve the component library from the two schema views available to Flow.
 * Entity schemas can expose components through nested allOf branches, so the
 * direct location may have dynamic metadata but no flattened properties.
 */
export function flowComponentCatalog(
  directModel: JsonEditorModel | null,
  rootModel: JsonEditorModel | null
): FlowComponentCatalog {
  const components = findComponentsProperty(rootModel?.properties ?? [])
  const properties = directModel?.properties.length
    ? directModel.properties
    : (components?.properties ?? [])
  const dynamicProperties =
    components?.dynamic ?? directModel?.dynamicProperties ?? rootModel?.dynamicProperties ?? null
  return {
    properties,
    dynamicProperties,
    names: [
      ...new Set([
        ...properties.map(property => property.name),
        ...(directModel?.dynamicProperties?.property_name_values ?? []),
        ...(components?.dynamic?.property_name_values ?? [])
      ])
    ].sort()
  }
}
