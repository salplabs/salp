import type { ControllerSide } from './controllerFiles'
import { childPointer, jsoncNodeValue } from '@salpland/json-source'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'

export type ControllerLink = {
  path: string
  openerId: 'model-edit' | 'flow' | 'text' | 'animation'
  focusPart?: { kind: 'controller' | 'clip'; id: string }
}

/** An alias belongs to its entity. A shared controller can play a different clip on each owner. */
export async function controllerLinks(
  project: Pick<
    ModelPreviewContext,
    'requestLightningFindMultiple' | 'requestLightningFind' | 'readText'
  >,
  side: ControllerSide,
  controller: string,
  animation?: string
): Promise<ControllerLink[]> {
  const client = side === 'client'
  const paths = await project.requestLightningFindMultiple({
    fileTypes: client ? ['clientEntity', 'attachable'] : ['entity'],
    cacheKey: 'animationIdentifier',
    matches: [controller],
    fetchAll: true
  })
  const owners = await Promise.all(
    [...new Set(paths)].map(async path => {
      if (!animation) return { path, id: controller }
      const text = await project.readText(path).catch(() => null)
      if (!text) return null
      const roots = client
        ? ['minecraft:client_entity', 'minecraft:attachable']
        : ['minecraft:entity']
      for (const root of roots) {
        const id = jsoncNodeValue(
          text,
          childPointer('/' + root + '/description/animations', animation)
        )
        if (typeof id === 'string') return { path, id }
      }
      return null
    })
  )
  const resolved = owners.filter(owner => owner !== null)
  if (client && resolved.length)
    return resolved.map(({ path, id }) => ({
      path,
      openerId: 'model-edit',
      focusPart: { id, kind: id.startsWith('controller.animation.') ? 'controller' : 'clip' }
    }))
  if (!animation) return resolved.map(({ path }) => ({ path, openerId: 'text' }))
  const ids = new Set(resolved.map(owner => owner.id))
  if (!ids.size && /^(controller\.)?animation\./.test(animation)) ids.add(animation)
  const links: ControllerLink[] = []
  for (const id of ids) {
    const nested = id.startsWith('controller.animation.')
    const fileType = client
      ? nested
        ? 'clientAnimationController'
        : 'clientAnimation'
      : nested
        ? 'animationController'
        : 'animation'
    const matches = await project.requestLightningFind({
      fileType,
      cacheKey: 'identifier',
      matches: [id],
      fetchAll: true
    })
    for (const path of matches)
      links.push(
        nested
          ? { path, openerId: 'flow', focusPart: { kind: 'controller', id } }
          : { path, openerId: client ? 'animation' : 'flow', focusPart: { kind: 'clip', id } }
      )
  }
  return links
}
