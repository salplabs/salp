import shared from '../../../packages/extension-sdk/shared-modules.json' with { type: 'json' }

const PUBLIC_ID = 'virtual:salp-shared-modules'
const RESOLVED_ID = `\0${PUBLIC_ID}`

/**
 * The modules that UI extensions share with the app. Each export is imported by name, so that the
 * app bundles no others.
 */
export function sharedModulesCode({ apiVersion, modules } = shared) {
  const imports = []
  const entries = Object.entries(modules).map(([module, names], index) => {
    const local = name => `m${index}_${name}`
    imports.push(
      `import { ${names.map(name => `${name} as ${local(name)}`).join(', ')} } from ${JSON.stringify(module)}`
    )
    const fields = names.map(name => `${JSON.stringify(name)}: ${local(name)}`)
    return `${JSON.stringify(module)}: { ${fields.join(', ')} }`
  })
  return [
    ...imports,
    `export const apiVersion = ${apiVersion}`,
    `export const modules = { ${entries.join(', ')} }`
  ].join('\n')
}

export function sharedModulesPlugin() {
  return {
    name: 'salp-shared-modules',
    resolveId: id => (id === PUBLIC_ID ? RESOLVED_ID : undefined),
    load: id => (id === RESOLVED_ID ? sharedModulesCode() : undefined)
  }
}
