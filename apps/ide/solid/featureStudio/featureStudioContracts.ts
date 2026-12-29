import type { FeatureSource } from '~/shared/featurePlanning'

/** A resource a setting can name, such as a loot table, as the setting writes it. */
export type FeatureResourceOption = { value: string; source: FeatureSource }

/** A thumbnail as something an `<img>` shows; the session owns and revokes the URL. */
export type FeatureThumbnailImage = { url: string; pixelated: boolean }
