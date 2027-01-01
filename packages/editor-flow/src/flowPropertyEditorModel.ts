import type { JsonEditorProperty } from '@salplabs/protocol'
import { formSchemaFromEditorProperty, starterValue } from '@salplabs/editor-json-form'

/**
 * The value a newly added component, response or property starts with. Flow
 * shares the visual JSON editor's schema model, so library drops and
 * inspector toggles always agree.
 */
export function propertyStarter(property: JsonEditorProperty): unknown {
  return starterValue(formSchemaFromEditorProperty(property))
}
