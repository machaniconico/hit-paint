import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// sql.js ships a wasm file that must be served; we copy it to /public during build.
export default defineConfig(({ command }) => {
  const production = command === 'build';
  return {
    plugins: [react(production ? { jsxRuntime: 'classic' } : {})],
    ...(production
      ? {
          esbuild: {
            jsx: 'transform' as const,
            jsxFactory: 'ClassicReact.createElement',
            jsxFragment: 'ClassicReact.Fragment',
            jsxInject: "import * as ClassicReact from 'react'",
          },
        }
      : {}),
    resolve: {
      alias: [
        {
          // Zustand v4 imports the legacy shim selector entry (with optional `.js`).
          // React 18+ ships useSyncExternalStore natively, so point only that exact
          // specifier at the package's official selector entry. Its selector and
          // equality logic is identical, but it avoids bundling the shim fallback.
          find: /^use-sync-external-store\/shim\/with-selector(?:\.js)?$/,
          replacement: 'use-sync-external-store/with-selector',
        },
      ],
    },
    build: {
      manifest: true,
      minify: 'terser',
      terserOptions: {
        compress: {
          inline: 1,
          passes: 3,
        },
        format: {
          ascii_only: true,
        },
      },
    },
    optimizeDeps: {
      include: ['sql.js'],
    },
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: ['./test/setup.ts'],
      include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    },
  } as any;
});
