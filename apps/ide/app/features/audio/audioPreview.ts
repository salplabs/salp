import { decodeFsbSample, parseFsb } from './fsb'
import { extensionOf, mimeForPath } from '~/workbench/editor/mediaKinds'

/** Prepare playable preview data without modifying the source or fetching a blob URL. */
export function prepareAudioPreview(bytes: Uint8Array, path: string, sampleIndex = 0): Blob {
  if (extensionOf(path) === 'fsb') {
    return new Blob([decodeFsbSample(parseFsb(bytes), sampleIndex).buffer], { type: 'audio/wav' })
  }
  return new Blob([new Uint8Array(bytes).buffer], { type: mimeForPath(path) })
}
