import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recoveryFixture } from '../../test/recoveryFixture'
import { createFeatureStudioTab } from '~/features/featureStudio/featureStudioTab'
import { createAgentReviewTab, createAgentTab } from '~/workbench/agent/agentContracts'
import { createDiffTab, type EditorTab } from '~/workbench/tabs/editorTabs'
import { openTabGroupView } from '~/workbench/tabs/savedTabViews'
import { createDialogueTab } from '~/features/dialogue/dialogueContracts'
import { createFlowTab } from '~/features/flow/flowContracts'
import { createJsonFormTab } from '~/features/json-form/jsonFormContracts'
import { createModelEditTab, createModelPreviewTab } from '~/features/model/modelContracts'
import {
  createParticleEditTab,
  createParticlePreviewTab
} from '~/features/particle/particleContracts'
import {
  createServerBlockPreviewTab,
  createServerEntityPreviewTab
} from '~/features/serverPreview/serverPreviewContracts'
import { createStructureTab } from '~/features/structure/structureContracts'
import { createTextureTab } from '~/features/texture/textureContracts'
import { createWorldTab } from '~/features/world/worldContracts'

type PathTab = EditorTab & { path: string }

/** One tab of every kind that shows a file, with what has to come back of it. */
const tabs: readonly { tab: () => PathTab; fields?: object; title: string }[] = [
  { tab: () => createFlowTab({ path: 'pack/a.json' }), title: 'Flow · a.json' },
  { tab: () => createDialogueTab({ path: 'pack/a.json' }), title: 'Dialogue Studio · a.json' },
  { tab: () => createJsonFormTab({ path: 'pack/a.json' }), title: 'Visual · a.json' },
  {
    tab: () => createStructureTab({ path: 'pack/a.mcstructure', mode: 'edit' }),
    fields: { mode: 'edit' },
    title: 'Edit · a.mcstructure'
  },
  {
    tab: () => createStructureTab({ path: 'pack/a.mcstructure' }),
    fields: { mode: 'preview' },
    title: 'Preview · a.mcstructure'
  },
  {
    tab: () => createWorldTab({ path: 'pack/world' }),
    title: 'World · world'
  },
  {
    tab: () => createTextureTab({ path: 'pack/a.png', textureSetPath: 'pack/a.texture_set.json' }),
    fields: { textureSetPath: 'pack/a.texture_set.json' },
    title: 'a.png'
  },
  {
    tab: () => createModelPreviewTab({ path: 'pack/a.geo.json', seedIdentifier: 'geometry.a' }),
    fields: { seedIdentifier: 'geometry.a' },
    title: 'a.geo.json'
  },
  {
    tab: () =>
      createModelEditTab({
        path: 'pack/a.geo.json',
        seedIdentifier: 'geometry.a',
        animationPath: 'pack/a.animation.json',
        initialTool: 'animate'
      }),
    fields: {
      seedIdentifier: 'geometry.a',
      animationPath: 'pack/a.animation.json',
      initialTool: 'animate'
    },
    title: 'a.geo.json'
  },
  { tab: () => createParticlePreviewTab({ path: 'pack/p.json' }), title: 'p.json' },
  { tab: () => createParticleEditTab({ path: 'pack/p.json' }), title: 'p.json' },
  { tab: () => createServerEntityPreviewTab({ path: 'pack/e.json' }), title: 'e.json' },
  { tab: () => createServerBlockPreviewTab({ path: 'pack/b.json' }), title: 'b.json' }
]

const secondaryPath = (tab: EditorTab) =>
  tab.kind === 'model-edit'
    ? tab.animationPath
    : tab.kind === 'image'
      ? tab.textureSetPath
      : undefined

