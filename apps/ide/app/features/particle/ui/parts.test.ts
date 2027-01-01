import { expect, it } from 'vitest'
import { createParticleEditTab } from '../particleContracts'
import type { EditorSession } from '../../../workbench/editor/editorDefinitions'
import { showSession } from '../../../../solid/runtime/editor/pane.fixture'
import type { DocumentStudioModel } from '../../studio/ui/documentStudio'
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
