import type { MinecraftEdition } from '@salplabs/protocol'

import { openExternalUri } from './externalUri'

/** URI that launches the installed Minecraft Bedrock client. */
export const minecraftLaunchUri = (edition: MinecraftEdition = 'stable') =>
  edition === 'preview' ? 'minecraft-preview://' : 'minecraft://'

/** Build the Bedrock deep link for a locally installed world directory. */
export function minecraftWorldUri(localLevelId: string, edition?: MinecraftEdition): string {
  if (!localLevelId) {
    throw new Error('Minecraft world ID cannot be empty')
  }
  return `${minecraftLaunchUri(edition)}?load=${encodeURIComponent(localLevelId)}`
}

/** Launch Minecraft to its main screen. */
export function launchMinecraft(edition?: MinecraftEdition): Promise<void> {
  return openExternalUri(minecraftLaunchUri(edition))
}

/** Launch Minecraft directly into an installed local world. */
export function openMinecraftWorld(
  localLevelId: string,
  edition?: MinecraftEdition
): Promise<void> {
  return openExternalUri(minecraftWorldUri(localLevelId, edition))
}
