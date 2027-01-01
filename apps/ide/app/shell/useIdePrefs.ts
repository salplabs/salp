import { usePreferenceValues } from '~/utils/idePreferences'

export function useIdePrefs() {
  const { fontSize: _fontSize, tabSize: _tabSize, ...prefs } = usePreferenceValues()
  return prefs
}
