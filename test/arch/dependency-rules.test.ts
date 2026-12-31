// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import type { ViteDevServer } from 'vite';

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src');
const STYLESHEET = /\.(?:css|less|s[ac]ss|styl(?:us)?|pcss|postcss|sss)$/;
const JS_OR_TS = /\.[cm]?[jt]sx?$/;

// Direct dependencies follow the blueprint.
const DEPENDENCIES = {
  types: [],
  core: ['types'],
  domain: ['core'],
  render: ['core'],
  io: ['domain', 'core'],
  state: ['domain', 'core', 'io'],
  platform: ['render'],
  ui: ['state', 'platform'],
} as const satisfies Record<string, readonly string[]>;

type Layer = keyof typeof DEPENDENCIES;
type SourceLayer = Layer | 'entry';

const TOP_LEVEL_LAYER: Record<string, SourceLayer> = {
  types: 'types',
  anim: 'domain',
  color: 'domain',
  tools: 'domain',
  vector: 'domain',
  domain: 'domain',
  // Domain-level filter routines consumed by state and io; core kernels live in core.
  filters: 'domain',
  text: 'domain',
  core: 'core',
  render: 'render',
  io: 'io',
  engine: 'domain',
  state: 'state',
  platform: 'platform',
  ui: 'ui',
  styles: 'ui',
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return JS_OR_TS.test(file) || STYLESHEET.test(file) ? [file] : [];
  });
}

function unwrapParentheses(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
  return expression;
}

function moduleReferences(source: ts.SourceFile) {
  const specs: string[] = source.referencedFiles.map(({ fileName }) => fileName);
  const urls: string[] = [];
  const viteLoads = new Set<string>();
  const unresolved: string[] = [];

  function visit(node: ts.Node) {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      specifier = node.expression;
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapParentheses(node.expression);
      const argument = node.arguments[0] && unwrapParentheses(node.arguments[0]);
      const literal = argument && ts.isStringLiteralLike(argument) ? argument : undefined;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        specifier = literal;
        if (!literal) viteLoads.add('import()');
      } else if (ts.isIdentifier(callee) && callee.text === 'require') {
        specifier = literal;
        if (!literal) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          unresolved.push(`${relative(source.fileName)}:${line + 1} -> require() needs a string literal`);
        }
      }
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
      const [value, base] = node.arguments ?? [];
      if (value && base && ts.isPropertyAccessExpression(base) && base.name.text === 'url' &&
        ts.isMetaProperty(base.expression) && base.expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
        const argument = unwrapParentheses(value);
        if (ts.isStringLiteralLike(argument)) urls.push(argument.text);
        else if (ts.isTemplateExpression(argument)) viteLoads.add('new URL(template, import.meta.url)');
        else {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          unresolved.push(`${relative(source.fileName)}:${line + 1} -> cannot resolve module-relative URL`);
        }
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === 'glob' &&
      ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
      viteLoads.add('import.meta.glob()');
    }
    if (specifier && ts.isStringLiteralLike(specifier)) specs.push(specifier.text);
    ts.forEachChild(node, visit);
  }

  visit(source);
  return { specs, urls, viteLoads, unresolved };
}

function relative(file: string): string {
  return path.relative(SRC, file).split(path.sep).join('/');
}

function areaOf(file: string): string {
  const rel = relative(file);
  if (rel === 'App.tsx') return 'ui';
  return rel.split('/')[0];
}

function layerOf(file: string): SourceLayer | undefined {
  const rel = relative(file);
  if (rel === 'main.tsx' || rel === 'browser-bootstrap.ts' || rel === 'vite-env.d.ts') return 'entry';
  return TOP_LEVEL_LAYER[areaOf(file)];
}

function isAllowed(from: string, to: string): boolean {
  const fromLayer = layerOf(from);
  const toLayer = layerOf(to);
  if (!fromLayer || !toLayer) return false;
  if (toLayer === 'entry') return relative(from) === 'main.tsx' && relative(to) === 'browser-bootstrap.ts';
  if (fromLayer === 'entry') return true;
  return reachesLayer(fromLayer, toLayer);
}

