import type { ReadonlyResourceHost, ResourcePacksStatus } from '@salplabs/ide-extension-api'
import { vanillaPacks, type VanillaPacks } from '~/vanillaPacks'
import { VanillaPacksNotice } from '~/vanillaPacks/ui/VanillaPacksNotice'

/** The packs status extensions read, with a running install reported as `installing`. */
function resourcePacksStatus(packs: Pick<VanillaPacks, 'state'>): ResourcePacksStatus {
  const { status, install } = packs.state()
  return install.kind === 'running' ? 'installing' : status.kind
}

/**
 * Give extensions the app's one vanilla packs state and notice instead of
 * letting each rebuild its own install flow.
 */
export function withVanillaPacks(
  resources: Omit<ReadonlyResourceHost, 'packsStatus' | 'PacksNotice'>,
  options: { openSettings(): void; packs?: VanillaPacks }
): ReadonlyResourceHost {
  const packs = options.packs ?? vanillaPacks
  return {
    ...resources,
    packsStatus: () => {
      void packs.ensure()
      return resourcePacksStatus(packs)
    },
    PacksNotice: props => (
      <VanillaPacksNotice
        variant="sidebar"
        state={packs.state()}
        canDownload={packs.canDownload()}
        purpose={props.purpose}
        onRequest={() => void packs.request()}
        onRefresh={() => void packs.refresh()}
        onSettings={options.openSettings}
      />
    )
  }
}
