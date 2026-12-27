import { isProjectPathEqualOrUnder, normalizeProjectPath } from '@salpland/ide-runtime/browser'

/** Whether a project-relative path belongs to the configured behavior pack. */
export function isConfiguredBehaviorPackPath(path: string, behaviorPackRoot = 'BP'): boolean {
  return isProjectPathEqualOrUnder(
    normalizeProjectPath(path),
    normalizeProjectPath(behaviorPackRoot)
  )
}

/** A jigsaw structure's file name doubles as its identifier, which allows little else. */
export const JIGSAW_NAME = /^[a-z0-9_]+$/
