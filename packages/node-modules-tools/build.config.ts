import { fileURLToPath } from 'node:url'
import { defineBuildConfig } from 'unbuild'

export default defineBuildConfig({
  entries: [
    'src/index',
    'src/registry',
    'src/utils',
    'src/constants',
  ],
  declaration: true,
  clean: true,
  rollup: {
    inlineDependencies: true,
    dts: {
      // Avoid walking up to the root Nuxt tsconfig during dts bundling.
      tsconfig: fileURLToPath(new URL('./tsconfig.build.json', import.meta.url)),
    },
  },
})
