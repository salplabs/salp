/** Creates textures and texture sets. The dialogs load this while their form is open. */
import { createFilePlan, prepareDraft, type CreationTarget } from '~/files/filePlan'
import { projectFormatter } from '~/files/projectFormatting'
import { parseJsonc } from '@salplabs/ide-runtime/browser'
import {
  appendAtlasTextureSource,
  createBlankTextureBytes,
  createBlankTextureSetMapBytes,
  createTextureSetSource,
  createTextureSetSourceForExistingTexture,
  normalizeTextureCreateInput,
  textureSetPathsForExistingTexture,
  type ExistingTextureSetMapSelection,
  type TextureCreateInput
} from '~/workbench/creation/textureCreation'
import { appendFlipbookTextureSource, createFlipbookEntry } from './textureFlipbookCreation'

const encoder = new TextEncoder()
const textOutput = (path: string, text: string) => ({ path, bytes: encoder.encode(text), text })

function mapOutputs(paths: Record<string, string>, width: number, height: number) {
  return Promise.all(
    Object.entries(paths).map(async ([name, path]) => ({
      path,
      bytes: await createBlankTextureSetMapBytes(name, path, width, height)
    }))
  )
}

/** `packName` is used for the name of the texture in the atlas and for a new atlas file. */
export async function createTexture(
  { operation, documents, publisher }: CreationTarget,
  input: TextureCreateInput,
  packName: string | null
) {
  const plan = createFilePlan(operation, documents, publisher)
  const normalized = normalizeTextureCreateInput(input, packName)
  const format = projectFormatter(operation.fs)
  // The atlas and flipbook entries stay unsaved for review. The texture files are written together.
  // If one fails, none is kept.
  const drafts = []
  const { atlasPath, atlasKey, flipbookPath } = normalized
  if (atlasPath && atlasKey) {
    drafts.push(
      await prepareDraft(operation, documents, atlasPath, async source => {
        const atlas = await appendAtlasTextureSource(
          source,
          normalized.target.mode === 'item' ? 'item' : 'block',
          atlasKey,
          normalized.textureReference,
          packName || 'resource_pack',
          parseJsonc
        )
        return source === null ? format(atlasPath, atlas) : atlas
      })
    )
  }
  if (flipbookPath) {
    drafts.push(
      await prepareDraft(operation, documents, flipbookPath, async source => {
        const flipbook = appendFlipbookTextureSource(source, createFlipbookEntry(normalized))
        return source === null ? format(flipbookPath, flipbook) : flipbook
      })
    )
  }

  await plan.create(
    [
      normalized.texturePath,
      ...Object.values(normalized.textureSetMapPaths),
      ...(normalized.textureSetPath ? [normalized.textureSetPath] : [])
    ],
    async () => [
      {
        path: normalized.texturePath,
        bytes: await createBlankTextureBytes(
          normalized.texturePath,
          normalized.outputWidth,
          normalized.outputHeight
        )
      },
      ...(await mapOutputs(
        normalized.textureSetMapPaths,
        normalized.outputWidth,
        normalized.outputHeight
      )),
      ...(normalized.textureSetPath
        ? [
            textOutput(
              normalized.textureSetPath,
              await format(normalized.textureSetPath, createTextureSetSource(normalized))
            )
          ]
        : [])
    ],
    existing =>
      existing[0] === normalized.texturePath
        ? `Texture already exists: ${normalized.texturePath}`
        : `Texture output already exists: ${existing.join(', ')}`,
    drafts
  )
  return { path: normalized.texturePath, textureSetPath: normalized.textureSetPath }
}

/** Creates the maps for an existing texture and returns the path of the set. */
export async function createTextureSet(
  { operation, documents, publisher }: CreationTarget,
  input: { path: string; width: number; height: number; maps: ExistingTextureSetMapSelection }
) {
  const { path, maps } = input
  const plan = createFilePlan(operation, documents, publisher)
  if (maps.normal && maps.heightmap) throw new Error('Choose either a normal map or a heightmap.')
  if (maps.mer && maps.mers) throw new Error('Choose either MER or MERS.')
  if (!maps.normal && !maps.heightmap && !maps.mer && !maps.mers) {
    throw new Error('Select at least one linked texture-set map.')
  }
  const dimensions = {
    width: Math.max(1, Math.floor(input.width)),
    height: Math.max(1, Math.floor(input.height))
  }
  const paths = textureSetPathsForExistingTexture(path, maps)
  await plan.create(
    [paths.textureSetPath, ...Object.values(paths.mapPaths)],
    async () => [
      ...(await mapOutputs(paths.mapPaths, dimensions.width, dimensions.height)),
      textOutput(
        paths.textureSetPath,
        await projectFormatter(operation.fs)(
          paths.textureSetPath,
          createTextureSetSourceForExistingTexture(path, paths.mapPaths)
        )
      )
    ],
    existing => `Texture output already exists: ${existing.join(', ')}`
  )
  return paths.textureSetPath
}
