/** Public browser operations preserve their typed API without importing worker/session implementations. */
import type * as WebAdapter from './webAdapter'

export const openWebProjectSession: typeof WebAdapter.openWebProjectSession = async (...args) => {
  const { openWebProjectSession } = await import('./webAdapter')
  return openWebProjectSession(...args)
}

export const scaffoldWebProject: typeof WebAdapter.scaffoldWebProject = async (...args) => {
  const { scaffoldWebProject } = await import('./webAdapter')
  return scaffoldWebProject(...args)
}

export const loadWebCapabilities: typeof WebAdapter.loadWebCapabilities = async (...args) => {
  const { loadWebCapabilities } = await import('./webAdapter')
  return loadWebCapabilities(...args)
}

export const discoverWebProjectFiles: typeof WebAdapter.discoverWebProjectFiles = async (
  ...args
) => {
  const { discoverWebProjectFiles } = await import('./webAdapter')
  return discoverWebProjectFiles(...args)
}

export const openWebWorldSession: typeof WebAdapter.openWebWorldSession = async (...args) => {
  const { openWebWorldSession } = await import('./webAdapter')
  return openWebWorldSession(...args)
}

export const classifyWebBedrockFiles: typeof WebAdapter.classifyWebBedrockFiles = async (
  ...args
) => {
  const { classifyWebBedrockFiles } = await import('./webAdapter')
  return classifyWebBedrockFiles(...args)
}

export const parseWebTextureSet: typeof WebAdapter.parseWebTextureSet = async (...args) => {
  const { parseWebTextureSet } = await import('./webAdapter')
  return parseWebTextureSet(...args)
}

export const parseWebMcstructure: typeof WebAdapter.parseWebMcstructure = async (...args) => {
  const { parseWebMcstructure } = await import('./webAdapter')
  return parseWebMcstructure(...args)
}

export const createWebMcstructure: typeof WebAdapter.createWebMcstructure = async (...args) => {
  const { createWebMcstructure } = await import('./webAdapter')
  return createWebMcstructure(...args)
}

export const createWebWorldLevelDat: typeof WebAdapter.createWebWorldLevelDat = async (...args) => {
  const { createWebWorldLevelDat } = await import('./webAdapter')
  return createWebWorldLevelDat(...args)
}

export const applyWebMcstructureEdits: typeof WebAdapter.applyWebMcstructureEdits = async (
  ...args
) => {
  const { applyWebMcstructureEdits } = await import('./webAdapter')
  return applyWebMcstructureEdits(...args)
}

export const openWebMcstructureSession: typeof WebAdapter.openWebMcstructureSession = async (
  ...args
) => {
  const { openWebMcstructureSession } = await import('./webAdapter')
  return openWebMcstructureSession(...args)
}
