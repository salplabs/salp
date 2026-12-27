import { createFlowSelection, type Dependencies as SelectionDependencies } from './selection'
import { createFlowViewport, type Dependencies as ViewportDependencies } from './viewport'
import { createFlowGestures, type Dependencies as GesturesDependencies } from './gestures'
import {
  createFlowPropertyEdits,
  type Dependencies as PropertyEditsDependencies
} from './propertyEdits'
import {
  createFlowGroupDialogs,
  type Dependencies as GroupDialogsDependencies
} from './groupDialogs'
import { createFlowEvents, type Dependencies as EventsDependencies } from './events'
import { createFlowClipboard, type Dependencies as ClipboardDependencies } from './clipboard'
import { createFlowQuickAdd, type Dependencies as QuickAddDependencies } from './quickAdd'

type FlowCommandDependencies = SelectionDependencies &
  ViewportDependencies &
  GesturesDependencies &
  PropertyEditsDependencies &
  GroupDialogsDependencies &
  EventsDependencies &
  ClipboardDependencies &
  QuickAddDependencies
/** Compose one command set; each group owns a coherent interaction. */
export function createFlowCommands(deps: FlowCommandDependencies) {
  return {
    ...createFlowSelection(deps),
    ...createFlowViewport(deps),
    ...createFlowGestures(deps),
    ...createFlowPropertyEdits(deps),
    ...createFlowGroupDialogs(deps),
    ...createFlowEvents(deps),
    ...createFlowClipboard(deps),
    ...createFlowQuickAdd(deps)
  }
}
