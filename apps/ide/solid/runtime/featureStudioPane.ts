import { getContext } from '@solidjs/signals'
import type { PaneContent, SessionPane } from '~/workbench/editor/paneInput'
import { FeatureStudioKey, type FeatureStudioModel } from './featureStudio'

export type FeatureStudioPaneModel = {
  studio: FeatureStudioModel
  /** The tab's focus and unsaved draft. Returns the disconnect. */
  connect: SessionPane['connect']
}

/** The pane of the Create Feature tab. It uses the shared model of the session. */
export function featureStudioPane({ connect }: SessionPane): PaneContent<FeatureStudioPaneModel> {
  const studio = getContext(FeatureStudioKey)
  return {
    isReady: () => !!studio,
    open: () => ({ studio: studio!, connect })
  }
}
