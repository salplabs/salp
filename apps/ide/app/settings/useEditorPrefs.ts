import { usePreferenceValues } from './preferences'

/** Settings and mounted editors observe the same preference refs. */
export function useEditorPrefs() {
  const { fontSize, tabSize } = usePreferenceValues()
  return { fontSize, tabSize }
}
