import { createEffect } from '@solidjs/signals'
import { describe, expect, it } from 'vitest'
import { createLifetime } from '../app/runtime/owner'
import { whenSettled } from '../app/runtime/settled'

export type ResourceOwnershipFixture = {
  resource: object
  read(): number
  content(): unknown
  error(): string | null
  setStatus(message: string): void
  edit(value: number): Promise<boolean>
  save(): Promise<boolean>
  undo(): Promise<boolean>
  redo(): Promise<boolean>
  retire(): Promise<void>
  writes: number[]
  openPane(): { resource: object; dispose(): void }
  dispose(): void
}

/** Common ownership rules exercised through real document/binary/collection owners. */
export function resourceOwnershipContract(
  name: string,
  create: () => Promise<ResourceOwnershipFixture>
) {
  describe(name, () => {
    it('shares a canonical resource across panes and survives disposal of the original presentation', async () => {
      const f = await create(),
        first = f.openPane(),
        second = f.openPane()
      try {
        expect(first.resource).toBe(f.resource)
        expect(second.resource).toBe(f.resource)
        first.dispose()
        await expect(f.edit(1)).resolves.toBe(true)
        expect(f.read()).toBe(1)
        await expect(f.undo()).resolves.toBe(true)
        expect(f.read()).toBe(0)
        await expect(f.redo()).resolves.toBe(true)
        expect(f.read()).toBe(1)
      } finally {
        first.dispose()
        second.dispose()
        f.dispose()
      }
    })

    it('orders consecutive commands, immediate Save and Undo without waiting for UI settlement', async () => {
      const f = await create(),
        pane = f.openPane()
      try {
        const first = f.edit(1),
          second = f.edit(2),
          saving = f.save()
        pane.dispose()
        expect(await first).toBe(true)
        expect(await second).toBe(true)
        expect(await saving).toBe(true)
        expect(f.writes).toEqual([2])
        expect(f.read()).toBe(2)
        expect(await f.undo()).toBe(true)
        expect(f.read()).toBe(1)
        expect(await f.undo()).toBe(true)
        expect(f.read()).toBe(0)
      } finally {
        pane.dispose()
        f.dispose()
      }
    })

    it('publishes status without invalidating the source/value field', async () => {
      const f = await create(),
        owner = createLifetime(null)
      const values: unknown[] = []
      try {
        owner.run(() =>
          createEffect(f.content, value => {
            values.push(value)
          })
        )
        await whenSettled()
        f.setStatus('temporary persistence failure')
        await whenSettled()
        expect(f.error()).toBe('temporary persistence failure')
        expect(values).toHaveLength(1)
      } finally {
        owner.dispose()
        f.dispose()
      }
    })

    it('rejects commands captured by a retired resource without late persistence', async () => {
      const f = await create()
      try {
        await f.retire()
        await expect(f.edit(3)).resolves.toBe(false)
        await expect(f.save()).resolves.toBe(false)
        expect(f.writes).toEqual([])
      } finally {
        f.dispose()
      }
    })
  })
}
