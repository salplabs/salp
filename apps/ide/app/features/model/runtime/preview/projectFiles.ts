import type { ModelPreviewContext } from '~/workbench/preview/previewContext'

/** A JSON file, from its editor if it is open. Nothing if it is missing or broken. */
export async function readJson(context: ModelPreviewContext, path: string): Promise<unknown> {
  try {
    return context.assetStore
      ? (await context.assetStore.readAssetJson(path)).source
      : await context.parseJsonc(await context.readText(path))
  } catch {
    return null
  }
}

/** The project's own copy of a file, never vanilla's at the same pack path: for edits and existence checks. */
export async function readOwnText(context: ModelPreviewContext, path: string): Promise<string> {
  // A file an undo removed can still have an open buffer with its last text.
  if (!(await ownFileExists(context, path))) throw new Error(`${path} does not exist.`)
  return (context.readProjectText ?? context.readText)(path)
}
export const ownFileExists = (context: ModelPreviewContext, path: string) =>
  (context.readProjectBytes ?? context.readBytes)(path).then(
    () => true,
    () => false
  )

/** The file that declares a controller or another definition, or null. */
export async function definitionPath(context: ModelPreviewContext, id: string, fileType: string) {
  const paths = await context.requestLightningFind({
    fileType,
    cacheKey: 'identifier',
    matches: [id]
  })
  return paths[0] ?? null
}
