import type { Component } from 'solid-js'
import type { PanelHost } from './panelHost'
import type { ScriptDebugger } from '~/workbench/debugger/scriptDebugger'
import type { useProjectDiagnostics } from '~/language/useProjectDiagnostics'
import type { useTerminalSessions } from '~/workbench/terminal/useTerminalSessions'
import { outputTabs } from '~/session/workbench/outputTabs'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'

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

export function availableBottomPanels<T extends BottomPanelDescriptor>(
  descriptors: readonly T[]
): T[] {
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

export type OutputTab = {
  id: string
  label: string
  icon: string
  scope: 'always' | 'project' | 'desktop' | 'native'
  load(): Promise<{ default: Component }>
  activity?(sources: {
    host: PanelHost
    counts: ReturnType<typeof useProjectDiagnostics>['counts']
    debugger: ScriptDebugger | null
  }): Pick<BottomPanelDescriptor, 'status' | 'badge' | 'badgeColor'>
  select?(terminal: Pick<ReturnType<typeof useTerminalSessions>, 'ensureSession'>): void
}

export function outputDescriptors(workspace: {
  project(): Pick<OpenedProject, 'origin'> | null
  runtimeKind(): string
}) {
  const project = workspace.project()
  const desktop = workspace.runtimeKind() === 'tauri'
  const available = {
    always: true,
    project: !!project,
    desktop: desktop && !!project,
    native: desktop && project?.origin === 'native'
  }
  return outputTabs.map(tab => ({ ...tab, available: available[tab.scope] }))
}
