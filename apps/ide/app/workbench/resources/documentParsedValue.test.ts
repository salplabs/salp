import { createRoot } from '@solidjs/signals'
import { valueOf } from '@salplabs/json-source/tape'
import { afterEach, describe, expect, it } from 'vitest'
import { createDocumentResource } from './documentResource'

const owners: Array<() => void> = []
afterEach(() => owners.splice(0).forEach(dispose => dispose()))

type Health = { health: number }

const readers = {
  'its own parser': {
    readValue: (doc: Parameters<typeof valueOf>[0]) => JSON.parse(doc.text.toString()) as Health
  },
  'the shared tape': {
    readValue: (doc: Parameters<typeof valueOf>[0]) => valueOf(doc, doc) as Health
  }
}

describe.each(Object.entries(readers))('a document read with %s', (_, reader) => {
  /** The document as an editor of its text alone has it. */
  async function openAsText() {
    const resource = createRoot(dispose => {
      owners.push(dispose)
      return createDocumentResource<Health>({
        identity: 'document:json:bp/entities/pig.json',
        initialSource: '{"health": 1}',
        ...reader
      })
    })
    await resource.flush()
    resource.useParsed!(false)
    return resource
  }

  const writes: Record<string, (resource: Awaited<ReturnType<typeof openAsText>>) => unknown> = {
    'a restored draft': r => r.restoreDraft('{"health": 2}', '{"health": 1}', '{"health": 1}'),
    'a new text': r => r.commit('{"health": 2}', { allowInvalid: true }),
    'an edit': r => r.edit(({ text }) => [{ from: 11, to: 12, insert: text.create('2') }])
  }

  it.each(Object.entries(writes))('has the value of %s when a studio opens', async (_, write) => {
    const resource = await openAsText()
    await write(resource)
    resource.useParsed!(true)
    await resource.flush()
    expect(resource.snapshot()).toMatchObject({
      source: '{"health": 2}',
      parsed: { health: 2 },
      loading: false,
      sourceError: null
    })
  })

  it.each(Object.entries(writes))(
    'reads the current value of %s inside an edit',
    async (_, write) => {
      const resource = await openAsText()
      await write(resource)
      const seen: unknown[] = []
      await resource.edit((_, value) => {
        seen.push(value())
        return null
      })
      expect(seen).toEqual([{ health: 2 }])
    }
  )

  it('says that a restored draft is broken when a studio opens', async () => {
    const resource = await openAsText()
    await resource.restoreDraft('{"health": ', '{"health": 1}', '{"health": 1}')
    resource.useParsed!(true)
    await resource.flush()
    expect(resource.snapshot()).toMatchObject({ parsed: null, loading: false })
    expect(resource.snapshot().sourceError).toBeTruthy()
  })
})
