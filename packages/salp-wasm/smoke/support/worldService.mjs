// Artifact checks use the same typed service frames as browser clients.
// This adapter keeps the independent NBT checks free of production decoding.
import assert from 'node:assert/strict'
import { decodeFrame, encodeFrame } from './frames.mjs'

export function worldService(artifact) {
  return async (request, expectedType) => {
    const envelope = decodeFrame(await artifact.dispatch(encodeFrame({ domain: 'world', request })))
    assert.equal(envelope.domain, 'world')
    assert.equal(envelope.response.type, expectedType)
    return envelope.response
  }
}

export function structureChecksApi(artifact) {
  const request = worldService(artifact)
  // Frame blobs are views into the reply; copy them before the next call reuses memory.
  const bytes = response => {
    assert.ok(response.contents?.byteLength, 'structure bytes travel as a frame blob')
    return response.contents.slice()
  }
  const scene = response => {
    assert.ok(response.scene?.byteLength, 'published scene travels as a frame blob')
  }
  return {
    createMcstructure: async options =>
      bytes(await request({ type: 'createStructure', ...options }, 'structureBytes')),
    parseMcstructure: async contents => request({ type: 'parseStructure', contents }, 'structure'),
    applyMcstructureEdits: async (contents, edits) =>
      bytes(await request({ type: 'applyStructureEdits', contents, edits }, 'structureBytes')),
    openMcstructureSession: async contents => {
      const opened = await request({ type: 'openStructureSession', contents }, 'structureSession')
      scene(opened)
      const sessionId = opened.sessionId
      const mutate = async (type, extra = {}) =>
        scene(await request({ type, sessionId, ...extra }, 'structureScene'))
      return {
        applyEdits: edits => mutate('applyStructureSessionEdits', { edits }),
        undo: () => mutate('undoStructureSession'),
        redo: () => mutate('redoStructureSession'),
        resize: size => mutate('resizeStructureSession', { size }),
        write: async () =>
          bytes(await request({ type: 'saveStructureSession', sessionId }, 'structureBytes')),
        close: () => request({ type: 'closeStructureSession', sessionId }, 'empty')
      }
    }
  }
}
