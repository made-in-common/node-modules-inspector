import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      // Mirrors Nuxt's built-in `#shared` alias (nuxt.config.ts `srcDir: 'app'`,
      // shared dir defaults to `<rootDir>/shared` i.e. `src/shared`), which
      // vitest doesn't pick up on its own.
      '#shared': fileURLToPath(new URL('./src/shared', import.meta.url)),
      // Mirrors `src/nuxt.config.ts` so tests run on a fresh checkout without
      // requiring `packages/node-modules-tools/dist` to be built first.
      'node-modules-tools/registry': fileURLToPath(new URL('../node-modules-tools/src/registry.ts', import.meta.url)),
      'node-modules-tools/utils': fileURLToPath(new URL('../node-modules-tools/src/utils.ts', import.meta.url)),
      'node-modules-tools/constants': fileURLToPath(new URL('../node-modules-tools/src/constants.ts', import.meta.url)),
      'node-modules-tools': fileURLToPath(new URL('../node-modules-tools/src/index.ts', import.meta.url)),
    },
  },
})
