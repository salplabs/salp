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

// Solid splits a list into its names each time it applies the element's attributes.
const noClassList = defineRule({
  meta: {
    messages: { list: 'Join class names with `classes(...)` from @salpland/ui instead of a list.' }
  },
  create(context) {
    return {
      JSXAttribute(node) {
        const type = node.name.name === 'class' && node.value?.expression?.type
        if (type === 'ArrayExpression' || type === 'ObjectExpression')
          context.report({ node, messageId: 'list' })
      }
    }
  }
})

const isState = node =>
  node?.type === 'MemberExpression' && !node.computed && node.property.name === 'state'
const functionAround = node => {
  while (node && !/Function/.test(node.type)) node = node.parent
  return node
}

// The setup of a component or hook runs once, so a copy of `state` made there never updates.
const noStateCopy = defineRule({
  meta: {
    messages: { copy: 'Read the fields of `state` where they are used. A copy does not update.' }
  },
  create(context) {
    const check = (node, source) => {
      if (isState(source) && /^(use|create)?[A-Z]/.test(functionAround(node)?.id?.name))
        context.report({ node, messageId: 'copy' })
    }
    return {
      SpreadElement(node) {
        if (node.parent.type === 'ObjectExpression') check(node, node.argument)
      },
      VariableDeclarator(node) {
        if (node.id.type === 'ObjectPattern') check(node, node.init)
      }
    }
  }
})

// A spread puts all attributes of an element in one effect, which is too much for each row of a list.
const noRowSpread = defineRule({
  meta: {
    messages: {
      spread: 'Write the attributes of a row by name and pass the rest with `applyRest`.'
    }
  },
  create(context) {
    return {
      JSXSpreadAttribute(node) {
        if (
          node.argument.name === 'rest' &&
          node.parent.name.type === 'JSXIdentifier' &&
          /^[a-z]/.test(node.parent.name.name) &&
          /(Row|Option|Cell)$/.test(functionAround(node)?.id?.name)
        )
          context.report({ node, messageId: 'spread' })
      }
    }
  }
})

export default definePlugin({
  meta: { name: 'salp' },
  rules: {
    'no-class-list': noClassList,
    'no-eager-desktop-import': noEagerDesktopImport,
    'no-row-spread': noRowSpread,
    'no-state-copy': noStateCopy
  }
})
