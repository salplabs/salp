import { usePreferenceValues } from './preferences'

export function useAppPrefs() {
  const { fontSize: _fontSize, tabSize: _tabSize, ...prefs } = usePreferenceValues()
  return prefs
}
