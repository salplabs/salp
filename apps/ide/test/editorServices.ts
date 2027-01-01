import {
  noServices,
  type EditorContexts,
  type EditorServices
} from '~/workbench/resources/editorServices'

/**
 * The services of a test, which names only those that it uses. Files without unsaved edits read the
 * same with and without them.
 */
export function editorServices(
  given: Partial<Omit<EditorServices, 'contexts'>> & {
    contexts?: { [K in keyof EditorContexts]?: Partial<EditorContexts[K]> }
  } = {}
): EditorServices {
  const readText = given.readText ?? given.readExternalText ?? noServices.readText
  const readBytes = given.readBytes ?? given.readExternalBytes ?? noServices.readBytes
  return {
    ...noServices,
    readText,
    readBytes,
    readExternalText: readText,
    readExternalBytes: readBytes,
    ...given,
    contexts: { texture: {}, ...given.contexts } as EditorContexts
  }
}
