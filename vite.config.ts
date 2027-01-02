import { version } from './package.json';
import { createHash } from 'node:crypto';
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

const GLSL_REPLACEMENTS = new Map<string, string>([
  ['a_position', 'a'], ['v_uv', 'v'], ['u_backdrop', 'b'], ['u_source', 's'],
  ['u_opacity', 'o'], ['u_blendMode', 'm'], ['outColor', 'c'], ['blendColor', 'f'],
  ['dst', 'd'], ['src', 'r'], ['blended', 'h'], ['mixed', 'i'], ['rgb', 'n'],
  ['b', 'x'], ['s', 'y'], ['sa', 'k'], ['da', 'l'], ['oa', 'p'],
  ['0.0', '0.'], ['0.5', '.5'], ['1.0', '1.'],
]);

// SHA-256 of each shader body, including its trailing newline, with LF endings.
// The substitutions below are valid for these exact shaders. An edit to either
// shader keeps the readable pair and all host bindings until the edit is reviewed.
const SHADER_BODY_HASHES = new Map([
  ['VERTEX_SHADER', '292f7cd1bd8bacc9d5209f56feb94e630b4eb595f3697d2085fc8f7053e67acf'],
  ['FRAGMENT_SHADER', '38635933f02bdd31f69f1a021283589c4a9b39ec4e1f38d35ea758c89ad15560'],
]);

const HOST_QUERIES = [
  ['getAttribLocation', 'a_position'],
  ['getUniformLocation', 'u_backdrop'],
  ['getUniformLocation', 'u_source'],
  ['getUniformLocation', 'u_opacity'],
  ['getUniformLocation', 'u_blendMode'],
] as const;

const COMPOSITOR_MODULE = 'src/platform/browser/gpu-compositor.ts';
const SHADER_DECL_RE = /^const (VERTEX_SHADER|FRAGMENT_SHADER) = `([\s\S]*?)`;$/gm;
const HOST_QUERY_RE = /gl\.(getAttribLocation|getUniformLocation)\(program, '([A-Za-z_][A-Za-z0-9_]*)'\)/g;

function packGlsl(body: string): string {
  const headerEnd = body.indexOf('\n') + 1;
  const statements = body.slice(headerEnd)
    .trim()
    .replace(/\b(?:0\.0|0\.5|1\.0)\b|\.?[A-Za-z_]\w*/g, (token) =>
      GLSL_REPLACEMENTS.get(token) ?? token)
    .replace(/\s*([=<>+*?;:,(){}\/-])\s*/g, '$1');
  return body.slice(0, headerEnd) + statements;
}

function isCompositorModule(id: string, root: string): boolean {
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
  return id.replace(/\\/g, '/') === `${normalizedRoot}/${COMPOSITOR_MODULE}`;
}

function packCompositor(source: string): string | null {
  const declarations = [...source.matchAll(SHADER_DECL_RE)];
  if (declarations.length !== SHADER_BODY_HASHES.size) return null;
  const packed = new Map<string, string>();
  for (const [, name, body] of declarations) {
    if (packed.has(name)) return null;
    const normalized = body.replace(/\r\n/g, '\n');
    const hash = createHash('sha256').update(normalized).digest('hex');
    if (hash !== SHADER_BODY_HASHES.get(name)) return null;
    packed.set(name, packGlsl(normalized));
  }

  if ((source.match(/getAttribLocation/g) ?? []).length !== 1) return null;
  if ((source.match(/getUniformLocation/g) ?? []).length !== 4) return null;
  const queries = [...source.matchAll(HOST_QUERY_RE)];
  const expected = new Set(HOST_QUERIES.map(([call, name]) => `${call}:${name}`));
  const found = queries.map(([, call, name]) => `${call}:${name}`);
  if (found.length !== expected.size || new Set(found).size !== expected.size) return null;
  if (found.some((key) => !expected.has(key))) return null;

  return source
    .replace(SHADER_DECL_RE, (_declaration, name: string) => `const ${name} = \`${packed.get(name)}\`;`)
    .replace(HOST_QUERY_RE, (_query, call: string, name: string) =>
      `gl.${call}(program, '${GLSL_REPLACEMENTS.get(name)}')`);
}

function lowerProductionChunks(expectedPlugins: () => readonly PluginOption[]): Plugin {
  let injectedTarget = false;
  let active = false;
  let stock = false;
  let root = '';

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
      stock =
        stockPlugins &&
        build.modulePreload === undefined &&
        build.polyfillModulePreload === undefined &&
        build.rollupOptions?.input === undefined &&
        build.rollupOptions?.plugins === undefined;
      return {
        build: {
          target: 'es2022' as const,
          ...(stock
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
      root = config.root;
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
    transform: {
      order: 'pre',
      handler(code, id) {
        if (!active || !stock || !isCompositorModule(id, root)) return null;
        return packCompositor(code);
      },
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
    define: { __HITPAINT_VERSION__: JSON.stringify(version) },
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
      // Keep jsdom's internal storage event tasks outside the dock's fake browser clock.
      poolMatchGlobs: [['**/test/acceptance/*-dock.test.ts', 'vmThreads']],
      poolOptions: { vmThreads: { minThreads: 1, maxThreads: 2 } },
      environment: 'jsdom',
      // Acceptance tests read local assets with node:fs and import.meta.url.
      // Keep file URLs intact while retaining the jsdom environment.
      testTransformMode: { ssr: ['**/test/acceptance/**'] },
      setupFiles: ['./test/setup.ts'],
      include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    },
  } as any;
});
