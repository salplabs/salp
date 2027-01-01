import { Cell } from '~/shared/cell'

/** Threads something applies to right now. */
export class IdSet extends Cell<ReadonlySet<string>> {
  constructor() {
    super(new Set())
  }
  hasNow(id: string): boolean {
    return this.now.has(id)
  }
  add(id: string): void {
    if (!this.hasNow(id)) this.set(new Set([...this.now, id]))
  }
  delete(id: string): void {
    if (this.hasNow(id)) this.set(new Set([...this.now].filter(entry => entry !== id)))
  }
  clear(): void {
    if (this.now.size) this.set(new Set())
  }
}
