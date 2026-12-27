import { SerialQueue } from '@salpland/task-queue'
import { resourceHistory } from '@salpland/ide-core/workspace'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { commitDocumentTransaction } from '~/workbench/resources/resourceCollection'

type FlowEditingPorts<State, View = State> = {
  document(): DocumentResource<unknown> | null | undefined
  layout(): DocumentResource<unknown> | null | undefined
  layoutSource(state: State, source: string): string
  editable(): boolean
  capture(): State
  view(state: State): View
  restoreView(view: View): void
  restore(state: State): void
  prepareSource(source: string): Promise<void>
  settle(): Promise<unknown>
  committed(state: State): void
  conflict(): void
}

/** Canvas drafts stay local until a gesture stages source and layout together. */
export class FlowEditingSession<State, View = State> {
  private readonly queue = new SerialQueue({ defer: true })
  private readonly history = resourceHistory(() =>
    [this.ports.document(), this.ports.layout()].filter(
      (resource): resource is DocumentResource<unknown> => !!resource
    )
  )
  constructor(private readonly ports: FlowEditingPorts<State, View>) {}

  private owns(document: DocumentResource<unknown>): boolean {
    return this.ports.editable() && this.ports.document() === document
  }

  serialize<T>(work: () => Promise<T>): Promise<T> {
    return this.queue.enqueue(work)
  }

  async flush(): Promise<void> {
    await this.queue.flush()
  }

  recordLocal(before: State, after: State): Promise<boolean> {
    return this.queue.enqueue(() => this.stage(before, after))
  }

  private async stage(
    before: State,
    after: State,
    source?: { resource: DocumentResource<unknown>; before: string; source: string }
  ): Promise<boolean> {
    const document = this.ports.document()
    const layout = this.ports.layout()
    if (!document || !layout || !this.owns(document)) return false
    await layout.flushEdits()
    const layoutBefore = layout.snapshot().source
    const layoutAfter = this.ports.layoutSource(after, layoutBefore)
    const changes = [
      ...(source ? [source] : []),
      ...(layoutAfter !== layoutBefore
        ? [{ resource: layout, before: layoutBefore, source: layoutAfter }]
        : [])
    ]
    if (!changes.length) return false
    const transaction = document.createTransaction()
    transaction.rewrites.add(layout)
    const views = { undo: this.ports.view(before), redo: this.ports.view(after) }
    transaction.restore.add(async direction => {
      if (!this.owns(document)) return
      await this.ports.settle()
      this.ports.restoreView(views[direction])
    })
    const committed = await commitDocumentTransaction(changes, transaction, () =>
      this.owns(document)
    )
    if (committed) this.ports.committed(after)
    else this.ports.conflict()
    return committed
  }

  commit(
    edit: string | ((source: string) => string | null),
    before: State = this.ports.capture(),
    afterCommit?: () => void | Promise<void>
  ): Promise<boolean> {
    const document = this.ports.document()
    if (!document || !this.ports.editable()) return Promise.resolve(false)
    const requestedSource = document.snapshot().source
    return this.queue.enqueue(async () => {
      await document.flushEdits()
      if (!this.owns(document)) return false
      const sourceBefore = typeof edit === 'function' ? document.snapshot().source : requestedSource
      const next = typeof edit === 'function' ? edit(sourceBefore) : edit
      if (!next || next === sourceBefore) return false
      if (!this.owns(document) || document.snapshot().source !== sourceBefore) {
        this.ports.conflict()
        return false
      }
      await this.ports.prepareSource(next)
      await this.ports.settle()
      if (!this.owns(document)) return false
      await afterCommit?.()
      if (!this.owns(document)) return false
      const committed = await this.stage(before, this.ports.capture(), {
        resource: document,
        before: sourceBefore,
        source: next
      })
      if (!committed) {
        await this.ports.prepareSource(document.snapshot().source)
        this.ports.restore(before)
      }
      return committed
    })
  }

  get canUndo(): boolean {
    return this.ports.editable() && this.history.canUndo
  }

  get canRedo(): boolean {
    return this.ports.editable() && this.history.canRedo
  }

  undo(): Promise<boolean> {
    return this.replay('undo')
  }

  redo(): Promise<boolean> {
    return this.replay('redo')
  }

  private replay(direction: 'undo' | 'redo'): Promise<boolean> {
    return this.queue.enqueue(async () => {
      const document = this.ports.document()
      return document && this.owns(document)
        ? this.history.move(direction, () => this.owns(document))
        : false
    })
  }
}
