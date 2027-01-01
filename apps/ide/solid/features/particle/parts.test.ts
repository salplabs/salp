import { expect, it } from 'vitest'
import { createParticleEditTab } from '../../../app/features/particle/particleContracts'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import { showSession } from '../../runtime/editor/sessionPane.fixture'
import type { DocumentStudioModel } from '../studio/documentStudio'
import { particleEditParts } from './parts'

it('shows an effect of the game without letting it be edited', () => {
  const isReadonly = (path: string) => {
    const tab = createParticleEditTab({ path })
    const session = { tab, resources: [], viewState: {} } as unknown as EditorSession
    const shown = showSession(particleEditParts, session)
    const { readonly } = shown.model<DocumentStudioModel<{ readonly: boolean }>>().props()
    shown.dispose()
    return readonly
  }
  expect(isReadonly('__vanilla__/stable/1.21.0/resource_pack/particles/flame.json')).toBe(true)
  expect(isReadonly('RP/particles/flame.json')).toBe(false)
})
