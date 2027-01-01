import { beforeAll } from 'vitest'
import type { EditorDefinition } from '~/workbench/editor/defineEditor'

const withParts = async (editor: EditorDefinition): Promise<EditorDefinition> =>
  editor.load ? { ...editor, load: undefined, parts: await editor.load() } : editor

/**
 * Importing every editor transforms most of the IDE. A cold module cache on a busy machine can
 * take longer than the 10s default hook timeout.
 */
const LOAD_TIMEOUT_MS = 60_000

// After each test file has installed its transport mocks. Every window gets editors that are loaded.
beforeAll(async () => {
  const { installIdeEditors } = await import('./editors')
  const { editors } = await import('~/features/editors')
  installIdeEditors(await Promise.all(editors.map(withParts)))
}, LOAD_TIMEOUT_MS)
