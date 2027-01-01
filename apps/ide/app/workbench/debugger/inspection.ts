import { errorMessage, type DebuggerSession } from './debuggerSession'
import { createValues } from './debuggerValues'
import { createWatches } from './watches'

export type Frame = {
  id: number
  name: string
  filename: string
  line: number
  column: number
  unmapped?: boolean
}
export type Variable = {
  name: string
  value: string
  type?: string
  variablesReference?: number
}
export type Scope = { name: string; reference: number; expensive?: boolean }
export type OpenFile = (
  path: string,
  line: number,
  column: number
) => string | undefined | Promise<string | undefined>

/** Where the script is paused: the call stack, and the variables and watches of one frame. */
export function createInspection(session: DebuggerSession, openFile: OpenFile) {
  const values = createValues({
    thread: 0,
    stopReason: '',
    frames: [] as Frame[],
    selectedFrame: null as Frame | null,
    sourcePath: null as string | null,
    scopes: [] as Scope[],
    /** The scopes and watches of the selected frame are being read. */
    inspecting: false,
    /** Changes with the frame and its scopes. References to variables are only valid until then. */
    inspectionVersion: 0,
    children: {} as Record<number, Variable[]>,
    /** Why the children of a reference couldn't be read, until they are asked for again. */
    childErrors: {} as Record<number, string>
  })
  const { now } = values
  /** Counts up when the script stops or goes on. What was read about the last pause is outdated. */
  let run = 0
  /** Counts up when another frame is selected. */
  let selection = 0
  /** The call stack of this pause isn't here yet, so the frames are of the last one. */
  let isStackPending = false

  const watches = createWatches({
    isPausedNow: () => session.values.now.status === 'paused',
    inFrame() {
      const frame = now.selectedFrame?.id
      return expression => evaluate(expression, frame, 'watch')
    }
  })

  function setFrame(patch: { selectedFrame?: Frame | null; scopes: Scope[] }) {
    values.set({
      ...patch,
      children: {},
      childErrors: {},
      inspectionVersion: now.inspectionVersion + 1
    })
  }

  function beginRun(): number {
    watches.cancel()
    return ++run
  }

  /** Returns whether `epoch`, the pause and the selected frame are still the same. */
  function captureSelection(epoch: number) {
    const captured = { run, selection }
    return () =>
      session.isCurrent(epoch) && captured.run === run && captured.selection === selection
  }

  function clear() {
    selection++
    watches.clearResults()
    setFrame({ selectedFrame: null, scopes: [] })
    values.set({ inspecting: false, frames: [], sourcePath: null })
  }

  async function loadChildren(reference: number) {
    if (!reference || now.children[reference]) return
    const isCurrent = captureSelection(session.epoch())
    const { [reference]: failed, ...childErrors } = now.childErrors
    if (failed !== undefined) values.set({ childErrors })
    try {
      const result = (await session.command('variables', {
        variablesReference: reference
      })) as Variable[]
      if (isCurrent()) values.set({ children: { ...now.children, [reference]: result ?? [] } })
    } catch (cause) {
      if (isCurrent())
        values.set({ childErrors: { ...now.childErrors, [reference]: errorMessage(cause) } })
      throw cause
    }
  }

  async function evaluate(
    expression: string,
    frameId = now.selectedFrame?.id,
    purpose: 'repl' | 'watch' | 'hover' = 'repl'
  ) {
    const result = (await session.command('evaluate', {
      expression,
      frameId,
      context: purpose
    })) as { result?: string; type?: string; variablesReference?: number }
    return {
      value: String(result?.result ?? ''),
      type: result?.type,
      reference: result?.variablesReference || undefined
    }
  }

  async function selectFrame(frame: Frame, open = true) {
    selection++
    const isCurrent = captureSelection(session.epoch())
    watches.clearResults()
    setFrame({ selectedFrame: frame, scopes: [] })
    values.set({ inspecting: true, ...(open ? { sourcePath: null } : {}) })
    try {
      await inspect(frame, open, isCurrent)
      // Someone may have changed the watches meanwhile.
      await watches.settled()
    } finally {
      // After a rejected step, `resume` inspects the frame again.
      if (isCurrent()) values.set({ inspecting: false })
    }
  }

  async function inspect(frame: Frame, open: boolean, isCurrent: () => boolean) {
    const epoch = session.epoch()
    if (open && !frame.unmapped) {
      let path: string | undefined
      try {
        path = await openFile(frame.filename, frame.line, frame.column || 1)
      } catch (cause) {
        // Its variables can be read without the file. Why a step was refused matters more.
        if (!session.values.now.error) session.fail(epoch, cause)
      }
      if (!isCurrent()) return
      values.set({ sourcePath: path ?? null })
    }
    const scopes = (await session.command('scopes', { frameId: frame.id })) as Scope[] | null
    if (!isCurrent()) return
    setFrame({ scopes: scopes ?? [] })
    const first = now.scopes.find(scope => !scope.expensive)
    await Promise.all([first ? loadChildren(first.reference) : null, watches.refresh()])
  }

  async function readStack(epoch: number) {
    const current = beginRun()
    isStackPending = true
    try {
      const frames = ((await session.command('stackTrace', { threadId: now.thread })) ??
        []) as Frame[]
      if (!session.isCurrent(epoch) || current !== run || session.values.now.status !== 'paused')
        return
      isStackPending = false
      values.set({ frames })
      // Prefer the first frame with authored source so stepping through library code still lands somewhere useful.
      const frame = frames.find(frame => !frame.unmapped) ?? frames[0]
      if (frame) await selectFrame(frame)
      else clear()
    } catch (error) {
      if (session.isCurrent(epoch) && current === run && isStackPending) clear()
      session.fail(epoch, error)
    }
  }

  return {
    values,
    watches,
    evaluate,
    loadChildren,
    selectFrame,
    clear,
    /** Forgets the pause of a session that ended. */
    reset() {
      beginRun()
      clear()
      values.set({ stopReason: '' })
    },
    /** The script goes on, or is about to. Returns whether that is still the last change. */
    leavePause() {
      const current = beginRun()
      return () => current === run
    },
    /** The script stopped, and waits for the user. */
    async pausedAt(thread: number, stopReason: string, epoch: number) {
      values.set({ thread, stopReason })
      await readStack(epoch)
    },
    /** The script didn't go on. Reads again what was dropped about this pause. */
    resume(epoch: number) {
      if (isStackPending) void readStack(epoch)
      else if (now.selectedFrame)
        void selectFrame(now.selectedFrame, now.sourcePath === null).catch(() => {})
    }
  }
}

export type Inspection = ReturnType<typeof createInspection>
