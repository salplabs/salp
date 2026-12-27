import { preferenceSnapshot, subscribePreferences, type PreferenceValues } from './idePreferences'

const LINE_HEIGHT: Record<PreferenceValues['editorLineHeight'], string> = {
  compact: '1.35',
  comfortable: '1.5',
  relaxed: '1.75'
}

/** Publishes presentation preferences as root tokens that components read without subscribing. */
function applyPreferenceTokens(values: Readonly<PreferenceValues>, root: HTMLElement) {
  const family = values.editorFontFamily.trim()
  if (family)
    root.style.setProperty(
      '--salp-editor-font-family',
      `${family}, var(--font-mono, ui-monospace, monospace)`
    )
  else root.style.removeProperty('--salp-editor-font-family')
  root.style.setProperty('--salp-editor-line-height', LINE_HEIGHT[values.editorLineHeight])
  if (values.motion === 'system') delete root.dataset.salpMotion
  else root.dataset.salpMotion = values.motion
}

/** Keeps root tokens current; returns the unsubscribe function. */
export function installPreferenceTokens(root = document.documentElement) {
  applyPreferenceTokens(preferenceSnapshot(), root)
  return subscribePreferences(values => applyPreferenceTokens(values, root))
}
