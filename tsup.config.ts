import { defineConfig, type Options } from 'tsup'

const shared: Options = {
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  target: 'es2022',
  external: ['react', 'vue'],
}

export default defineConfig([
  { ...shared, entry: ['src/index.ts', 'src/server.ts', 'src/vue.ts'], clean: true },
  // The hooks hold state, so frameworks with server components need to be told this is a client module.
  { ...shared, entry: ['src/react.ts'], banner: { js: "'use client';" } },
])
