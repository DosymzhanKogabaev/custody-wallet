import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// Unit tests: no database, no chain. Integration tests are *.int.spec.ts and run
// through vitest.int.config.ts against the services in docker-compose.test.yml.
// SWC compiles the TypeScript because Nest needs decorator metadata, which
// esbuild (Vite's default) does not emit.
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
    exclude: ['**/*.int.spec.ts', 'node_modules', 'dist'],
  },
});
