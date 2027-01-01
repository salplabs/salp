import type { ParticlePreviewContext } from '~/shared/preview/previewContext'
import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/editor/ideTabs'

export interface IdeParticlePreviewTab extends IdeTabBase {
  kind: 'particle-preview'
  path: string
}

export interface IdeParticleEditTab extends IdeTabBase {
  kind: 'particle-edit'
  path: string
  /** The entity another studio opened this effect from; a new object each time. */
  testEntity?: ParticleOnEntity | null
}

/** An entity to test an effect on, attached where the entity fires it. */
export type ParticleOnEntity = { path: string; identifier: string; locator: string | null }

type ParticleTabInput = {
  id?: string
  path: string
  title?: string
  preview?: boolean
  testEntity?: ParticleOnEntity | null
}

export function createParticlePreviewTab(input: ParticleTabInput): IdeParticlePreviewTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'particle-preview',
    path: input.path,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}

export function createParticleEditTab(input: ParticleTabInput): IdeParticleEditTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'particle-edit',
    path: input.path,
    title: input.title ?? titleFromPath(input.path),
    preview: false,
    testEntity: input.testEntity ?? null
  }
}

declare module '@salplabs/ide-core' {
  interface ContributedFileOpenOptions {
    testEntity?: ParticleOnEntity | null
  }
}

declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    'particle-preview': IdeParticlePreviewTab
    'particle-edit': IdeParticleEditTab
  }
}

declare module '~/workbench/resources/editorServices' {
  interface EditorContexts {
    particle: ParticlePreviewContext
  }
}
