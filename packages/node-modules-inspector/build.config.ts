import { fileURLToPath } from 'node:url'
import { defineBuildConfig } from 'unbuild'

export default defineBuildConfig({
  entries: [
    {
      input: 'src/node/index.ts',
      name: 'index',
      outDir: 'dist',
    },
    {
      input: 'src/node/cli.ts',
      name: 'cli',
      outDir: 'dist',
    },
    {
      input: 'src/dirs.ts',
      name: 'dirs',
      outDir: 'dist',
    },
  ],
  clean: false,
  declaration: 'node16',
  rollup: {
    inlineDependencies: [
      '@antfu/utils',
    ],
    dts: {
      // Avoid loading the full Nuxt .nuxt/tsconfig.json when bundling Node entry dts.
      tsconfig: fileURLToPath(new URL('./tsconfig.build.json', import.meta.url)),
    },
  },
})
