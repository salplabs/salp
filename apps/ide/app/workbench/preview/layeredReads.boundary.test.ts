/**
 * Every studio, preview and thumbnail loads through one layered path: the
 * Rust index answers what to load (project over vanilla), and
 * `layeredFiles` reads it (buffer → project → vanilla). Nothing on the
 * client resolves vanilla again or keeps a second JSONC parser.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ideRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) sources(path, out)
    else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(path)
  }
  return out
}

const files = sources(join(ideRoot, 'app')).map(path => ({
  path: relative(ideRoot, path),
  text: readFileSync(path, 'utf8')
}))
const using = (pattern: RegExp) =>
  files.filter(file => pattern.test(file.text)).map(file => file.path)

describe('layered preview reads', () => {
  it('keeps no client-side vanilla resolution or second JSONC parser', () => {
    expect(
      using(/vanillaPreviewContext|withVanillaFiles|previewVanillaVersion|shared\/jsonc['"]/)
    ).toEqual([])
    expect(using(/closestAtlasKey|textureDataPath|orderByDefault|parseLenientJson/)).toEqual([])
  })

  it('answers index queries in one place, layered over the release', () => {
    // Before the project index is ready the same queries answer without a
    // session; the vanilla domain has no index routes of its own.
    expect(
      using(
        /requestVanilla(?:Find|IndexData|ModelAssets|FeatureVisual|FeatureGroup|TextureFiles|WorldBlocks)\b/
      )
    ).toEqual([])
    expect(using(/\blayeredFiles\(/)).toEqual(
      expect.arrayContaining(['app/files/projectFileServices.ts'])
    )
    const services = files.find(file => file.path === 'app/files/useIdePreviewServices.ts')!
    expect(services.text).toContain(
      'queries.layered(controller, connection => request(connection ?? vanillaQueries))'
    )
    expect(files.find(file => file.path === 'app/features/model/modelContext.ts')!.text).toMatch(
      /requestFeatureVisual\(\s*connection,\s*path,\s*await releaseFor\(path\)\s*\)/
    )
  })

  it('reads every studio file through the shared layered reader', () => {
    for (const path of [
      'app/files/projectFileServices.ts',
      'app/files/useIdePreviewServices.ts',
      'app/features/model/modelContext.ts',
      'app/features/particle/particleContext.ts',
      'app/features/voxel-studio/engine/blockTextures.ts',
      'app/features/shared/worldBlocks.ts',
      'app/session/features.ts'
    ])
      expect(files.find(file => file.path === path)?.text, path).toMatch(
        /~\/workbench\/preview\/layeredFiles/
      )
  })
})
