export type BottomPanelDescriptor = {
  id: string
  label: string
  icon?: string
  available?: boolean
  /** Count shown on the tab (problems, terminals…). */
  badge?: number
  badgeColor?: 'error' | 'warning' | 'neutral' | 'primary'
  /** Activity indicator on the tab (running build, failed build…). */
  status?: 'busy' | 'error' | 'warning' | 'success' | null
}

export function availableBottomPanels(
  descriptors: readonly BottomPanelDescriptor[]
): BottomPanelDescriptor[] {
  return descriptors.filter(descriptor => descriptor.available !== false)
}

export function resolveBottomPanelTab(
  descriptors: readonly BottomPanelDescriptor[],
  preferred: string | null | undefined
): string | null {
  const available = availableBottomPanels(descriptors)
  if (preferred && available.some(descriptor => descriptor.id === preferred)) {
    return preferred
  }
  return available[0]?.id ?? null
}
