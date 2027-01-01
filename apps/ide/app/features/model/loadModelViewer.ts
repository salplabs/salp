/** Loads the model viewer when it is needed, which keeps the renderer out of the startup code. */
export async function loadModelViewer() {
  return import('@salplabs/model-viewer/editor')
}
