import typescript from '@rollup/plugin-typescript';
import { cp } from 'node:fs/promises'

export default {
  input: ['src/index.ts'],
  output: {
    dir: 'dist',
    format: 'es'
  },
  plugins: [
    typescript(),
    {
      name: 'copy-doc-templates',
      writeBundle: () => cp('src/templates', 'dist/templates', { recursive: true })
    }
  ]
};
