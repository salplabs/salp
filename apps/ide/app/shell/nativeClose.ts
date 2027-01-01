/** Save/discard decisions and draining finish before the native process exits. */
export function createNativeCloseHandler(ports: {
  flush(): Promise<void>
  confirm(quit: () => Promise<boolean>): Promise<boolean>
  /** Hides the window once quitting is confirmed; shows it again if draining fails. */
  setVisible(visible: boolean): Promise<void>
  close(): Promise<void>
  reply(allowExit: boolean): Promise<void>
  reportError(error: unknown): void
}) {
  let pendingDecision: Promise<boolean> | null = null
  return function requestClose(): Promise<void> {
    if (!pendingDecision) {
      const decision = (async () => {
        let allowExit = false
        let hidden = false
        try {
          await ports.flush()
          allowExit = await ports.confirm(async () => {
            // The window goes away at once; draining continues behind it.
            await ports.setVisible(false).catch(() => undefined)
            hidden = true
            await ports.close()
            return true
          })
        } catch (error) {
          if (hidden) await ports.setVisible(true).catch(() => undefined)
          ports.reportError(error)
        }
        return allowExit
      })()
      pendingDecision = decision
      void decision.finally(() => {
        if (pendingDecision === decision) pendingDecision = null
      })
    }
    // Each native request needs an acknowledgement, even when it shares the
    // decision with another request. Otherwise a second IPC can remain pending.
    return pendingDecision.then(async allowExit => {
      try {
        await ports.reply(allowExit)
      } catch (error) {
        ports.reportError(error)
      }
    })
  }
}
