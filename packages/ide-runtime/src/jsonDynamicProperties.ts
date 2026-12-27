import type { JsonEditorDynamicProperty } from './jsonEditor'

export function dynamicEntryStarter(
  schema: JsonEditorDynamicProperty | null | undefined
): unknown | undefined {
  if (!schema) return undefined
  if (schema.default !== undefined) return schema.default
  if (schema.default_snippets.length) return schema.default_snippets[0]
  if (schema.value_literals?.length === 1) return schema.value_literals[0]
  if (schema.values.length === 1) return schema.values[0]
  if (schema.value_types.length === 1) {
    switch (schema.value_types[0]) {
      case 'object':
        return {}
      case 'array':
        return []
    }
  }
  return undefined
}