function reachesLayer(from: Layer, to: Layer): boolean {
  return from === to || DEPENDENCIES[from].some((dependency) => reachesLayer(dependency, to));
}

type Graph = Map<string, Set<string>>;

async function createViteGraphServer(): Promise<ViteDevServer> {
  const { createServer } = await import('vite');
  return createServer({
    root: ROOT,
    mode: 'production',
    server: { middlewareMode: true, hmr: false, watch: null, preTransformRequests: false },
    optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'architecture-module-graph',
      configResolved(config) {
        // The project's plugins can register dependencies for prebundling.
        config.optimizeDeps.include = [];
      },
    }],
  });
}

async function readGraph(files: string[]): Promise<{ graph: Graph; unresolved: string[] }> {
  const configPath = path.join(ROOT, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT);
  const cache = ts.createModuleResolutionCache(
    ROOT, (file) => ts.sys.useCaseSensitiveFileNames ? file : file.toLowerCase(), options,
  );
  const graph: Graph = new Map();
  const unresolved: string[] = [];

  const server = await createViteGraphServer();
  // Vite's asset and Worker URL transforms prefer files beside the importer.
  const resolveUrl = server.config.createResolver({ preferRelative: true });
  const publicDir = server.config.publicDir;
  const isAsset = (target: string) => server.config.assetsInclude(target) || /\.(?:wasm|json)$/.test(target);
  const declaredFiles = new Set(files);
  try {
    for (const file of files) {
      const targets = new Set<string>();
      graph.set(file, targets);

      function addTarget(resolved: string, spec: string) {
        const pathname = resolved.split(/[?#]/, 1)[0];
        if (!statSync(pathname, { throwIfNoEntry: false })?.isFile()) {
          unresolved.push(`${relative(file)} -> ${spec}`);
          return;
        }
        const target = realpathSync(pathname);
        if (target.split(path.sep).includes('node_modules')) return;
        if (!target.startsWith(SRC + path.sep)) {
          if (publicDir && target.startsWith(publicDir + path.sep) && isAsset(target)) return;
          unresolved.push(`${relative(file)} -> ${relative(target)} is outside the classified src tree`);
          return;
        }
        if (!declaredFiles.has(target) && !isAsset(target) && !/[?&](?:raw|url)(?:&|$)/.test(spec)) {
          unresolved.push(`${relative(file)} -> ${relative(target)} is missing from the source scan`);
        }
        targets.add(target);
      }

      const references = JS_OR_TS.test(file)
        ? moduleReferences(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true))
        : undefined;
      if (references) {
        unresolved.push(...references.unresolved);
        for (const spec of references.specs) {
          if (isBuiltin(spec)) continue;
          const pathname = spec.split(/[?#]/, 1)[0];
          const { resolvedModule } = ts.resolveModuleName(pathname, file, options, ts.sys, cache);
          // TypeScript includes type-only edges and imports eliminated by the browser transform.
          const target = resolvedModule?.resolvedFileName ?? (await server.pluginContainer.resolveId(spec, file))?.id;
          if (target && path.isAbsolute(target)) addTarget(target, spec);
          else if (!target || spec.startsWith('.') || spec.startsWith('/')) unresolved.push(`${relative(file)} -> ${spec}`);
        }
        for (const spec of references.urls) {
          if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(spec)) continue;
          const pathname = spec.split(/[?#]/, 1)[0];
          const target = await resolveUrl(pathname, file) ??
            (pathname.startsWith('/') ? path.join(publicDir || ROOT, pathname) : path.resolve(path.dirname(file), pathname));
          addTarget(target, spec);
        }
      }

      if (/\.d\.[cm]?ts$/.test(file)) continue;
      try {
        const url = `/src/${relative(file)}`;
        const transformed = await server.transformRequest(url);
        const module = await server.moduleGraph.getModuleByUrl(url);
        if (!transformed || !module) throw new Error('Vite returned no transformed source or module graph');
        if (references?.viteLoads.size) {
          const remaining = moduleReferences(ts.createSourceFile(file, transformed.code, ts.ScriptTarget.Latest, true));
          for (const load of remaining.viteLoads) {
            unresolved.push(`${relative(file)} -> Vite cannot statically resolve ${load}`);
          }
        }
        for (const dependency of module.clientImportedModules) {
          if (dependency.file && !dependency.id?.startsWith('\0')) addTarget(dependency.file, dependency.url);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const loads = [...references?.viteLoads ?? []].join(', ') || 'module';
        unresolved.push(`${relative(file)} -> Vite could not resolve ${loads}: ${message}`);
      }
    }
  } finally {
    await server.close();
  }
  return { graph, unresolved };
}

function findCycle(graph: Graph): string[] | null {
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function visit(file: string): string[] | null {
    if (visited.has(file)) return null;
    if (visiting.has(file)) {
      const stack = [...visiting];
      return [...stack.slice(stack.indexOf(file)), file];
    }

    visiting.add(file);
    for (const target of graph.get(file) ?? []) {
      const cycle = visit(target);
      if (cycle) return cycle;
    }
    visiting.delete(file);
    visited.add(file);
    return null;
  }

  for (const file of graph.keys()) {
    const cycle = visit(file);
    if (cycle) return cycle;
  }
  return null;
}

const files = sourceFiles(SRC);
const { graph, unresolved } = await readGraph(files);

describe('architecture dependency rules', () => {
  it('classifies every source module and resolves local imports', () => {
    expect(files.filter((file) => !layerOf(file)).map(relative)).toEqual([]);
    // Blueprint section 1 assigns styles to the UI, including files consumed
    // inside Vite's CSS transform (composes, @value, url and image-set).
    const misplacedStyles = files.filter((file) => STYLESHEET.test(file) && layerOf(file) !== 'ui');
    expect(misplacedStyles.map(relative), 'Stylesheets belong in src/ui or src/styles').toEqual([]);
    expect(unresolved).toEqual([]);
  });

  it('only allows imports in the declared direction', () => {
    const violations: string[] = [];
    for (const [from, targets] of graph) {
      for (const to of targets) {
        if (!isAllowed(from, to)) violations.push(`${relative(from)} -> ${relative(to)}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps the headless compiler closure free of browser code and types', () => {
    const configPath = path.join(ROOT, 'tsconfig.headless.json');
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    const { fileNames, options } = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT);
    const roots = new Set(fileNames);
    const required = files.filter((file) => JS_OR_TS.test(file) && (
      /^(types|core|domain|state)\//.test(relative(file)) || relative(file) === 'render/stage-port.ts'),
    );
    expect(required.filter((file) => !roots.has(file)).map(relative)).toEqual([]);
    expect(required.some((file) => relative(file) === 'render/stage-port.ts')).toBe(true);

    const compilerFiles = ts.createProgram(fileNames, options).getSourceFiles();
    const browserFiles = compilerFiles.map((file) => file.fileName).filter((file) =>
      /^(platform\/browser|ui|styles)\//.test(relative(file)) ||
      ['App.tsx', 'main.tsx', 'browser-bootstrap.ts'].includes(relative(file)) ||
      /^lib\.(dom|webworker)(\.|$)/.test(path.basename(file)),
    );
    expect(browserFiles.map(relative)).toEqual([]);
  });

  it('borrows the presenter context and loads watercolor only from browser code', () => {
    const gpu = path.join(SRC, 'platform/browser/gpu-watercolor.ts');
    expect(readFileSync(gpu, 'utf8')).not.toMatch(/\bgetContext\b/);
    for (const [file, edges] of graph) {
      if (!edges.has(gpu)) continue;
      expect(relative(file)).toMatch(/^(ui|platform\/browser)\//);
      expect(readFileSync(file, 'utf8')).not.toMatch(/\bfrom\s*['"][^'"]*gpu-watercolor['"]/);
    }
  });

  it('has zero import/re-export cycles', () => {
    expect(findCycle(graph)?.map(relative).join(' -> ') ?? null).toBeNull();
  });
});
