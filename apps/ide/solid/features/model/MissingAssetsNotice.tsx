import { Show } from 'solid-js'
import { ViewportNotice } from '@salplabs/ui'
import type { MissingModelAssets } from '../../../app/features/model/types'
import { lacksVanillaPacks, vanillaPacks } from '../../../app/shared/vanillaPacks'
import { VanillaPacksNotice } from '../../vanillaPacks/VanillaPacksNotice'

/** Any geometry may be vanilla's, as its names have no namespace. */
const vanillaMayHave = ({ clientEntity, geometries }: MissingModelAssets) =>
  geometries.length > 0 || !!clientEntity?.startsWith('minecraft:')

/** Names what keeps a model from being drawn, and offers the vanilla packs if they may have it. */
export function MissingAssetsNotice(props: { missing: MissingModelAssets | null }) {
  return (
    <Show when={props.missing}>
      {missing => (
        <>
          <ViewportNotice role="status" icon="triangle-alert" tone="warning">
            {missing().clientEntity
              ? `No client entity for ${missing().clientEntity}`
              : `Missing geometry: ${missing().geometries.join(', ')}`}
          </ViewportNotice>
          <Show when={vanillaMayHave(missing()) && lacksVanillaPacks(vanillaPacks.state())}>
            <VanillaPacksNotice
              variant="viewport"
              state={vanillaPacks.state()}
              canDownload={vanillaPacks.canDownload()}
              purpose="to show vanilla models"
              onRequest={() => void vanillaPacks.request()}
              onRefresh={() => void vanillaPacks.refresh()}
            />
          </Show>
        </>
      )}
    </Show>
  )
}
