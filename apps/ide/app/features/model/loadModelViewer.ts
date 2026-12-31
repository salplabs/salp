/** Lazy-load the vendored model viewer to keep Three.js off the critical path. */
export async function loadModelViewer() {
  return import('@salplabs/model-viewer/editor')
}
