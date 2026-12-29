import type { EditorView } from '../view/editorView'
import type { Surface } from '../view/surface'

/** One screen per viewport. Fonts and glyph textures belong to the shared device. */
export function inheritRenderer(parent: EditorView, child: EditorView) {
  let previous: Surface | undefined
  const sync = () => {
    if (parent.renderer === previous) return
    previous = parent.renderer
    child.setSurface(previous?.sibling?.())
  }
  sync()
  child.onDispose(parent.onRendered(sync))
}
