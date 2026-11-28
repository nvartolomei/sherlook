import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

const TESTS = ['src/**/*.test.{ts,tsx}', 'src/testing/**']

// Relative imports carry their extension, so modules also run under plain node.
const extension = { regex: '^\\.{1,2}/.*(?<!\\.(ts|tsx|css|svg))$', message: 'Write the file extension.' }
const testOnly = { group: ['**/testing/**', 'vitest', 'node:*'], message: 'Test helpers and node modules stay out of the page.' }
// Groups meet at types: another group's code is handed over as an argument, never imported.
const typesOnly = (...groups) => ({
  group: groups.map((g) => `**/${g}/**`),
  allowTypeImports: true,
  message: 'Import only types from another group.',
})
const imports = (...patterns) => ['error', { patterns: [extension, testOnly, ...patterns] }]

const names = (list, message) => list.map((name) => ({ name, message }))
const network = names(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource'], 'Only src/github touches the network.')
const browser = names(
  ['window', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage', 'indexedDB', 'caches', 'crypto'],
  'Pure module: no DOM and no storage.',
)
const clock = names(['Date', 'performance', 'setTimeout', 'setInterval', 'requestAnimationFrame', 'queueMicrotask'], 'Pure module: no clock.')
const react = { group: ['react', 'react-dom', 'react-dom/*'], message: 'No React here.' }

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, tseslint.configs.recommended, reactHooks.configs.flat.recommended, reactRefresh.configs.vite],
    languageOptions: { ecmaVersion: 'latest', globals: globals.browser },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: TESTS,
    rules: {
      '@typescript-eslint/no-restricted-imports': imports(),
      'no-restricted-globals': ['error', ...network],
      'no-restricted-syntax': [
        'error',
        { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: 'Text from GitHub enters the page only as text.' },
        { selector: 'MemberExpression[property.name=/^(innerHTML|outerHTML)$/]', message: 'Text from GitHub enters the page only as text.' },
      ],
    },
  },
  {
    files: ['src/core/**'],
    ignores: TESTS,
    rules: {
      '@typescript-eslint/no-restricted-imports': imports(typesOnly('github', 'history', 'app'), react),
      'no-restricted-globals': ['error', ...network, ...browser, ...clock],
    },
  },
  {
    files: ['src/history/**'],
    ignores: TESTS,
    rules: {
      '@typescript-eslint/no-restricted-imports': imports(typesOnly('core', 'github', 'app'), react),
      'no-restricted-globals': ['error', ...network, ...browser, ...clock],
    },
  },
  {
    files: ['src/github/**'],
    ignores: TESTS,
    rules: {
      '@typescript-eslint/no-restricted-imports': imports(typesOnly('core', 'history', 'app'), react),
      'no-restricted-globals': 'off',
    },
  },
  {
    files: ['src/app/**', 'src/App.tsx'],
    ignores: [...TESTS, 'src/app/wire.ts'],
    rules: { '@typescript-eslint/no-restricted-imports': imports(typesOnly('core', 'github', 'history')) },
  },
  {
    files: ['src/app/*.ts'],
    ignores: [...TESTS, 'src/app/wire.ts'],
    rules: { '@typescript-eslint/no-restricted-imports': imports(typesOnly('core', 'github', 'history'), react) },
  },
  {
    // The session reaches the browser only through Navigation, Settings and Timers.
    files: ['src/app/*.ts'],
    ignores: [...TESTS, 'src/app/wire.ts', 'src/app/browser.ts'],
    rules: { 'no-restricted-globals': ['error', ...network, ...browser, ...clock] },
  },
  {
    files: TESTS,
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    rules: { '@typescript-eslint/no-restricted-imports': ['error', { patterns: [extension] }] },
  },
])
