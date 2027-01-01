import type { EditorDefinition } from '~/workbench/editor/defineEditor'
import { EditorCatalog, installEditors } from '~/workbench/editor/editorCatalog'
import type { ContributedEditorTabs, IdeTab } from '~/workbench/tabs/ideTabs'
import { agentEditor, agentReviewEditor } from '~/workbench/agent/ui/definition'
import { textEditor } from '~/workbench/editor/ui/definition'
import { extensionEditor } from '~/extensions/ui/definition'
import { featureStudioEditor } from '~/features/featureStudio/ui/definition'
import { audioEditor } from '~/features/audio/ui/definition'
import { dialogueEditor } from '~/features/dialogue/ui/definition'
import { diffEditor } from '~/features/diff/ui/definition'
import { flowEditor } from '~/features/flow/ui/definition'
import { jsonFormEditor } from '~/features/json-form/ui/definition'
import { modelEditEditor, modelPreviewEditor } from '~/features/model/ui/definition'
import { particleEditEditor, particlePreviewEditor } from '~/features/particle/ui/definition'
import { serverBlockEditor, serverEntityEditor } from '~/features/serverPreview/ui/definition'
import { structureEditor } from '~/features/structure/ui/definition'
import { textureEditor } from '~/features/texture/ui/definition'
import { worldEditor } from '~/features/world/ui/definition'

/** One for every kind of tab, so a tab that no editor can show doesn't compile. */
type Editors = {
  [Kind in 'file' | 'audio' | 'diff']: EditorDefinition<Extract<IdeTab, { kind: Kind }>>
} & {
  [Kind in keyof ContributedEditorTabs]: EditorDefinition<NonNullable<ContributedEditorTabs[Kind]>>
}

const byKind: Editors = {
  file: textEditor,
  audio: audioEditor,
  diff: diffEditor,
  agent: agentEditor,
  'agent-review': agentReviewEditor,
  'create-feature': featureStudioEditor,
  'extension-view': extensionEditor,
  'json-form': jsonFormEditor,
  flow: flowEditor,
  structure: structureEditor,
  world: worldEditor,
  image: textureEditor,
  'model-preview': modelPreviewEditor,
  'model-edit': modelEditEditor,
  'particle-preview': particlePreviewEditor,
  'particle-edit': particleEditEditor,
  'server-entity-preview': serverEntityEditor,
  'server-block-preview': serverBlockEditor,
  dialogue: dialogueEditor
}

/** All editors. "Open with" offers them in this order, and the first that takes a file opens it. */
export const editors: readonly EditorDefinition[] = Object.values(byKind)

export const installIdeEditors = () => installEditors(new EditorCatalog(editors))
