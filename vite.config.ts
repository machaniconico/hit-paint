import {
  defineConfig,
  transformWithEsbuild,
  type Plugin,
  type PluginOption,
} from 'vite';
import { minify } from 'terser';
import react from '@vitejs/plugin-react';

// Vite's default browser target for this project. Chunks are lowered to this
// after using ES2022 only as an intermediate target, so the emitted syntax is
// unchanged while the second minification pass gets a smaller input.
const browserTargets = ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'];

const blockCommentRE = /\/\*[\s\S]*?\*\//g;
const legalNoticeRE = /@license|@preserve|^\/\*!/;

function lowerProductionChunks(expectedPlugins: () => readonly PluginOption[]): Plugin {
  let injectedTarget = false;
  let active = false;

  return {
    name: 'hit-paint-lower-production-chunks',
    apply: 'build',
    config(userConfig, env) {
      if (env.command !== 'build') return;
      const build = userConfig.build ?? {};
      // Leave explicit/custom builds (target, sourcemap, lib, SSR, output)
      // entirely to Vite's normal pipeline.
      if (
        build.sourcemap ||
        build.target !== undefined ||
        build.lib ||
        build.ssr ||
        build.rollupOptions?.output !== undefined ||
        (build.minify !== undefined && build.minify !== 'terser')
      ) {
        return;
      }
      injectedTarget = true;
      const expected = expectedPlugins();
      const plugins = userConfig.plugins ?? [];
      const stockPlugins =
        plugins.length === expected.length &&
        plugins.every((plugin, index) => plugin === expected[index]);
      return {
        build: {
          target: 'es2022' as const,
          ...(stockPlugins &&
          build.modulePreload === undefined &&
          build.polyfillModulePreload === undefined &&
          build.rollupOptions?.input === undefined &&
          build.rollupOptions?.plugins === undefined
            ? {
                // Keep Vite's native modulepreload/rel=preload emission, but
                // omit the startup MutationObserver/fetch polyfill.
                modulePreload: { polyfill: false },
              }
            : {}),
          ...(build.cssTarget === undefined ? { cssTarget: browserTargets } : {}),
        },
      };
    },
    configResolved(config) {
      if (!injectedTarget) return;
      active =
        config.command === 'build' &&
        config.build.target === 'es2022' &&
        config.build.minify === 'terser' &&
        !config.build.sourcemap &&
        !config.build.ssr &&
        !config.build.lib &&
        config.build.rollupOptions.output === undefined;
      if (!active && config.build.target === 'es2022') {
        // Restore Vite's resolved baseline before native lowering starts.
        config.build.target = browserTargets;
      }
    },
    renderChunk: {
      order: 'post',
      async handler(code, chunk, outputOptions) {
        if (!active || outputOptions.format !== 'es') return null;
        const lowered = await transformWithEsbuild(code, chunk.fileName, {
          loader: 'js',
          format: 'esm',
          target: browserTargets,
          charset: 'ascii',
          legalComments: 'inline',
          minify: true,
          sourcemap: false,
        });
        const result = await minify(lowered.code, {
          module: true,
          compress: { inline: 1, passes: 2 },
          format: { ascii_only: true },
        });
        if (result.code == null) {
          throw new Error(
            `[hit-paint-lower-production-chunks] Terser produced no code for ${chunk.fileName}`
          );
        }
        // Keep first-pass notices, including ones esbuild drops because they
        // occur inside an expression (e.g. pako in the PSD chunk).
        const compiled = result.code;
        const missing = (code.match(blockCommentRE) ?? []).filter(
          (notice) => legalNoticeRE.test(notice) && !compiled.includes(notice)
        );
        return {
          code: [...new Set(missing), compiled].join('\n'),
          map: null,
        };
      },
    },
  };
}

// sql.js ships a wasm file that must be served; we copy it to /public during build.
export default defineConfig(({ command }) => {
  const production = command === 'build';
  const plugins: PluginOption[] = [];
  const optimizer = lowerProductionChunks(() => plugins);
  plugins.push(react(production ? { jsxRuntime: 'classic' } : {}), optimizer);
  return {
    plugins,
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
