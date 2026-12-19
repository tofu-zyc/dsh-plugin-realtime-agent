import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'src/monitor-service.ts',
    agent: 'src/desktop-plugin.ts',
  },
  outDir: 'dist',
  format: ['esm'],
  fixedExtension: false,
  platform: 'node',
  target: 'node22',
  dts: false,
  clean: true,
  sourcemap: false,
  deps: {
    neverBundle: [
      '@deepseek-ai/cordis',
      '@deepseek-ai/schemastery',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/dsh-typert-protocol',
    ],
  },
})
