import { createMemo, createSignal } from '@solidjs/signals'
import { createBiomeTintPreview } from '~/features/biome/biomeTintPreview'
import { isBiomeTintAlbedoPath } from '~/features/biome/model/biomeTint'
import { textureCreateTargetForPath } from '~/workbench/creation/textureCreateTarget'
import { isTgaPath } from '~/shared/image/imageCodec'
import { modelPreviewSeedKindForPath } from '../../modelKinds'
import type { PreviewSubject } from './subject'
import type { ViewerHandle, PreviewHost } from './types'

/** The biome color the model is tinted with. */
export function createPreviewTint(
  { props, runtime, viewerSession }: PreviewHost,
  { subject: { selectedTexture, tintedPath, blockContext } }: { subject: PreviewSubject }
) {
  const biomePreview = createBiomeTintPreview({
    preferences: runtime.biomeTint(
      () => props.context,
      () => tintedPath()
    ),
    loaded: () => applyViewerBiomeTint(),
    fallback: () => applyViewerBiomeTint()
  })
  const {
    biomeTints,
    biomeTintEnabled,
    biomeTintLayerSelection,
    biomeTintUsages,
    selectedBiomeTint,
    effectiveBiomeTintCategory
  } = biomePreview
  const [biomeTintOpen, setBiomeTintOpen] = createSignal(false)
  const isBlockPreview = createMemo(() => {
    const kind = modelPreviewSeedKindForPath(props.path)
    return kind === 'block' || kind === 'geometry'
  })
  const canSimulateBiomeTint = createMemo(() => {
    const texture = selectedTexture() ?? props.textureOverride
    return Boolean(
      texture &&
      textureCreateTargetForPath(texture, 'file').mode === 'block' &&
      isBiomeTintAlbedoPath(texture)
    )
  })
  const showBiomeTintLayerControls = createMemo(() => isTgaPath(tintedPath()))
  const hasBiomePalette = createMemo(() => biomeTints().length > 0)
  const showBiomeTintControls = createMemo(
    () =>
      isBlockPreview() &&
      hasBiomePalette() &&
      (biomeTintUsages().length > 0 || canSimulateBiomeTint())
  )

  function applyViewerBiomeTint(instance: ViewerHandle | null = viewerSession.snapshot()) {
    const tint = biomeTintEnabled[0]() ? selectedBiomeTint() : null
    const category = tint
      ? biomeTintUsages().length > 0 ||
        Object.keys(blockContext()?.materialTintMethods ?? {}).length > 0
        ? tint.category
        : effectiveBiomeTintCategory()
      : null
    const layers = showBiomeTintLayerControls()
      ? biomeTintLayerSelection[0]()
      : { normal: true, colorable: true }
    instance?.setBiomeTint?.(
      tint ? [tint.color.r / 255, tint.color.g / 255, tint.color.b / 255] : null,
      category,
      layers
    )
  }
  return {
    ...biomePreview,
    biomeTintOpen,
    setBiomeTintOpen,
    showBiomeTintLayerControls,
    showBiomeTintControls,
    applyViewerBiomeTint
  }
}
export type PreviewTint = ReturnType<typeof createPreviewTint>
