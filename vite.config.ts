import { defineConfig } from 'vite-plus'
import solidV2 from 'eslint-plugin-solid/configs/v2'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

// Import boundaries. Overrides replace a rule's options, so each scope lists every
// restriction that applies to it.
const vueFree = {
  group: ['vue', '@vue/*', '@vueuse/*', '@nuxt/*', 'nuxt', '*.vue'],
  message: 'The IDE owns state and presentation in Solid.'
}
const hostRegistration = {
  group: [
    '@salpland/ide-core',
    '@salpland/ide-core/**',
    '~/**',
    '@/**',
    '**/apps/**',
    '**/ide-core/**'
  ],
  message: 'Editor models stay independent of host registration and the IDE application.'
}
const runtimeBarrel = {
  name: '@salpland/ide-runtime',
  message:
    'Import wire DTOs from @salpland/protocol and transports from @salpland/ide-runtime/{browser,desktop,protocol,selection}.'
}
const restrictedImports = (patterns: object[], paths: object[] = []) => [
  'error',
  { patterns, paths }
]

export default defineConfig({
  lint: {
    categories: { correctness: 'error' },
    plugins: ['typescript'],
    ignorePatterns: [
      // Astro templates/content stay on Astro tooling; Solid islands are linted.
      'apps/site/**/*.astro',
      'apps/site/content/**',
      'apps/site/public/**',
      'apps/site/solid-astro/**',
      'apps/site/.astro/**',
      'apps/desktop/src-tauri/**',
      'crates/**',
      'target/**',
      '**/.vite/**',
      '**/dist/**',
      '**/node_modules/**',
      'packages/salp-wasm/generated/**',
      '**/generated/**',
      '**/jsoncParser.ts'
    ],
    rules: {
      // Solid assigns `let ref!: T` bindings through the `ref` prop, which this rule cannot see.
      'no-unassigned-vars': 'off',
      // Every match strips or rejects control characters on purpose (terminals, paths, storage keys).
      'no-control-regex': 'off',
      'no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true }
      ]
    },
    jsPlugins: [
      { name: 'solid', specifier: require.resolve('eslint-plugin-solid') },
      fileURLToPath(new URL('./lint/salp.mjs', import.meta.url))
    ],
    settings: { solid: { version: 2, moduleSources: ['@solidjs/signals'] } },
    overrides: [
      {
        files: ['packages/**/*.{ts,tsx}'],
        rules: {
          'no-debugger': 'error',
          'no-duplicate-case': 'error',
          'no-unreachable': 'error'
        }
      },
      {
        files: ['apps/ide/**/*.{ts,tsx}'],
        rules: {
          'no-var': 'error',
          'prefer-const': 'error',
          'typescript/no-unused-vars': [
            'error',
            { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true }
          ],
          'no-restricted-imports': restrictedImports([vueFree])
        }
      },
      {
        files: ['apps/ide/app/**/*.{ts,tsx}', 'apps/ide/solid/**/*.{ts,tsx}'],
        rules: {
          'no-restricted-imports': restrictedImports([vueFree], [runtimeBarrel]),
          'salp/no-eager-desktop-import': 'error'
        }
      },
      {
        // Tests inspect mocked desktop spies outside the production browser graph.
        files: ['apps/ide/app/**/*.test.{ts,tsx}', 'apps/ide/solid/**/*.test.{ts,tsx}'],
        rules: { 'salp/no-eager-desktop-import': 'off' }
      },
      {
        // Feature models may reach other feature models and libraries, never the application.
        files: ['apps/ide/app/features/*/model/*.ts'],
        rules: {
          'no-restricted-imports': restrictedImports(
            [
              vueFree,
              hostRegistration,
              { group: ['../*', '!../../*/model/*'], message: hostRegistration.message }
            ],
            [runtimeBarrel]
          )
        }
      },
      {
        files: ['packages/editor-*/src/**/*.{ts,tsx}'],
        rules: {
          'no-restricted-imports': restrictedImports([
            hostRegistration,
            {
              group: ['@salpland/ide-runtime', '@salpland/ide-runtime/**'],
              message: hostRegistration.message
            }
          ])
        }
      },
      {
        // Astro generates this reference; it has no import form.
        files: ['apps/site/src/env.d.ts'],
        rules: { 'typescript/triple-slash-reference': 'off' }
      },
      {
        // The vendored CodeMirror LSP facade stays type-checked.
        files: ['packages/codemirror-lsp-client/src/**/*.ts'],
        rules: { 'typescript/ban-ts-comment': ['error', { 'ts-nocheck': true }] }
      },
      {
        files: ['apps/ide/app/**/*.{ts,tsx}', 'apps/ide/solid/**/*.{ts,tsx}'],
        rules: {
          ...Object.fromEntries(
            Object.entries(solidV2.rules).filter(([, severity]) => severity === 2)
          ),
          'solid/imports': 'error'
        }
      },
      {
        // Reactivity analysis requires destructured signal pairs; retain the pilot scope.
        files: [
          'apps/ide/app/composables/*SearchRead.ts',
          'apps/ide/app/components/sidebar/views/scm/*Read.ts',
          'apps/ide/app/features/flow/runtime/schemas.ts',
          'apps/ide/solid/features/json-form/useJsonSchemas.ts',
          'apps/ide/solid/windows/createFeatureStudio.ts',
          'apps/ide/solid/library/ProjectLibrary.tsx'
        ],
        rules: {
          'solid/reactivity': 'error',
          'solid/components-return-once': 'error',
          'solid/no-unused-signal': 'error'
        }
      }
    ]
  },
  fmt: {
    semi: false,
    singleQuote: true,
    trailingComma: 'none',
    arrowParens: 'avoid',
    ignorePatterns: [
      'apps/site/**/*.astro',
      'apps/site/content/**',
      'apps/site/public/**',
      'apps/site/solid-astro/**',
      'apps/site/.astro/**',
      'apps/desktop/src-tauri/**',
      'crates/**',
      'target/**',
      '**/dist/**',
      // Fixtures are byte-exact test inputs.
      '**/fixtures/**',
      '**/.vite/**',
      '**/node_modules/**',
      'packages/salp-wasm/generated/**',
      'packages/molang/src/generated/**',
      'packages/ide-runtime/src/generated/**',
      'packages/protocol/src/generated/**',
      '**/jsoncParser.ts'
    ]
  }
})
