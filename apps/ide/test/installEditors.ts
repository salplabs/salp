import { beforeAll } from 'vitest'

/**
 * Importing every editor transforms most of the IDE. A cold module cache on a busy machine can
 * take longer than the 10s default hook timeout.
 */
const LOAD_TIMEOUT_MS = 60_000

// After each test file has installed its transport mocks. Most tests expect loaded editors.
beforeAll(async () => {
  const { installIdeEditors } = await import('../solid/features/editors')
  const catalog = installIdeEditors()
  await Promise.all(catalog.definitions.map(editor => catalog.ensure(editor.kind)))
}, LOAD_TIMEOUT_MS)
