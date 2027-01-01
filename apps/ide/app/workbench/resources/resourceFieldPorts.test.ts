import { readTextDocument } from '~/workbench/editor/sourceText'
import { createEffect } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import { createBinaryResource } from './binaryResource'
import { createDocumentResource } from './documentResource'
import { createResourceCollection } from './resourceCollection'
import { createPreviewResource, createReadonlyResource } from './previewResource'

it('notifies native field observers for actual value changes while preserving unrelated status publications', async () => {
  const owner = createLifetime()
  const { document, binary, collection } = owner.run(() => ({
    document: createDocumentResource({
      identity: 'field-source',
      initialSource: 'zero',
      readValue: readTextDocument
    }),
    binary: createBinaryResource({
      identity: 'field-bytes',
      clone: (value: number) => value,
      decode: bytes => bytes[0]!,
      encode: value => new Uint8Array([value])
    }),
    collection: createResourceCollection<object>(
      'field-collection',
      () => [],
      () => {}
    )
  }))
  try {
    await document.flush()
    await binary.load(new Uint8Array([1]))
    const initial = { key: 'one' }
    collection.setValue(initial)
    await whenSettled()
    const initialRevision = document.snapshot().revision
    const sources: string[] = []
    const values: Array<number | null> = []
    const collectionValues: Array<object | null> = []
    const revisions: number[] = []
    owner.run(() => {
      createEffect(
        () => document.source.value,
        value => {
          sources.push(value)
        }
      )
      createEffect(
        () => binary.value.value,
        value => {
          values.push(value)
        }
      )
      createEffect(
        () => collection.value.value,
        value => {
          collectionValues.push(value)
        }
      )
      createEffect(
        () => document.revision.value,
        value => {
          revisions.push(value)
        }
      )
    })
    await whenSettled()
    document.setEditError('status-only document error')
    binary.setError('status-only binary error')
    collection.setValue(initial) // Revision changes; value identity does not.
    await whenSettled()
    expect(sources).toEqual(['zero'])
    expect(values).toEqual([1])
    expect(collectionValues).toEqual([initial])
    expect(revisions).toEqual([initialRevision])
    expect(document.error.value).toBe('status-only document error')
    expect(binary.error.value).toBe('status-only binary error')
    expect(collection.revision.value).toBe(2)
    await document.commit('one')
    await binary.commit(2)
    const next = { key: 'two' }
    collection.setValue(next)
    await whenSettled()
    expect(sources).toEqual(['zero', 'one'])
    expect(values).toEqual([1, 2])
    expect(collectionValues).toEqual([initial, next])
    expect(revisions).toEqual([initialRevision, initialRevision + 1])
  } finally {
    owner.dispose()
  }
})

it.each(['readonly', 'preview'] as const)(
  'retains the %s value through loading and error publications',
  async kind => {
    const owner = createLifetime()
    const initial = { url: 'blob:initial' },
      next = { url: 'blob:replacement' }
    const dispose = vi.fn()
    const resource = owner.run(() =>
      kind === 'readonly'
        ? createReadonlyResource({
            identity: 'readonly-fields',
            loader: async () => initial,
            disposeValue: dispose
          })
        : createPreviewResource('preview-fields', dispose)
    )
    try {
      if (resource.kind === 'preview') resource.attach(initial, resource.begin())
      await vi.waitFor(() => expect(resource.snapshot().value).toBe(initial))
      const values: Array<typeof initial | null> = []
      owner.run(() =>
        createEffect(
          () => resource.value.value,
          value => {
            values.push(value)
          }
        )
      )
      await whenSettled()
      let resolve!: (value: typeof initial) => void
      const loader = () =>
        new Promise<typeof initial>(ready => {
          resolve = ready
        })
      const pending = resource.kind === 'readonly' ? resource.load(loader) : resource.run(loader)
      await vi.waitFor(() => expect(resource.loading.value).toBe(true))
      expect(values).toEqual([initial])
      resolve(initial)
      await pending
      await whenSettled()
      expect(values).toEqual([initial])
      const fail = async () => {
        throw new Error('temporary texture decode failure')
      }
      await (resource.kind === 'readonly' ? resource.load(fail) : resource.run(fail))
      await whenSettled()
      expect(resource.error.value).toBe('temporary texture decode failure')
      expect(values).toEqual([initial])
      await (resource.kind === 'readonly'
        ? resource.load(async () => next)
        : resource.run(async () => next))
      await whenSettled()
      expect(values).toEqual([initial, next])
    } finally {
      owner.dispose()
    }
    expect(dispose).toHaveBeenCalledTimes(2)
  }
)
