/** Repository lint rules that built-in Oxlint rules cannot express. */
import { definePlugin, defineRule } from 'vite-plus/lint/plugins'

const DESKTOP = '@salpland/ide-runtime/desktop'

const typeOnly = node =>
  node.importKind === 'type' ||
  node.exportKind === 'type' ||
  (node.specifiers?.length > 0 &&
    node.specifiers.every(
      specifier => specifier.importKind === 'type' || specifier.exportKind === 'type'
    ))

// The browser graph must not load the Tauri transport; native hosts import it dynamically.
const noEagerDesktopImport = defineRule({
  meta: {
    messages: {
      eager: `Eager ${DESKTOP} import; load the desktop transport with a native-host dynamic import.`
    }
  },
  create(context) {
    const check = node => {
      if (node.source?.value === DESKTOP && !typeOnly(node))
        context.report({ node, messageId: 'eager' })
    }
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check
    }
  }
})

export default definePlugin({
  meta: { name: 'salp' },
  rules: { 'no-eager-desktop-import': noEagerDesktopImport }
})
