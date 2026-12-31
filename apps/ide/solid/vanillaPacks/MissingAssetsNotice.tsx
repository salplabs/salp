import type { JSX } from '@solidjs/web'
import { Show } from 'solid-js'
import { ViewportNotice } from '@salplabs/ui'
import {
  missingAssetsText,
  vanillaMayHave,
  type MissingAsset
} from '../../app/shared/preview/missingAssets'
import { lacksVanillaPacks, vanillaPacks } from '../../app/shared/vanillaPacks'
import { VanillaPacksNotice } from './VanillaPacksNotice'

/**
 * Names what a preview could not find, and offers the vanilla packs if they
 * may have it. Every preview shows this one; it renders nothing while nothing
 * is missing.
 */
export function MissingAssetsNotice(props: {
  missing: readonly MissingAsset[]
  /** The view lives off vanilla's files, so it offers the packs whatever is missing. */
  needsVanilla?: boolean
  /** What to do about it here, such as choosing another texture. */
  actions?: JSX.Element
}) {
  const offersVanilla = () =>
    (props.needsVanilla || props.missing.some(vanillaMayHave)) &&
    lacksVanillaPacks(vanillaPacks.state())
  return (
    <>
      <Show when={props.missing.length}>
        <ViewportNotice role="status" icon="triangle-alert" tone="warning" actions={props.actions}>
          <span class="break-words">{missingAssetsText(props.missing)}</span>
        </ViewportNotice>
      </Show>
      <Show when={offersVanilla()}>
        <VanillaPacksNotice
          variant="viewport"
          state={vanillaPacks.state()}
          canDownload={vanillaPacks.canDownload()}
          onRequest={() => void vanillaPacks.request()}
          onRefresh={() => void vanillaPacks.refresh()}
        />
      </Show>
    </>
  )
}
