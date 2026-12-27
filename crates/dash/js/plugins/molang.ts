import { setObjectAt } from '../json'
import type { PluginFactory } from '../plugin'
import { molangLocations } from '../tables'
import { CustomMolang, type Expression } from '../vendor/molang'
import type { Log } from '../host'
import { readJson } from './json'

/** Custom Molang functions from `molang/` and syntax tree scripts from `scripts/molang/`. */
export const molang =
  (log: Log): PluginFactory =>
  ({ fileType, projectConfig, options, console, jsRuntime }) => {
    const functions = new CustomMolang({})
    /** What strings became: projects repeat most of them. */
    const compiled = new Map<string, string>()
    const scripts: ((expression: Expression) => Expression | undefined)[] = []
    const folders = ['behaviorPack', 'resourcePack'].map(
      pack => `${projectConfig.resolvePackPath(pack, 'molang')}/`
    )
    const scriptFolder = `${projectConfig.resolvePackPath('behaviorPack', 'scripts/molang')}/`
    const isMolang = (path: string) =>
      path.endsWith('.molang') && folders.some(folder => path.startsWith(folder))
    const isScript = (path: string) => path.startsWith(scriptFolder)
    const include: Record<string, string[]> = { ...molangLocations, ...options.include }
    const locations = (path: string) => include[fileType.getId(path)]

    const compile = (path: string, source: string) => {
      // Commands and events of animations share their place with Molang.
      if (source[0] === '/' || source[0] === '@') return source
      const known = compiled.get(source)
      if (known !== undefined) return known
      const failed = (error: unknown) => console.error(`${path}: Molang "${source}": ${error}`)
      let result = source
      if (scripts.length > 0) {
        try {
          let expression = functions.parse(source)
          for (const script of scripts) expression = expression.walk(script)
          result = expression.toString()
        } catch (error) {
          failed(error)
        }
      }
      try {
        const transformed = functions.transform(result)
        // A script can answer differently each time.
        if (scripts.length === 0) compiled.set(source, transformed)
        return transformed
      } catch (error) {
        failed(error)
        return result
      }
    }

    return {
      ignore: path => !isMolang(path) && !isScript(path) && !locations(path),
      transformPath: path => (isMolang(path) || isScript(path) ? null : undefined),
      async read(path, file) {
        if (isMolang(path) || isScript(path)) return (await file?.getFile())?.text()
        if (path.endsWith('.json')) return readJson(path, file, console)
      },
      async load(path, content) {
        if (isMolang(path)) {
          compiled.clear()
          functions.parse(content)
        } else if (isScript(path)) {
          try {
            const module = await jsRuntime.run(path, { console }, content)
            if (typeof module.__default__ === 'function') {
              compiled.clear()
              scripts.push(module.__default__)
            }
          } catch (error) {
            log.fail(`cannot run Molang script ${path}: ${error}`)
          }
        }
      },
      require(path) {
        if (!locations(path)) return
        return [
          projectConfig.resolvePackPath('behaviorPack', 'scripts/molang/**/*.[jt]s'),
          projectConfig.resolvePackPath('behaviorPack', 'molang/**/*.molang'),
          projectConfig.resolvePackPath('resourcePack', 'molang/**/*.molang')
        ]
      },
      transform(path, content) {
        for (const location of locations(path) ?? []) {
          setObjectAt(location, content, value =>
            typeof value === 'string' ? compile(path, value) : value
          )
        }
      }
    }
  }
