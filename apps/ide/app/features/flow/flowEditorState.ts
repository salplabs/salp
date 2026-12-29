/** What a pane remembers while its file is open. The places of cards are in the layout file. */
export interface FlowEditorViewState {
  readonly viewport: { readonly x: number; readonly y: number; readonly scale: number } | null
  readonly hasMinimap: boolean
  readonly isSnapping: boolean
  /** Components and properties are called what they are in the file. */
  readonly showsKeys: boolean
  readonly favorites: readonly string[]
  readonly recent: readonly string[]
}

const RECENT = 8

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter(item => typeof item === 'string') : []

export function flowEditorViewState(value?: Record<string, unknown> | null): FlowEditorViewState {
  const { viewport, hasMinimap, isSnapping, showsKeys, favorites, recent } = value ?? {}
  const { x, y, scale } = (viewport ?? {}) as Record<string, unknown>
  const isViewport = [x, y, scale].every(Number.isFinite) && (scale as number) > 0
  return {
    viewport: isViewport ? { x: x as number, y: y as number, scale: scale as number } : null,
    hasMinimap: hasMinimap !== false,
    isSnapping: isSnapping !== false,
    showsKeys: showsKeys === true,
    favorites: strings(favorites),
    recent: strings(recent).slice(0, RECENT)
  }
}

/** The names with another one in front. */
export const withRecent = (recent: readonly string[], name: string): string[] =>
  [name, ...recent.filter(other => other !== name)].slice(0, RECENT)
