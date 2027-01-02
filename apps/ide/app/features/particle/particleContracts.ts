import type { ParticlePreviewContext } from '~/workbench/preview/previewContext'
import { createTabId, titleFromPath, type EditorTabBase } from '~/workbench/tabs/editorTabs'

export interface ParticlePreviewTab extends EditorTabBase {
  kind: 'particle-preview'
  path: string
}

export interface ParticleEditTab extends EditorTabBase {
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

export function createParticlePreviewTab(input: ParticleTabInput): ParticlePreviewTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'particle-preview',
    path: input.path,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}

export function createParticleEditTab(input: ParticleTabInput): ParticleEditTab {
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

declare module '~/workbench/tabs/editorTabs' {
  interface ContributedEditorTabs {
    'particle-preview': ParticlePreviewTab
    'particle-edit': ParticleEditTab
  }
}

declare module '~/workbench/resources/editorServices' {
  interface EditorContexts {
    particle: ParticlePreviewContext
  }
}
