import type { FeatureViewPresentation } from '@salplabs/protocol'
import { detectRuntimeKind } from './runtimeKind'

export type { FeatureViewPresentation } from '@salplabs/protocol'

export interface FeatureViewCatalog {
  fallback: FeatureViewPresentation
  roles: Record<string, Omit<FeatureViewPresentation, 'category'>>
  fileTypes: Partial<Record<string, FeatureViewPresentation>>
}

export type FeatureViewResolver = (kind: string, role?: string) => FeatureViewPresentation

export function createFeatureViewResolver({
  fallback: generic = fallback,
  roles: roleViews = roles,
  fileTypes
}: Pick<FeatureViewCatalog, 'fileTypes'> & Partial<FeatureViewCatalog>): FeatureViewResolver {
  return (kind, role) => ({
    ...generic,
    ...(Object.hasOwn(fileTypes, kind) ? fileTypes[kind] : undefined),
    ...(role && Object.hasOwn(roleViews, role) ? roleViews[role] : undefined)
  })
}

const fallback: FeatureViewPresentation = {
  category: 'Files',
  group: 'file',
  label: 'File',
  folderLabel: 'Files',
  showFileName: true
}
const roles = {
  imported: {
    group: 'imported',
    label: 'Imported',
    folderLabel: 'Imported Files',
    showFileName: true
  }
}

export const resolveFeatureView = createFeatureViewResolver({ fileTypes: {} })

let featureView: Promise<FeatureViewResolver> | undefined

/** Load the bundled metadata only when the project needs feature groups. */
export function requestFeatureView(): Promise<FeatureViewResolver> {
  if (!featureView) {
    const request = { domain: 'language', request: { type: 'featureView' } } as const
    featureView = (async () => {
      const result =
        detectRuntimeKind() === 'tauri'
          ? await (await import('./tauriServiceTransport')).tauriServiceRequest(request)
          : await (await import('./languageOps')).languageService().request(request)
      return createFeatureViewResolver({ fileTypes: result.fileTypes })
    })()
    featureView.catch(() => {
      featureView = undefined
    })
  }
  return featureView
}
