import { createSignal } from '@solidjs/signals'

/** A value that commands read as it is now, and components as of their last update. */
export class Cell<T> {
  private readonly read: () => T
  private readonly publish: (next: () => T) => unknown

  constructor(public now: T) {
    const [read, publish] = createSignal<{ value: T }>({ value: now }, { ownedWrite: true })
    this.read = () => read().value
    this.publish = next => publish({ value: next() })
  }

  /** Components that read this run again when it changes. */
  get value(): T {
    return this.read()
  }

  set(value: T): void {
    if (Object.is(value, this.now)) return
    this.now = value
    this.publish(() => value)
    this.onChange?.(value)
  }

  /** Runs right away with every change, for the one who owns the pane. */
  onChange: ((value: T) => void) | undefined
}
