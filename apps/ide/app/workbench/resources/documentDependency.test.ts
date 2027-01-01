import { expect, it } from 'vitest'
import { createDocumentResource } from './documentResource'

it('updates the native text snapshot immediately after commit and undo', async () => {
  const resource = createDocumentResource({
    identity: 'native-only',
    initialSource: '0',
    readValue: doc => Number(doc.text.toString())
  })
  try {
    await resource.flush()
    await expect(resource.commit('1')).resolves.toBe(true)
    expect(resource.snapshot()).toMatchObject({ source: '1', parsed: 1, dirty: true })
    await expect(resource.undo()).resolves.toBe(true)
    expect(resource.snapshot()).toMatchObject({ source: '0', parsed: 0, dirty: false })
  } finally {
    resource.dispose()
  }
})
