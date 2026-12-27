import { createGenerationGate } from '@salpland/task-queue'

/**
 * Explicit generation bumps for build-session invalidation.
 * Gates stay private; callers only bump and ask whether a token is current.
 */
type BuildSessionControl = {
  bumpSession(): number
  bumpWatch(): number
  bumpMode(): number
  sessionGeneration(): number
  isSessionCurrent(token: number): boolean
  isWatchCurrent(token: number): boolean
  isModeCurrent(token: number): boolean
  dispose(): void
}

export function createBuildSessionControl(): BuildSessionControl {
  const session = createGenerationGate()
  const watch = createGenerationGate()
  const mode = createGenerationGate()
  return {
    bumpSession: () => session.bump(),
    bumpWatch: () => watch.bump(),
    bumpMode: () => mode.bump(),
    sessionGeneration: () => session.generation,
    isSessionCurrent: token => session.isCurrent(token),
    isWatchCurrent: token => watch.isCurrent(token),
    isModeCurrent: token => mode.isCurrent(token),
    dispose() {
      session.dispose()
      watch.dispose()
      mode.dispose()
    }
  }
}
