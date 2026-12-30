/** A `MessageChannel` that delivers in a microtask, so tests may stop the clock. */
export class TestMessageChannel {
  readonly port1 = new TestPort()
  readonly port2 = new TestPort()

  constructor() {
    this.port1.peer = this.port2
    this.port2.peer = this.port1
  }
}

export class TestPort {
  peer: TestPort | null = null
  /** What this end has sent. */
  readonly sent: unknown[] = []
  onmessageerror: (() => void) | null = null
  #onmessage: ((event: MessageEvent) => void) | null = null
  #early: unknown[] = []

  set onmessage(handler: ((event: MessageEvent) => void) | null) {
    this.#onmessage = handler
    for (const data of this.#early.splice(0)) this.#deliver(data)
  }

  postMessage(message: unknown, transfer: Transferable[] = []): void {
    this.sent.push(message)
    const data = structuredClone(message, { transfer })
    const { peer } = this
    queueMicrotask(() => {
      if (peer && this.peer === peer) peer.#deliver(data)
    })
  }

  close(): void {
    if (this.peer) this.peer.peer = null
    this.peer = null
  }

  #deliver(data: unknown): void {
    if (this.#onmessage) this.#onmessage({ data } as MessageEvent)
    else this.#early.push(data)
  }
}
