import type { OutputTab } from '~/workbench/output/bottomPanels'
import { buildTab } from '~/builds/ui/buildTab'
import { problemsTab } from '~/workbench/problems/ui/problemsTab'
import { terminalTab } from '~/workbench/terminal/ui/terminalTab'
import { languageTab } from '~/language/ui/languageTab'
import { debuggerTab } from '~/workbench/debugger/ui/debuggerTab'
import { performanceTab } from '~/workbench/debugger/ui/performanceTab'
import { serverTab } from '~/minecraft/ui/serverTab'

export const outputTabs: readonly OutputTab[] = [
  buildTab,
  problemsTab,
  terminalTab,
  languageTab,
  debuggerTab,
  performanceTab,
  serverTab
]
