import { createIdeComposition } from '../app/features/composeIdeContributions'
import { installIdeComposition } from '../app/workbench/editor/ideComposition'
import { createWorkbenchHost } from './runtime/host'
import { mountWorkbenchSession } from './runtime/mount'
import { createShellOutlets, mountSolidShell } from './shell/mountShell'
import { createUiExtensions } from './extensions/createUiExtensions'
import type * as Dynamic from './loadWorkbench'

/**
 * The desktop build's `loadWorkbench`: the workbench graph linked into the
 * entry. WKWebView evaluates a dynamically imported graph of this size in
 * 270–290 ms from navigation to a visible shell and a statically linked one in
 * ~170 ms; the embedded bundle has no stale deploys to reload around.
 */
const workbench = {
  createIdeComposition,
  installIdeComposition,
  createWorkbenchHost,
  mountWorkbenchSession,
  createShellOutlets,
  createUiExtensions
}

export const loadWorkbench: typeof Dynamic.loadWorkbench = async () => workbench
export const loadShell: typeof Dynamic.loadShell = async () => ({ mountSolidShell })
