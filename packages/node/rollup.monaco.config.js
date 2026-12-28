import json from '@rollup/plugin-json'
import commonjs from '@rollup/plugin-commonjs'
import { nodeResolve } from '@rollup/plugin-node-resolve'
import { readdir, unlink } from 'fs/promises'
import { monacoCss } from './scripts/monaco-css.js'
import { join } from 'path'
import { patchedMonacoSanitizer } from './scripts/monaco-sanitizer.js'

const rootNodeModules = join(process.cwd(), '..', '..', 'node_modules')

try {
  const files = await readdir('www/monaco')
  await Promise.all(
    files
      .filter((file) => file.endsWith('.js') || file.endsWith('.LICENSE.txt'))
      .map((file) => unlink(join('www/monaco', file)))
  )
} catch {}

export default [
  {
    input: ['./src/monaco-loader.ts'],
    output: [
      {
        format: 'es',
        dir: 'www/monaco'
      }
    ],
    plugins: [
      patchedMonacoSanitizer(),
      json(),
      monacoCss(),

      nodeResolve({
        mainFields: ['exports', 'browser:module', 'browser', 'module', 'main'],
        extensions: ['.mjs', '.cjs', '.js', '.json']
      }),
      commonjs()
    ]
  },
  {
    input: [join(rootNodeModules, 'monaco-editor', 'esm', 'vs', 'language', 'typescript', 'ts.worker.js')],
    output: [
      {
        format: 'iife',
        dir: 'www/monaco',
        name: 'tsWorker'
      }
    ]
  },
  {
    input: [join(rootNodeModules, 'monaco-editor', 'esm', 'vs', 'editor', 'editor.worker.js')],
    output: [
      {
        format: 'iife',
        name: 'editorWorker',
        dir: 'www/monaco'
      }
    ]
  }
]
