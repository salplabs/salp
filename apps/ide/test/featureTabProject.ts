import { setContext } from '@solidjs/signals'
import type { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { FeatureTabProjectKey, useFeatureTabProject } from '~/workbench/editor/featureTabProject'

export function installFeatureTabProject(
  documents: ReturnType<typeof useIdeWorkspace>,
  owner: () => object | null,
  revision = () => '1'
) {
  setContext(
    FeatureTabProjectKey,
    useFeatureTabProject({
      owner,
      revision,
      ready: () => true,
      indexError: () => null,
      files: () => {
        documents.resources.read()
        return documents.resources.documents().map(document => document.path)
      },
      importsState: () => 'ready',
      packRoots: () => ({}),
      isDirty: path => !!documents.resources.unsavedPaths[path],
      listGroups: async () => [],
      openFile: async path => documents.open({ path, content: '{}', preview: false }).tab.id
    })
  )
}