beforeEach(() => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:new')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

async function opened(store?: ReturnType<typeof recoveryFixture>['store']) {
  const test = recoveryFixture(store)
  test.disk.set('pack/a.json', '{}').set('pack/a.png', new Uint8Array([1]))
  await test.recovery.open(test.project.projectNow()!)
  return test
}

it.each(tabs.map(entry => ({ ...entry, name: `${entry.tab().kind}, ${entry.title}` })))(
  'keeps a tab through a restart, a rename and a copy beside it: $name',
  async ({ tab: create, fields = {}, title }) => {
    const first = await opened()
    const restarted: Awaited<ReturnType<typeof opened>>[] = []
    try {
      const tab = Object.assign(create(), { preview: false })
      first.documents.openInBackground({ path: 'pack/a.json', content: '{}' })
      first.documents.openEditorTab(tab)
      const identity = first.documents.tabHost.identity(tab)
      expect(tab.title).toBe(title)
      await first.recovery.checkpoint()

      const next = await opened(first.store)
      restarted.push(next)
      const { documents } = next
      const [restored] = documents.groupStore.listTabs() as PathTab[]
      const kept = { kind: tab.kind, path: tab.path, title, preview: false, ...fields }
      expect(restored).toMatchObject({ ...kept, id: tab.id })
      expect(documents.tabHost.identity(restored!)).toBe(identity)
      expect(documents.groupStore.getActiveTab()).toBe(restored)
      expect(documents.tabHost.sourcePaths(restored!)).toEqual(
        [tab.path, secondaryPath(tab)].filter(Boolean)
      )

      // A view of the same file in another group has the same fields and is a tab of its own.
      const pane = documents.groupStore.getFocusedGroupId()
      const other = documents.createGroupBeside(pane, 'after')!
      const anchor = documents.open({ path: 'a.ts', content: 'const a = 1', preview: false }).tab
      const copyId = await openTabGroupView(
        {
          documents,
          project: next.initialProject,
          paneId: other,
          anchorTabId: anchor.id,
          isCurrent: () => true
        },
        restored!.id
      )
      const copy = documents.groupStore.getTab(copyId!)
      expect(copy).toMatchObject(kept)
      expect(copyId).not.toBe(tab.id)
      expect(documents.tabHost.identity(copy!)).toBe(identity)

      documents.remapPath('pack', 'moved')
      for (const shown of [restored!, copy as PathTab]) {
        expect(shown.path).toBe(tab.path.replace('pack/', 'moved/'))
        expect(shown.title).toBe(title)
        expect(secondaryPath(shown)).toBe(secondaryPath(tab)?.replace('pack/', 'moved/'))
        expect(documents.tabHost.identity(shown)).toBe(identity.replaceAll('pack/', 'moved/'))
      }
      documents.remapPath(restored!.path, 'moved/renamed.json')
      expect(restored!.title).toBe(title.replace(/[^ ]+$/, 'renamed.json'))
    } finally {
      for (const test of restarted) await test.close()
      await first.close()
    }
  }
)

it('keeps the tabs without a file, but not those that only belong to one window', async () => {
  const first = await opened()
  const next: Awaited<ReturnType<typeof opened>>[] = []
  try {
    const shown = [
      createAgentTab({ threadId: 'thread', title: 'Farm' }),
      createFeatureStudioTab(),
      createAgentReviewTab({ threadId: 'thread', file: 'pack/a.json' }),
      createDiffTab({ path: 'pack/a.json', patch: 'patch', staged: false, preview: false })
    ]
    for (const tab of shown) {
      first.documents.openEditorTab(Object.assign(tab, { preview: false }))
      first.documents.groupStore.pinTab(tab.id)
    }
    await first.recovery.checkpoint()
    next.push(await opened(first.store))
    expect(next[0]!.documents.groupStore.listTabs()).toMatchObject([
      { id: shown[0]!.id, kind: 'agent', threadId: 'thread', title: 'Farm', path: '' },
      { id: shown[1]!.id, kind: 'create-feature', title: 'Create Feature', path: '' }
    ])
  } finally {
    for (const test of next) await test.close()
    await first.close()
  }
})

it('leaves the path of a diff, because it belongs to the version in Git', async () => {
  const test = await opened()
  try {
    const diff = createDiffTab({ path: 'pack/a.json', patch: 'patch', staged: true })
    test.documents.openEditorTab(diff)
    test.documents.remapPath('pack', 'moved')
    expect(diff).toMatchObject({ path: 'pack/a.json', title: 'Diff · a.json' })
  } finally {
    await test.close()
  }
})
