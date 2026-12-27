import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { CiModelLook, CiVisuals } from '@salpland/protocol'

/** The original guide and the downloadable gold-tooth pack, in the CI viewer's format. */
export function overbiteComparison(): CiVisuals {
  const files: CiVisuals['files'] = []
  const texture = 'RP/textures/entity/overbite.png'
  function look(guide: string): CiModelLook {
    function file(path: string) {
      const bytes = readFileSync(join(process.cwd(), 'content/guides', guide, 'pack', path))
      const value = path.endsWith('.json')
        ? { json: JSON.parse(bytes.toString()) }
        : { data: bytes.toString('base64') }
      const existing = files.findIndex(
        other => other.path === path && isDeepStrictEqual(other, { path, ...value })
      )
      return existing >= 0 ? existing : files.push({ path, ...value }) - 1
    }
    return {
      owner: file('RP/entity/overbite.entity.json'),
      identifier: 'geometry.overbite',
      geometry: file('RP/models/entity/overbite.geo.json'),
      textures: [file(texture)],
      animations: [file('RP/animations/overbite.animation.json')],
      animationControllers: [],
      renderControllers: []
    }
  }
  const before = look('custom-mob')
  const after = look('pull-request-previews')
  return {
    version: 1,
    files,
    omitted: 0,
    items: [
      { kind: 'model', name: 'depths:overbite', before, after },
      { kind: 'texture', name: texture, before: before.textures[0]!, after: after.textures[0]! }
    ]
  }
}
