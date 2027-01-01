import { createEffect, createSignal } from 'solid-js'
import { classes, MediaThumb } from '@salplabs/ui'
import type { FeatureBase } from '~/project/featurePlanning'
import type { FeatureThumbnailImage } from '../featureStudioContracts'

/**
 * A base's thumbnail, else its kind's icon. A virtual CardGrid mounts only
 * cards near the viewport, so a card scrolled away is unmounted and its
 * pending thumbnail cancelled; a new `revision` asks again, keeping the old
 * image until the new one arrives. The session owns (and revokes) the URLs.
 */
export function FeatureThumb(props: {
  base: FeatureBase
  icon: string
  thumbnail?: (base: FeatureBase, signal: AbortSignal) => Promise<FeatureThumbnailImage | null>
  /** Changes when thumbnails were dropped, such as after a file they read changed. */
  revision?: string | number
  class?: string
  iconSize?: number
}) {
  /** The last thumbnail read: whose it is, and as of which revision. */
  const [loaded, setLoaded] = createSignal<{
    key: string
    revision: string | number | undefined
    image: FeatureThumbnailImage | null
  } | null>(null)
  const key = () => `${props.base.source}:${props.base.path}`
  /** Another base never shows this one's image. */
  const image = () => {
    const current = loaded()
    return current?.key === key() ? current.image : null
  }
  createEffect(
    () => {
      const current = loaded()
      const fresh = current?.key === key() && current.revision === props.revision
      const { base, revision, thumbnail } = props
      return !fresh && thumbnail ? { base, revision, thumbnail } : null
    },
    request => {
      if (!request) return
      const controller = new AbortController()
      const requested = `${request.base.source}:${request.base.path}`
      request.thumbnail(request.base, controller.signal).then(
        result => {
          if (!controller.signal.aborted)
            setLoaded({ key: requested, revision: request.revision, image: result })
        },
        () => {}
      )
      return () => controller.abort()
    }
  )
  return (
    <MediaThumb
      src={image()?.url}
      pixelated={image()?.pixelated}
      icon={props.icon}
      iconSize={props.iconSize}
      class={classes('size-full', props.class)}
    />
  )
}
