import { defineConfig } from 'vite-plus'
import solidV2 from 'eslint-plugin-solid/configs/v2'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import exceptions from './lint/exceptions.mjs'

const require = createRequire(import.meta.url)

// Import boundaries. Overrides replace a rule's options, so each scope lists every
// restriction that applies to it.
const examples = {
  group: [
    '@salplabs/example-ui-extension',
    '@salplabs/example-ui-extension/**',
    '**/example-ui-extension/**',
    '**/ui/gallery',
    '**/ui/gallery/**',
    '**/example-ui-extension'
  ],
  message: 'Keep gallery and example modules out of the application.'
}
const publicUi = {
  group: ['@ui-sdk/**', '**/packages/ui/src/**'],
  message: 'Use the public components from @salplabs/ui.'
}
const hostRegistration = {
  group: [
    '@salplabs/ide-core',
    '@salplabs/ide-core/**',
    '~/**',
    '@/**',
    '**/apps/**',
    '**/ide-core/**'
  ],
  message: 'Editor models stay independent of host registration and the IDE application.'
}
const runtimeBarrel = {
  name: '@salplabs/ide-runtime',
  message:
    'Import wire DTOs from @salplabs/protocol and transports from @salplabs/ide-runtime/{browser,desktop,protocol,selection}.'
}
const restrictedImports = (patterns: object[], paths: object[] = []) => [
  'error',
  { patterns, paths }
]

export default defineConfig({
  // The packages test with this file. Runners in CI are several times slower than our machines.
  test: { testTimeout: process.env.CI ? 30_000 : 5_000 },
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
      '**/generated/**'
    ],
    rules: {
      // Solid assigns `let ref!: T` bindings through the `ref` prop, which this rule cannot see.
      'no-unassigned-vars': 'off',
      // Every match strips or rejects control characters on purpose (terminals, paths, storage keys).
      'no-control-regex': 'off',
      'salp/no-class-list': 'error',
      'salp/no-row-spread': 'error',
      'salp/no-tracked-now': 'error',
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
        files: ['packages/*/src/**/*.{ts,tsx}', 'apps/ide/**/*.{ts,tsx}'],
        rules: { 'no-restricted-imports': restrictedImports([examples]) }
      },
      {
        files: ['packages/ide-core/src/**/*.ts'],
        rules: {
          'no-restricted-imports': restrictedImports([
            examples,
            {
              group: [
                '@tauri-apps/**',
                '@salplabs/**',
                '!@salplabs/task-queue',
                'solid-js',
                'solid-js/**',
                '@solidjs/**'
              ],
              message: 'Keep workspace models independent of UI and host implementations.'
            }
          ])
        }
      },
      {
        files: ['packages/ide-core/src/layout/**/*.ts'],
        rules: {
          'no-restricted-imports': restrictedImports([
            examples,
            {
              group: ['@tauri-apps/**', '@salplabs/**', 'solid-js', 'solid-js/**', '@solidjs/**'],
              message: 'Layout is a standalone model.'
            }
          ])
        }
      },
      {
        files: ['packages/ui/{src,gallery}/**/*.{ts,tsx}'],
        rules: {
          'salp/no-native-tooltip': 'error',
          'no-restricted-imports': restrictedImports([
            examples,
            {
              group: [
                '**/gallery/**',
                '**/gallery',
                '@salplabs/ide-*',
                '@salplabs/ide-*/**',
                '@salplabs/editor-*',
                '@salplabs/editor-*/**',
                '~/**',
                '**/apps/**'
              ],
              message: 'Shared UI components must stay independent of the application and editors.'
            }
          ])
        }
      },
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
          ]
        }
      },
      {
        files: ['apps/ide/app/**/*.{ts,tsx}'],
        rules: {
          'no-restricted-imports': restrictedImports([examples, publicUi], [runtimeBarrel]),
          'salp/no-native-tooltip': 'error',
          'salp/no-eager-desktop-import': 'error',
          'salp/no-signal-tuple': 'error',
          'salp/no-component-in-model': 'error',
          'salp/no-state-copy': 'error'
        }
      },
      {
        files: ['apps/ide/app/session/*.ts'],
        rules: {
          'max-lines': ['error', { max: 500, skipBlankLines: false, skipComments: false }],
          // Also reports callbacks that use a part of the session before it exists.
          'no-use-before-define': ['error', { functions: false, classes: false, variables: true }]
        }
      },
      {
        files: ['apps/ide/app/workbench/editor/**/*.{ts,tsx}'],
        rules: { 'salp/direct-editor-commands': 'error' }
      },
      {
        // Tests inspect mocked desktop spies outside the production browser graph and copy state on purpose.
        files: ['apps/ide/app/**/*.test.{ts,tsx}'],
        rules: {
          'no-restricted-imports': restrictedImports([publicUi], [runtimeBarrel]),
          'salp/no-eager-desktop-import': 'off',
          'salp/no-state-copy': 'off'
        }
      },
      {
        files: ['apps/ide/app/**/*.{test,fixture}.{ts,tsx}', 'apps/ide/app/**/*Fixture{,s}.ts'],
        rules: { 'salp/no-component-in-model': 'off' }
      },
      {
        // Feature models may reach other feature models and libraries, never the application.
        files: ['apps/ide/app/features/*/model/*.ts'],
        rules: {
          'no-restricted-imports': restrictedImports(
            [
              examples,
              publicUi,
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
            examples,
            hostRegistration,
            {
              group: ['@salplabs/ide-runtime', '@salplabs/ide-runtime/**'],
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
        files: ['apps/ide/app/**/*.{ts,tsx}'],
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
          'apps/ide/app/workbench/search/*SearchRead.ts',
          'apps/ide/app/workbench/sourceControl/*Read.ts',
          'apps/ide/app/features/flow/runtime/schemas.ts',
          'apps/ide/app/features/json-form/ui/useJsonSchemas.ts',
          'apps/ide/app/project/library/ui/ProjectLibrary.tsx'
        ],
        rules: {
          'solid/reactivity': 'error',
          'solid/components-return-once': 'error',
          'solid/no-unused-signal': 'error'
        }
      },
      ...Object.entries(exceptions).map(([rule, files]) => ({ files, rules: { [rule]: 'off' } }))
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
      'packages/image-codec/src/generated/**',
      'packages/molang/src/generated/**',
      'packages/ide-runtime/src/generated/**',
      'packages/protocol/src/generated/**',
      '**/jsoncParser.ts'
    ]
  }
})
