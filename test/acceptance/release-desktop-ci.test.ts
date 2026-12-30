// @vitest-environment node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stageWindowsRelease } from '../../scripts/stage-windows-release';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(import.meta.url);

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  shell?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Job = {
  'runs-on': string;
  needs?: string | string[];
  permissions?: unknown;
  if?: string;
  env?: Record<string, string>;
  steps: Step[];
};
type Workflow = {
  on: { push: { tags: string[] }; workflow_dispatch: null | Record<string, unknown> };
  permissions: unknown;
  concurrency: unknown;
  env?: Record<string, string>;
  jobs: Record<string, Job>;
};

// Use the project parser when present. The S7 fallback handles the workflow's
// block mappings/sequences, flow collections, and literal/folded run blocks.
function parseWorkflow(source: string): Workflow {
  let yamlPath: string | undefined;
  try {
    yamlPath = require.resolve('yaml');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
  }
  if (yamlPath) return require(yamlPath).parse(source) as Workflow;

  const lines = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  let index = 0;
  const indentation = (line: string) => line.length - line.trimStart().length;
  const skipBlank = () => {
    while (index < lines.length && /^(\s*|\s*#.*)$/.test(lines[index])) index += 1;
  };
  // Quoted strings are single tokens, including doubled YAML single quotes.
  const tokens = (value: string) => value.match(/"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[\s\S]/g) ?? [];
  function uncomment(value: string): string {
    let result = '';
    for (const token of tokens(value)) {
      if (token === '#' && (result === '' || /\s$/.test(result))) break;
      result += token;
    }
    return result.trimEnd();
  }

  function scalar(value: string): unknown {
    value = value.trim();
    if (value.startsWith('[') || value.startsWith('{')) {
      const sequence = value[0] === '[';
      if (!value.endsWith(sequence ? ']' : '}')) throw new Error(`Invalid flow collection: ${value}`);
      const parts: string[] = [];
      let part = '';
      let depth = 0;
      for (const token of tokens(value.slice(1, -1))) {
        if (token === ',' && depth === 0) {
          parts.push(part);
          part = '';
        } else {
          if (token === '[' || token === '{') depth += 1;
          if (token === ']' || token === '}') depth -= 1;
          part += token;
        }
      }
      if (part.trim()) parts.push(part);
      return sequence
        ? parts.map(scalar)
        : Object.fromEntries(parts.map((entry) => {
          const [key, child] = pair(entry.trim());
          return [key, scalar(child)];
        }));
    }
    if (value.startsWith('"') && value.endsWith('"')) return JSON.parse(value);
    if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
    if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
    if (/^(null|~)?$/i.test(value)) return null;
    if (/^-?\d+$/.test(value)) return Number(value);
    if (/^[*&!]/.test(value)) throw new Error(`Unsupported YAML scalar: ${value}`);
    return value;
  }

  function pair(line: string): [string, string] {
    const match = /^("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^:]+):(?:\s+|$)(.*)$/.exec(line);
    if (!match) throw new Error(`Expected a YAML mapping entry: ${line}`);
    return [String(scalar(match[1])), match[2]];
  }

  function valueAfter(text: string, parentIndent: number, allowIndentless = false): unknown {
    if (/^[|>][-+1-9]{0,2}$/.test(text)) {
      const content: string[] = [];
      let end = index;
      while (end < lines.length && (!lines[end].trim() || indentation(lines[end]) > parentIndent)) end += 1;
      const indicator = /[1-9]/.exec(text);
      const firstContent = lines.slice(index, end).find((line) => line.trim());
      const indent = indicator ? parentIndent + Number(indicator[0]) : indentation(firstContent ?? '');
      while (index < end) {
        content.push(lines[index].slice(indent));
        index += 1;
      }
      let block = content.join('\n');
      if (text.startsWith('>')) {
        block = block.replace(/([^\n])\n(?=\S)/g, '$1 ').replace(/(\S)\n\n(?=\S)/g, '$1\n');
      }
      if (text.includes('+')) return block;
      block = block.replace(/\n+$/, '');
      return text.includes('-') || !block ? block : `${block}\n`;
    }
    if (text) return scalar(text);
    skipBlank();
    if (index === lines.length) return null;
    const childIndent = indentation(lines[index]);
    if (childIndent > parentIndent
      || (allowIndentless && childIndent === parentIndent && /^-(?:\s|$)/.test(lines[index].trimStart()))) {
      return collection(childIndent);
    }
    return null;
  }

  function collection(indent: number): unknown {
    const sequence = /^-(?:\s|$)/.test(lines[index].trimStart());
    const items: unknown[] = [];
    const entries = new Map<string, unknown>();
    while (index < lines.length && indentation(lines[index]) === indent) {
      const line = uncomment(lines[index].slice(indent));
      const item = /^-(\s+|$)(.*)$/.exec(line);
      if (sequence !== Boolean(item)) break;
      if (item) {
        const [, spaces, text] = item;
        if (/^(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^:[{]+):(?:\s|$)/.test(text)) {
          const itemIndent = indent + 1 + spaces.length;
          lines[index] = ' '.repeat(itemIndent) + text;
          items.push(collection(itemIndent));
        } else {
          index += 1;
          items.push(valueAfter(text, indent));
        }
      } else {
        index += 1;
        const [key, text] = pair(line);
        if (entries.has(key)) throw new Error(`Duplicate YAML key: ${key}`);
        entries.set(key, valueAfter(text, indent, true));
      }
      skipBlank();
    }
    return sequence ? items : Object.fromEntries(entries);
  }

  skipBlank();
  const result = collection(0);
  if (index !== lines.length) throw new Error(`Unexpected YAML at line ${index + 1}`);
  return result as Workflow;
}

const platforms = ['windows', 'linux', 'macos'] as const;
type Platform = typeof platforms[number];
type StagedDirs = Record<Platform, string>;
type GhResult = { exitCode: number; stdout: string; stderr: string };
type GhRunner = (args: readonly string[]) => Promise<GhResult>;

type ReleaseModules = {
  'stage-release-assets': {
    stageReleaseAssets(platform: Platform, bundleRoot: string, stagingDir: string): Promise<void>;
    collectReleaseAssets(stagedDirs: Readonly<StagedDirs>, releaseDir: string): Promise<void>;
    writeReleaseChecksums(releaseDir: string): Promise<void>;
  };
  'check-release-version': {
    checkReleaseVersion(repoRoot: string, releaseTag: string): Promise<void>;
  };
  'publish-release': {
    publishRelease(options: {
      repoRoot: string; releaseDir: string; tag: string; repo: string; gh?: GhRunner;
    }): Promise<void>;
  };
};

// Load each public module in its own tests so missing S8 modules do not prevent
// Vitest from reporting workflow failures or running the Windows compatibility test.
function loadReleaseModule<T extends keyof ReleaseModules>(name: T): Promise<ReleaseModules[T]> {
  return import(/* @vite-ignore */ `../../scripts/${name}.ts`);
}

const versionGate = "startsWith(github.ref, 'refs/tags/v')";
const tagEnv = '${{ github.ref_name }}';
const repoEnv = '${{ github.repository }}';
const artifactName = (platform: Platform) => `hit-paint-ex-${platform}`;
const action = (step: Step, name: string) => step.uses?.split('@')[0] === `actions/${name}`;
const script = (filename: string) => new RegExp(String.raw`(?:^|[/\\\s'"])${filename.replace('.', '\\.')}['"]?(?=\s|$)`);

function workflow(): Workflow {
  return parseWorkflow(readFileSync(join(repoRoot, '.github/workflows/release-desktop.yml'), 'utf8'));
}

function requiredJob(release: Workflow, name: string): Job {
  expect(release.jobs, name).toHaveProperty(name);
  return release.jobs[name];
}

function onlyStep(job: Job, predicate: (step: Step) => unknown, description: string): Step {
  const matches = job.steps.filter(predicate);
  expect(matches, description).toHaveLength(1);
  return matches[0];
}

function condition(value?: string): string | undefined {
  return value?.replace(/^\s*\$\{\{\s*([\s\S]*?)\s*\}\}\s*$/, '$1').trim();
}

function expectSuccessOnly(step: Step) {
  expect([undefined, 'success()']).toContain(condition(step.if));
}

function command(step: Step): string {
  return step.run?.trim().replace(/[ \t]+/g, ' ') ?? '';
}

function scriptStep(job: Job, filename: string, subcommand?: string): Step {
  return onlyStep(job, (step) => {
    const match = script(filename).exec(command(step));
    return match && (!subcommand || command(step).slice(match.index + match[0].length).trim().split(/\s+/)[0] === subcommand);
  }, [filename, subcommand].filter(Boolean).join(' '));
}

function scriptPaths(step: Step, filename: string, env: Record<string, string>): string[] {
  const args = command(step).split(script(filename))[1].trim().match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
  return args.slice(1).map((arg) => {
    if (/\$(?:env:|\{)?\w/.test(arg)) expect(arg, 'quote shell variables used as inputs').toMatch(/^".*"$/);
    return workflowPath(arg, env);
  });
}

function workflowPath(path: unknown, env: Record<string, string>): string {
  expect(typeof path).toBe('string');
  return (path as string).replace(/^(['"])(.*)\1$/, '$2')
    .replace(/\$\{\{\s*env\.(\w+)\s*\}\}|\$env:(\w+)|\$\{(\w+)\}|\$(\w+)/g,
      (match, actions, pwsh, braced, shell) => env[actions ?? pwsh ?? braced ?? shell] ?? match)
    .replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function expectAptDependencies(job: Job): Step {
  const apt = onlyStep(job, (step) => /\bapt(?:-get)?\s+install\b/.test(step.run ?? ''), 'apt install');
  const packages = command(apt).replace(/\\\n/g, ' ')
    .match(/\bapt(?:-get)?\s+install\b[^\n]*/)?.[0].split(/\s+/);
  expect(packages).toEqual(expect.arrayContaining([
    'libwebkit2gtk-4.1-dev', 'libgtk-3-dev', 'libayatana-appindicator3-dev', 'librsvg2-dev', 'patchelf',
  ]));
  return apt;
}

function expectStepOrder(job: Job, steps: Step[]) {
  const positions = steps.map((step) => job.steps.indexOf(step));
  expect(positions).toEqual([...new Set(positions)].sort((a, b) => a - b));
}

describe('desktop release workflow', () => {
  it('runs all existing verification checks after the tag version gate', () => {
    const release = workflow();
    const verify = requiredJob(release, 'verify');
    expect(verify['runs-on']).toBe('ubuntu-latest');
    const install = onlyStep(verify, (step) => step.name === 'Install dependencies' && command(step) === 'npm ci', 'Install dependencies');
    const gate = scriptStep(verify, 'check-release-version.ts');
    const checks = [
      'npm run typecheck', 'npm run check:headless', 'npm run test:arch', 'npm test',
      'npm run build', 'npm run check:initial-js', 'cargo test --manifest-path src-tauri/Cargo.toml',
    ].map((run) => onlyStep(verify, (step) => command(step) === run, run));
    expect(checks[0].name).toBe('Typecheck');
    expect(verify.steps.slice(verify.steps.indexOf(install), verify.steps.indexOf(install) + 3))
      .toEqual([install, gate, checks[0]]);
    expect(condition(gate.if)).toBe(versionGate);
    expect({ ...release.env, ...verify.env, ...gate.env }.RELEASE_TAG).toBe(tagEnv);
    for (const step of [install, ...checks]) expectSuccessOnly(step);
    expectStepOrder(verify, [
      onlyStep(verify, (step) => action(step, 'checkout'), 'checkout'), install, gate,
    ]);
    expectStepOrder(verify, [expectAptDependencies(verify), install]);
    expectStepOrder(verify, [onlyStep(verify, (step) => action(step, 'setup-node'), 'setup-node'), install]);
    for (const check of checks) expectStepOrder(verify, [gate, check]);
  });

  it('builds and uploads the required bundles on each native runner', () => {
    const release = workflow();
    const bundles = { windows: 'nsis,msi', linux: 'appimage,deb', macos: 'dmg' };
    for (const platform of platforms) {
      const job = requiredJob(release, `build-${platform}`);
      const runner = job['runs-on'];
      if (platform === 'linux') expect(runner).toMatch(/^ubuntu-\d{2}\.04$/);
      else expect(runner).toBe(`${platform}-latest`);
      expect([job.needs].flat()).toEqual(['verify']);
      const install = onlyStep(job, (step) => command(step) === 'npm ci', 'npm ci');
      const frontend = onlyStep(job, (step) => command(step) === 'npm run build', 'npm run build');
      const tauri = onlyStep(job, (step) => command(step).includes('@tauri-apps/cli'), 'Tauri build');
      expect(command(tauri).replace(/['"]/g, '')).toBe(`npx --yes @tauri-apps/cli@^2 build --bundles ${bundles[platform]}`);
      const stage = scriptStep(job, 'stage-release-assets.ts', 'stage');
      const upload = onlyStep(job, (step) => action(step, 'upload-artifact'), 'artifact upload');
      const env = { ...release.env, ...job.env };
      const args = scriptPaths(stage, 'stage-release-assets.ts', { ...env, ...stage.env });
      expect(args.slice(0, 2)).toEqual([platform, 'src-tauri/target/release/bundle']);
      expect(args).toHaveLength(3);
      expect(args[2]).toBeTruthy();
      expect(args[2]).not.toMatch(/[$*?]/);
      expect(upload.with?.name).toBe(artifactName(platform));
      expect(upload.with?.['if-no-files-found']).toBe('error');
      expect(workflowPath(upload.with?.path, { ...env, ...upload.env })).toBe(args[2]);
      expectStepOrder(job, [install, frontend, tauri, stage, upload]);
      if (platform === 'linux') expectStepOrder(job, [expectAptDependencies(job), install]);
      for (const step of [job, install, frontend, tauri, stage, upload]) expectSuccessOnly(step);
    }
  });

  it('signs both Windows installer types before staging when both secrets exist', () => {
    const { jobs, env } = workflow();
    const job = jobs['build-windows'];
    const signer = onlyStep(job, (step) => step.env?.WINDOWS_CERT_PFX_BASE64, 'Authenticode signer');
    const enabled = condition({ ...env, ...job.env, ...signer.env }.WINDOWS_SIGNING_ENABLED);
    expect(enabled?.replace(/^\((.*)\)$/, '$1').split(/\s*&&\s*/).sort()).toEqual([
      "secrets.WINDOWS_CERT_PASSWORD != ''",
      "secrets.WINDOWS_CERT_PFX_BASE64 != ''",
    ]);
    expect(condition(signer.if)).toBe("env.WINDOWS_SIGNING_ENABLED == 'true'");
    expect(signer.shell ?? 'pwsh').toBe('pwsh');
    const body = signer.run ?? '';
    expect(body).toMatch(/\*\.exe\b/i);
    expect(body).toMatch(/\*\.msi\b/i);
    expect(body).toMatch(/\bsigntool(?:\.exe)?\b[\s\S]*\bsign\b/i);
    expect(body).toMatch(/try\s*\{[\s\S]+finally\s*\{[\s\S]*?Remove-Item\s+-LiteralPath\s+\$pfx\b/i);
    expect(body).toMatch(/if\s*\([^\n]*\$LASTEXITCODE[^\n]*\)\s*\{\s*(?:throw|exit)\b/i);
    expectStepOrder(job, [
      onlyStep(job, (step) => command(step).includes('@tauri-apps/cli'), 'Tauri build'), signer,
      scriptStep(job, 'stage-release-assets.ts', 'stage'),
      onlyStep(job, (step) => action(step, 'upload-artifact'), 'artifact upload'),
    ]);
  });

  it('limits release write access to successful version-tag publishes', () => {
    const release = workflow();
    const publish = release.jobs['publish-release'];
    const prerequisites = ['verify', ...platforms.map((platform) => `build-${platform}`)];
    expect(Object.keys(release.jobs).sort()).toEqual([...prerequisites, 'publish-release'].sort());
    expect(release.on.push.tags).toEqual(['v*']);
    expect(release.on).toHaveProperty('workflow_dispatch');
    expect(release.on.workflow_dispatch ?? {}).not.toHaveProperty('inputs');
    expect(release.permissions).toEqual({ contents: 'read' });
    expect(release.concurrency).toEqual({ group: 'release-${{ github.ref }}', 'cancel-in-progress': false });
    for (const id of prerequisites) expect(release.jobs[id]).not.toHaveProperty('permissions');
    expect(publish.permissions).toEqual({ contents: 'write' });
    expect(publish['runs-on']).toBe('ubuntu-latest');
    expect([publish.needs].flat().sort()).toEqual(prerequisites.sort());
    // A manual rerun on a v-tag uses the same publish path as the tag push.
    expect(condition(publish.if)).toBe(versionGate);
    for (const [id, job] of Object.entries(release.jobs)) {
      for (const unit of [job, ...job.steps]) {
        expect(unit).not.toHaveProperty('continue-on-error');
        expect(condition(unit.if) ?? '').not.toMatch(/\b(?:always|failure)\s*\(|!\s*cancelled\s*\(/);
      }
      for (const step of job.steps) {
        if (action(step, 'checkout')) expect(step.with?.['persist-credentials']).toBe(false);
        if (id === 'publish-release' && step.uses) expect(step.uses).toMatch(/^actions\//);
      }
    }
  });

  it('passes dynamic values without interpolating shell source', () => {
    const release = workflow();
    const job = requiredJob(release, 'publish-release');
    const publish = scriptStep(job, 'publish-release.ts', 'publish');
    expect({ ...release.env, ...job.env, ...publish.env }).toMatchObject({ RELEASE_TAG: tagEnv, RELEASE_REPO: repoEnv });
    expect(['${{ github.token }}', '${{ secrets.GITHUB_TOKEN }}']).toContain(publish.env?.GH_TOKEN);
    const signingNames = ['WINDOWS_CERT_PFX_BASE64', 'WINDOWS_CERT_PASSWORD'];
    const signer = onlyStep(release.jobs['build-windows'], (step) => step.env?.WINDOWS_CERT_PFX_BASE64, 'Authenticode signer');
    for (const name of signingNames) expect(signer.env?.[name]).toBe('${{ secrets.' + name + ' }}');
    for (const scope of [release, ...Object.values(release.jobs)]) {
      for (const name of ['GH_TOKEN', ...signingNames]) expect(scope.env ?? {}).not.toHaveProperty(name);
    }
    for (const job of Object.values(release.jobs)) {
      for (const step of job.steps) {
        expect(step.run ?? '').not.toMatch(/\$\{\{|\beval\b|\bInvoke-Expression\b/i);
        if (step !== publish) expect(step.env ?? {}).not.toHaveProperty('GH_TOKEN');
        if (step !== signer) for (const name of signingNames) expect(step.env ?? {}).not.toHaveProperty(name);
      }
    }
  });

  it('feeds the same run’s three artifacts through assembly before publishing', () => {
    const release = workflow();
    const job = requiredJob(release, 'publish-release');
    const downloads = job.steps.filter((step) => action(step, 'download-artifact'));
    expect(downloads).toHaveLength(3);
    const env = { ...release.env, ...job.env };
    const downloadPaths = platforms.map((platform) => {
      const download = onlyStep(job,
        (step) => action(step, 'download-artifact') && step.with?.name === artifactName(platform),
        artifactName(platform));
      for (const key of ['run-id', 'repository', 'github-token', 'pattern', 'artifact-ids']) {
        expect(download.with).not.toHaveProperty(key);
      }
      const path = workflowPath(download.with?.path, { ...env, ...download.env });
      expect(path).toBeTruthy();
      return path;
    });
    expect(new Set(downloadPaths).size).toBe(3);
    const assemble = scriptStep(job, 'stage-release-assets.ts', 'assemble');
    const publish = scriptStep(job, 'publish-release.ts', 'publish');
    const args = scriptPaths(assemble, 'stage-release-assets.ts', { ...env, ...assemble.env });
    expect(args).toHaveLength(4);
    expect(args.slice(0, 3)).toEqual(downloadPaths);
    expect(args[3]).toBeTruthy();
    expect(downloadPaths).not.toContain(args[3]);
    expect(scriptPaths(publish, 'publish-release.ts', { ...env, ...publish.env })).toEqual([args[3]]);
    for (const step of [...downloads, assemble, publish]) expectSuccessOnly(step);
    for (const download of downloads) expectStepOrder(job, [download, assemble, publish]);
  });

  it('declares bundle icons for Windows, macOS and Linux', () => {
    const tauriRoot = join(repoRoot, 'src-tauri');
    const { bundle } = JSON.parse(readFileSync(join(tauriRoot, 'tauri.conf.json'), 'utf8')) as {
      bundle: { icon: string[] };
    };
    expect(bundle.icon.map((icon) => extname(icon).toLowerCase())).toEqual(
      expect.arrayContaining(['.ico', '.icns', '.png']),
    );
    for (const icon of bundle.icon) expect(statSync(join(tauriRoot, icon)).isFile(), icon).toBe(true);
  });
});

const tag = 'v0.4.0';
const repo = 'example/hit-paint';
const sumsName = 'SHA256SUMS.txt';
const payload = {
  windows: { 'Z Installer.EXE': Buffer.from([0, 255, 9]), 'a Setup.msi': Buffer.from('MSI\r\n') },
  linux: { 'B Desktop.AppImage': Buffer.from([128, 0, 10]), 'b Desktop.deb': Buffer.from('DEB\n') },
  macos: { 'M Desktop.DmG': Buffer.from('DMG\0') },
};
const normalize = (name: string) => name.replaceAll(' ', '.');

function putFiles(directory: string, files: Record<string, string | Buffer>) {
  mkdirSync(directory, { recursive: true });
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(directory, name), contents);
  return directory;
}

function manifests(root: string, version: unknown = '0.4.0') {
  putFiles(root, { 'package.json': JSON.stringify({ version }) });
  putFiles(join(root, 'src-tauri'), {
    'tauri.conf.json': JSON.stringify({ version }),
    'Cargo.toml': `[package]\nname = "fixture"\nversion = ${JSON.stringify(version)}\n`,
  });
}

const installers = Object.fromEntries(platforms.flatMap((platform) =>
  Object.entries(payload[platform]).map(([name, contents]) => [normalize(name), contents])));
const installerNames = Object.keys(installers).sort();
const checksumBytes = Buffer.from(installerNames.map((name) =>
  `${createHash('sha256').update(installers[name]).digest('hex')}  ${name}\n`).join(''));

function stagedInputs(root: string): StagedDirs {
  return {
    windows: putFiles(join(root, 'windows'), payload.windows),
    linux: putFiles(join(root, 'linux'), payload.linux),
    macos: putFiles(join(root, 'macos'), payload.macos),
  };
}

function mergedFixture(root: string): string {
  return putFiles(join(root, 'merged release $assets'), { ...installers, [sumsName]: checksumBytes });
}

function expectFiles(directory: string, files: Record<string, Buffer>) {
  expect(readdirSync(directory).sort()).toEqual(Object.keys(files).sort());
  for (const [name, contents] of Object.entries(files)) {
    expect(lstatSync(join(directory, name)).isFile(), name).toBe(true);
    expect(readFileSync(join(directory, name)), name).toEqual(contents);
  }
}

function expectAbsent(path: string) {
  expect(() => lstatSync(path), path).toThrow(/ENOENT/);
}

async function expectNoOutput(operation: Promise<void>, path: string) {
  await expect(operation).rejects.toBeInstanceOf(Error);
  expectAbsent(path);
}

function cli(root: string, filename: string, args: string[], overrides: Record<string, string> = {}) {
  const env = { ...process.env };
  for (const key of ['RELEASE_TAG', 'RELEASE_REPO', 'GH_TOKEN', 'GITHUB_TOKEN', 'RELEASE_STAGING_DIR']) delete env[key];
  return new Promise<{ status: number; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [
      require.resolve('vite-node/vite-node.mjs'), '--script', join(repoRoot, 'scripts', filename), ...args,
    ], { cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 8_000 }, (error, _stdout, stderr) => {
      if (!error) resolve({ status: 0, stderr });
      else if (typeof error.code === 'number') resolve({ status: error.code, stderr });
      else reject(error);
    });
  });
}

function ghResult(exitCode = 0, stdout = '', stderr = ''): GhResult {
  return { exitCode, stdout, stderr };
}

const viewArgs = ['release', 'view', tag, '--repo', repo, '--json', 'isDraft,assets'];
const missingRelease = ghResult(1, '', 'release not found');
const existingRelease = (isDraft: boolean, names = [installerNames[0]]) =>
  ghResult(0, JSON.stringify({ isDraft, assets: names.map((name) => ({ name })) }));

function createArgs(releaseDir: string) {
  return [
    'release', 'create', tag, ...[...installerNames, sumsName].map((name) => join(releaseDir, name)),
    '--repo', repo, '--verify-tag', '--title', `HIT Paint EX ${tag}`, '--notes', `Automated desktop release ${tag}`,
  ];
}

function uploadArgs(releaseDir: string) {
  return [
    'release', 'upload', tag, ...[...installerNames, sumsName].map((name) => join(releaseDir, name)),
    '--repo', repo, '--clobber',
  ];
}

describe('desktop release scripts', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hit-paint-desktop-ci-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('requires an exact match across the tag and three manifest versions', async () => {
    const { checkReleaseVersion } = await loadReleaseModule('check-release-version');
    manifests(root);
    await expect(checkReleaseVersion(root, tag)).resolves.toBeUndefined();
    const cargo = join(root, 'src-tauri', 'Cargo.toml');
    writeFileSync(cargo, '[workspace.package]\r\nversion = "9.9.9"\r\n[package]\r\nversion = "0.4.0"\r\n');
    await expect(checkReleaseVersion(root, tag)).resolves.toBeUndefined();
    manifests(root, '0.4.0-rc.1-alpha');
    await expect(checkReleaseVersion(root, 'v0.4.0-rc.1-alpha')).resolves.toBeUndefined();

    for (const path of ['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml']) {
      const file = join(root, path);
      const filename = new RegExp(basename(path).replace('.', '\\.'), 'i');
      const isCargo = path.endsWith('.toml');
      const invalidContents = isCargo ? [
        '[package]\nversion = "0.4.1"\n',
        'version = "0.4.0"\n',
        '[package]\nname = "no-version"\n',
        '[package]\nversion = 1\n',
        '[package]\nversion.workspace = true\n',
        '[package]\nname = "wrong-table"\n[dependencies]\nversion = "0.4.0"\n',
      ] : ['{"version":"0.4.1"}', '{}', '{"version":4}', '{"version":null}', '{"version":'];
      for (const contents of invalidContents) {
        manifests(root);
        writeFileSync(file, contents);
        await expect(checkReleaseVersion(root, tag), `${path}: ${contents}`)
          .rejects.toThrow(filename);
      }
      rmSync(file);
      await expect(checkReleaseVersion(root, tag), `missing ${path}`)
        .rejects.toThrow(filename);
    }

    manifests(root);
    for (const invalidTag of ['', '0.4.0', 'V0.4.0', 'v0.4.1', 'refs/tags/v0.4.0', 'v0.4.0\n', ' v0.4.0']) {
      await expect(checkReleaseVersion(root, invalidTag), invalidTag).rejects.toThrow(/tag/i);
    }
    for (const invalidVersion of [
      '0.4', '00.4.0', '0.04.0', '0.4.00', '0.4.0-01', '0.4.0-rc.01', '0.4.0-', '0.4.0-rc..1', '0.4.0+build',
    ]) {
      manifests(root, invalidVersion);
      await expect(checkReleaseVersion(root, `v${invalidVersion}`), invalidVersion).rejects.toThrow(/version|tag/i);
    }
  });

  it('stages supported installers with normalized names and unchanged bytes', async () => {
    const { stageReleaseAssets } = await loadReleaseModule('stage-release-assets');
    for (const platform of platforms) {
      const bundleRoot = join(root, 'bundle', platform);
      const stagingDir = join(root, platform);
      const files = Object.entries(payload[platform]);
      for (const [index, [name, contents]] of files.entries()) {
        putFiles(join(bundleRoot, platform, String(index)), { [name]: contents });
      }
      putFiles(join(bundleRoot, 'extras'), { 'ignored.txt': '', 'unused.zip': 'archive' });
      for (const other of platforms.filter((candidate) => candidate !== platform)) {
        putFiles(join(bundleRoot, 'extras'), payload[other]);
      }
      await stageReleaseAssets(platform, bundleRoot, stagingDir);
      expectFiles(stagingDir, Object.fromEntries(files.map(([name, contents]) => [normalize(name), contents])));
      for (const [index, [name, contents]] of files.entries()) {
        expect(readFileSync(join(bundleRoot, platform, String(index), name))).toEqual(contents);
      }
    }
  });

  it('excludes Tauri AppImage helper binaries from staged Linux bundles', async () => {
    const { stageReleaseAssets } = await loadReleaseModule('stage-release-assets');
    const helpers = {
      'linuxdeploy-07333c6-x86_64.AppImage': 'linuxdeploy helper',
      'linuxdeploy-plugin-appimage.AppImage': 'appimage plugin helper',
      'linuxdeploy.x86_64.AppImage': 'linuxdeploy helper',
      'linuxdeploy_x86_64.AppImage': 'linuxdeploy helper',
      'linuxdeploy.AppImage': 'linuxdeploy helper',
      'appimagetool-x86_64.AppImage': 'appimagetool helper',
      'appimagetool.x86_64.AppImage': 'appimagetool helper',
      'appimagetool_x86_64.AppImage': 'appimagetool helper',
      'appimagetool.AppImage': 'appimagetool helper',
    };
    const bundleRoot = join(root, 'linux-bundle');
    putFiles(join(bundleRoot, 'appimage'), { ...payload.linux, ...helpers });
    const stagingDir = join(root, 'linux-staged');
    await stageReleaseAssets('linux', bundleRoot, stagingDir);
    expectFiles(stagingDir, Object.fromEntries(
      Object.entries(payload.linux).map(([name, contents]) => [normalize(name), contents]),
    ));

    const output = join(root, 'helpers-only-output');
    const helpersOnly = putFiles(join(root, 'helpers-only'), helpers);
    await expect(stageReleaseAssets('linux', helpersOnly, output)).rejects.toThrow(/Missing installers.*\.appimage/);
    expectAbsent(output);

    const missingAppImage = putFiles(join(root, 'missing-appimage'), {
      'hit.deb': 'deb installer',
      'linuxdeploy_x86_64.AppImage': helpers['linuxdeploy_x86_64.AppImage'],
    });
    await expect(stageReleaseAssets('linux', missingAppImage, output)).rejects.toThrow(/Missing installers.*\.appimage/);
    expectAbsent(output);
  });

  it('rejects missing installers and invalid artifact contents', async () => {
    const { stageReleaseAssets, collectReleaseAssets } = await loadReleaseModule('stage-release-assets');
    const output = join(root, 'output');
    const empty = putFiles(join(root, 'empty'), {});
    await expectNoOutput(stageReleaseAssets('linux', empty, output), output);
    await expectNoOutput(stageReleaseAssets('other' as Platform, empty, output), output);
    const inputFile = join(putFiles(join(root, 'file-root'), { 'input.txt': 'file' }), 'input.txt');
    await expectNoOutput(stageReleaseAssets('windows', inputFile, output), output);
    await expectNoOutput(stageReleaseAssets('macos', join(root, 'absent'), output), output);

    for (const platform of platforms) {
      for (const name of Object.keys(payload[platform])) {
        const inputs = stagedInputs(root);
        rmSync(join(inputs[platform], name));
        await expectNoOutput(stageReleaseAssets(platform, inputs[platform], output), output);
        await expectNoOutput(collectReleaseAssets(inputs, output), output);
      }
    }
    const inputs = stagedInputs(root);
    for (const invalid of [
      { ...inputs, windows: empty },
      { ...inputs, linux: join(root, 'absent') },
      { ...inputs, macos: inputFile },
      { windows: inputs.windows, linux: inputs.linux },
      { ...inputs, extra: inputs.windows },
      { ...inputs, macos: 42 },
    ]) {
      await expectNoOutput(collectReleaseAssets(invalid as StagedDirs, output), output);
    }
    for (const [name, contents] of [['unexpected.txt', 'extra'], ['extra.dmg', 'wrong platform'], [sumsName, 'old']]) {
      const extra = join(inputs.windows, name);
      writeFileSync(extra, contents);
      await expectNoOutput(collectReleaseAssets(inputs, output), output);
      rmSync(extra);
    }
    mkdirSync(join(inputs.linux, 'subdirectory'));
    await expectNoOutput(collectReleaseAssets(inputs, output), output);
    rmSync(join(inputs.linux, 'subdirectory'), { recursive: true });
    mkdirSync(output);
    await expect(stageReleaseAssets('windows', inputs.windows, output)).rejects.toBeInstanceOf(Error);
    await expect(collectReleaseAssets(inputs, output)).rejects.toBeInstanceOf(Error);
    expect(readdirSync(output)).toEqual([]);
  });

  it('rejects filename collisions before copying assets', async () => {
    const { stageReleaseAssets, collectReleaseAssets } = await loadReleaseModule('stage-release-assets');
    const output = join(root, 'output');
    for (const [index, secondName] of ['Z Installer.EXE', 'z installer.exe', 'Z.Installer.EXE'].entries()) {
      const bundle = join(root, `bundle-${index}`);
      putFiles(join(bundle, 'first'), payload.windows);
      putFiles(join(bundle, 'second'), { [secondName]: 'collision' });
      await expectNoOutput(stageReleaseAssets('windows', bundle, output), output);
      expect(readFileSync(join(bundle, 'first', 'Z Installer.EXE'))).toEqual(payload.windows['Z Installer.EXE']);
      expect(readFileSync(join(bundle, 'second', secondName), 'utf8')).toBe('collision');
    }
    const inputs = stagedInputs(root);
    for (const duplicate of ['Z.Installer.EXE', 'Z.Installer.exe']) {
      const collision = join(inputs.windows, duplicate);
      writeFileSync(collision, 'collision');
      await expectNoOutput(collectReleaseAssets(inputs, output), output);
      rmSync(collision);
    }
    // A duplicate across platforms necessarily also has the wrong platform extension.
    writeFileSync(join(inputs.linux, 'z.installer.exe'), 'cross-artifact collision');
    await expectNoOutput(collectReleaseAssets(inputs, output), output);
    expect(readFileSync(join(inputs.windows, 'Z Installer.EXE'))).toEqual(payload.windows['Z Installer.EXE']);
    expect(readFileSync(join(inputs.linux, 'z.installer.exe'), 'utf8')).toBe('cross-artifact collision');
  });

  it('rejects unsafe names and does not follow links outside input roots', async () => {
    const { stageReleaseAssets, collectReleaseAssets } = await loadReleaseModule('stage-release-assets');
    const inputs = stagedInputs(root);
    const output = join(root, 'output');
    const outside = putFiles(join(root, 'outside'), { 'outside.AppImage': 'outside', 'outside.exe': 'outside' });
    const appDir = putFiles(join(inputs.linux, 'Example.AppDir'), { 'metadata.txt': 'metadata' });
    symlinkSync(join(outside, 'outside.AppImage'), join(appDir, 'ignored-link'), 'file');
    symlinkSync(outside, join(appDir, 'outside-directory'), 'junction');
    await stageReleaseAssets('linux', inputs.linux, output);
    expectFiles(output, Object.fromEntries(Object.entries(payload.linux).map(([name, bytes]) => [normalize(name), bytes])));
    rmSync(output, { recursive: true });
    rmSync(appDir, { recursive: true });

    const targetLink = join(inputs.windows, 'linked.exe');
    symlinkSync(join(outside, 'outside.exe'), targetLink, 'file');
    await expectNoOutput(stageReleaseAssets('windows', inputs.windows, output), output);
    await expectNoOutput(collectReleaseAssets(inputs, output), output);
    rmSync(targetLink);

    const unsafeNames = ['.hidden.exe', '_prefix.exe', 'résumé.exe'];
    if (process.platform !== 'win32') unsafeNames.push('bad\\name.exe', 'bad\nname.exe', 'bad\tname.exe');
    for (const name of [...unsafeNames, 'empty.exe']) {
      const file = join(inputs.windows, name);
      writeFileSync(file, name === 'empty.exe' ? '' : 'unsafe name');
      await expectNoOutput(stageReleaseAssets('windows', inputs.windows, output), output);
      await expectNoOutput(collectReleaseAssets(inputs, output), output);
      rmSync(file);
    }
    expectFiles(outside, { 'outside.AppImage': Buffer.from('outside'), 'outside.exe': Buffer.from('outside') });
  });

  it('refuses output paths that exist or overlap input roots', async () => {
    const { stageReleaseAssets, collectReleaseAssets } = await loadReleaseModule('stage-release-assets');
    const inputs = stagedInputs(root);
    const stage = (output: string) => stageReleaseAssets('windows', inputs.windows, output);
    const collect = (output: string) => collectReleaseAssets(inputs, output);
    const existingDir = putFiles(join(root, 'existing-dir'), { sentinel: 'untouched' });
    const existingFile = join(existingDir, 'sentinel');
    const link = join(root, 'existing-link');
    const dangling = join(root, 'dangling-link');
    symlinkSync(existingDir, link, 'junction');
    symlinkSync(join(root, 'absent'), dangling, 'file');
    for (const output of [existingDir, existingFile, link, dangling, inputs.windows]) {
      await expect(stage(output)).rejects.toBeInstanceOf(Error);
      await expect(collect(output)).rejects.toBeInstanceOf(Error);
    }
    expect(readFileSync(existingFile, 'utf8')).toBe('untouched');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);

    const alias = join(root, 'windows-alias');
    symlinkSync(inputs.windows, alias, 'junction');
    for (const output of [
      join(inputs.windows, 'nested-output'), join(alias, 'nested-output'), join(root, 'missing-parent', 'out'),
    ]) {
      await expectNoOutput(stage(output), output);
      await expectNoOutput(collect(output), output);
    }
    expectAbsent(join(root, 'missing-parent'));
    for (const platform of platforms) {
      const output = join(inputs[platform], 'release');
      await expectNoOutput(collect(output), output);
    }
    const output = join(root, 'output');
    await expectNoOutput(stageReleaseAssets('windows', alias, output), output);
    await expectNoOutput(collectReleaseAssets({ ...inputs, windows: alias }, output), output);
    await expectNoOutput(collectReleaseAssets({ ...inputs, linux: inputs.windows }, output), output);
    for (const platform of platforms) expectFiles(inputs[platform], payload[platform]);

    const aliasedParent = join(root, 'parent-alias');
    symlinkSync(root, aliasedParent, 'junction');
    await stageReleaseAssets('windows', join(aliasedParent, 'windows'), output);
    expectFiles(output, Object.fromEntries(Object.entries(payload.windows).map(([name, bytes]) => [normalize(name), bytes])));
    const collected = join(root, 'collected');
    await collectReleaseAssets({ ...inputs, windows: join(aliasedParent, 'windows') }, collected);
    expectFiles(collected, installers);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'cleans up a new output when an installer cannot be read', async () => {
      const { stageReleaseAssets, collectReleaseAssets } = await loadReleaseModule('stage-release-assets');
      const inputs = stagedInputs(root);
      const unreadable = join(inputs.windows, 'a Setup.msi');
      const output = join(root, 'output');
      const sentinel = join(putFiles(join(root, 'unrelated'), { sentinel: 'untouched' }), 'sentinel');
      chmodSync(unreadable, 0);
      try {
        expect(() => readFileSync(unreadable)).toThrow(/EACCES/);
        await expectNoOutput(stageReleaseAssets('windows', inputs.windows, output), output);
        await expectNoOutput(collectReleaseAssets(inputs, output), output);
        expect(readFileSync(sentinel, 'utf8')).toBe('untouched');
      } finally {
        chmodSync(unreadable, 0o600);
      }
    },
  );

  it('writes one deterministic SHA256SUMS for the merged installers', async () => {
    const { collectReleaseAssets, writeReleaseChecksums } = await loadReleaseModule('stage-release-assets');
    const releaseDir = join(root, 'merged');
    await collectReleaseAssets(stagedInputs(root), releaseDir);
    expectFiles(releaseDir, installers);
    await writeReleaseChecksums(releaseDir);
    expectFiles(releaseDir, { ...installers, [sumsName]: checksumBytes });
    const oldManifest = join(root, 'old-manifest');
    writeFileSync(join(releaseDir, sumsName), 'stale manifest');
    linkSync(join(releaseDir, sumsName), oldManifest);
    await writeReleaseChecksums(releaseDir);
    await writeReleaseChecksums(releaseDir);
    expectFiles(releaseDir, { ...installers, [sumsName]: checksumBytes });
    expect(readFileSync(oldManifest, 'utf8')).toBe('stale manifest');
  });

  it('removes the temporary checksum file if replacing the manifest fails', async () => {
    const { writeReleaseChecksums } = await loadReleaseModule('stage-release-assets');
    const releaseDir = mergedFixture(root);
    const fail = () => Object.assign(new Error('Fixture rename failure'), { code: 'EACCES' });
    const promiseRename = vi.spyOn(fsPromises, 'rename').mockImplementation(async () => { throw fail(); });
    const callbackRename = vi.spyOn(fs, 'rename').mockImplementation((_from, _to, callback) => callback(fail()));
    const syncRename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw fail(); });
    syncBuiltinESMExports();
    try {
      await expect(writeReleaseChecksums(releaseDir)).rejects.toBeInstanceOf(Error);
      const calls = [...promiseRename.mock.calls, ...callbackRename.mock.calls, ...syncRename.mock.calls];
      expect(calls).toHaveLength(1);
      const [[temporary, target]] = calls;
      expect(String(temporary)).not.toBe(join(releaseDir, sumsName));
      expect(String(target)).toBe(join(releaseDir, sumsName));
      expectFiles(releaseDir, { ...installers, [sumsName]: checksumBytes });
    } finally {
      promiseRename.mockRestore();
      callbackRename.mockRestore();
      syncRename.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('preserves a previous checksum manifest when the release directory is invalid', async () => {
    const { writeReleaseChecksums } = await loadReleaseModule('stage-release-assets');
    const releaseDir = mergedFixture(root);
    const sums = join(releaseDir, sumsName);
    const outside = join(putFiles(join(root, 'outside'), { 'outside.exe': 'outside' }), 'outside.exe');
    const added = [
      ['unrecognized.txt', () => writeFileSync(join(releaseDir, 'unrecognized.txt'), 'extra')],
      ['empty.exe', () => writeFileSync(join(releaseDir, 'empty.exe'), '')],
      ['nested', () => mkdirSync(join(releaseDir, 'nested'))],
      ['linked.EXE', () => symlinkSync(outside, join(releaseDir, 'linked.EXE'), 'file')],
      ['sha256sums.txt', () => writeFileSync(join(releaseDir, 'sha256sums.txt'), 'alias')],
      ['z.installer.exe', () => writeFileSync(join(releaseDir, 'z.installer.exe'), 'alias')],
    ] as const;
    for (const [name, add] of added) {
      // Filesystems with case-insensitive lookup cannot represent a second spelling.
      if (existsSync(join(releaseDir, name))) continue;
      const before = readdirSync(releaseDir).sort();
      add();
      await expect(writeReleaseChecksums(releaseDir), name).rejects.toBeInstanceOf(Error);
      expect(readFileSync(sums)).toEqual(checksumBytes);
      rmSync(join(releaseDir, name), { recursive: true });
      expect(readdirSync(releaseDir).sort()).toEqual(before);
    }
    for (const name of installerNames) {
      rmSync(join(releaseDir, name));
      await expect(writeReleaseChecksums(releaseDir), name).rejects.toBeInstanceOf(Error);
      expect(readFileSync(sums)).toEqual(checksumBytes);
      writeFileSync(join(releaseDir, name), installers[name]);
    }
    rmSync(sums);
    symlinkSync(outside, sums, 'file');
    await expect(writeReleaseChecksums(releaseDir)).rejects.toBeInstanceOf(Error);
    expect(lstatSync(sums).isSymbolicLink()).toBe(true);
    expect(readFileSync(outside, 'utf8')).toBe('outside');
  });

  it('revalidates the tag and publishes exactly the merged release files', async () => {
    const { publishRelease } = await loadReleaseModule('publish-release');
    manifests(root);
    const releaseDir = mergedFixture(root);
    const gh = vi.fn<GhRunner>().mockResolvedValueOnce(missingRelease).mockResolvedValue(ghResult());
    const options = { repoRoot: root, releaseDir, tag, repo, gh };
    await publishRelease(options);
    expect(gh.mock.calls).toEqual([[viewArgs], [createArgs(releaseDir)]]);

    gh.mockClear().mockResolvedValueOnce(existingRelease(false, [installerNames[0], sumsName]));
    await publishRelease(options);
    expect(gh.mock.calls).toEqual([[viewArgs], [uploadArgs(releaseDir)]]);

    gh.mockClear();
    await expect(publishRelease({ ...options, tag: 'v0.4.0$(printf fixture)' })).rejects.toThrow(/tag/i);
    expect(gh).not.toHaveBeenCalled();
    manifests(root, '0.4.1');
    await expect(publishRelease(options)).rejects.toThrow(/tag/i);
    expect(gh).not.toHaveBeenCalled();
    await expect(publishRelease({ ...options, releaseDir: join(root, 'absent') })).rejects.toThrow(/tag/i);
    expect(gh).not.toHaveBeenCalled();

    manifests(root);
    await expect(publishRelease({ ...options, releaseDir: join(root, 'absent') })).rejects.toBeInstanceOf(Error);
    expect(gh).not.toHaveBeenCalled();
    rmSync(join(releaseDir, sumsName));
    await expect(publishRelease(options)).rejects.toBeInstanceOf(Error);
    expect(gh).not.toHaveBeenCalled();
    writeFileSync(join(releaseDir, sumsName), checksumBytes);
    writeFileSync(join(releaseDir, 'unexpected.txt'), 'extra');
    await expect(publishRelease(options)).rejects.toBeInstanceOf(Error);
    expect(gh).not.toHaveBeenCalled();
  });

  it('fails closed when an existing release has assets outside the merged set', async () => {
    const { publishRelease } = await loadReleaseModule('publish-release');
    manifests(root);
    const releaseDir = mergedFixture(root);
    for (const isDraft of [false, true]) {
      const gh = vi.fn<GhRunner>().mockResolvedValue(existingRelease(isDraft, [installerNames[0], 'extra.zip']));
      await expect(publishRelease({ repoRoot: root, releaseDir, tag, repo, gh })).rejects.toBeInstanceOf(Error);
      expect(gh.mock.calls).toEqual([[viewArgs]]);
    }
  });

  it('distinguishes a missing release from gh errors and publishes an existing draft after upload', async () => {
    const { publishRelease } = await loadReleaseModule('publish-release');
    manifests(root);
    const releaseDir = mergedFixture(root);
    const options = { repoRoot: root, releaseDir, tag, repo };
    const editArgs = ['release', 'edit', tag, '--repo', repo, '--draft=false'];
    const gh = vi.fn<GhRunner>();
    const publish = () => publishRelease({ ...options, gh });

    for (const view of [
      ghResult(1, '', 'HTTP 401: authentication required'),
      ghResult(1, 'release not found', 'connection timed out'),
      ghResult(0, 'invalid JSON', 'release not found'),
    ]) {
      gh.mockReset().mockResolvedValueOnce(view);
      await expect(publish()).rejects.toBeInstanceOf(Error);
      expect(gh.mock.calls).toEqual([[viewArgs]]);
    }

    gh.mockReset().mockResolvedValueOnce(missingRelease).mockResolvedValueOnce(ghResult(1, '', 'create failed'));
    await expect(publish()).rejects.toBeInstanceOf(Error);
    expect(gh.mock.calls).toEqual([[viewArgs], [createArgs(releaseDir)]]);

    gh.mockReset().mockResolvedValueOnce(existingRelease(true)).mockResolvedValue(ghResult());
    await publish();
    expect(gh.mock.calls).toEqual([[viewArgs], [uploadArgs(releaseDir)], [editArgs]]);

    gh.mockReset().mockResolvedValueOnce(existingRelease(true)).mockResolvedValueOnce(ghResult(1, '', 'upload failed'));
    await expect(publish()).rejects.toBeInstanceOf(Error);
    expect(gh.mock.calls).toEqual([[viewArgs], [uploadArgs(releaseDir)]]);

    gh.mockReset().mockResolvedValueOnce(existingRelease(true)).mockResolvedValueOnce(ghResult())
      .mockResolvedValueOnce(ghResult(1, '', 'edit failed'));
    await expect(publish()).rejects.toBeInstanceOf(Error);
    expect(gh.mock.calls).toEqual([[viewArgs], [uploadArgs(releaseDir)], [editArgs]]);
  });

  it('runs the version, stage and assemble CLIs and rejects malformed invocations', async () => {
    await loadReleaseModule('check-release-version');
    await loadReleaseModule('stage-release-assets');
    manifests(root);
    const versionScript = 'check-release-version.ts';
    const assetsScript = 'stage-release-assets.ts';
    const inputs = stagedInputs(root);
    const staged = join(root, 'staged from CLI');
    const output = join(root, 'release from CLI');
    const assemble = ['assemble', 'windows', 'linux', 'macos', 'release from CLI'];
    const stage = ['stage', 'windows', 'windows', 'staged from CLI'];
    const check = await cli(root, versionScript, [], { RELEASE_TAG: tag });
    expect(check.status, check.stderr).toBe(0);
    for (const [args, env] of [
      [[], {}], [[], { RELEASE_TAG: '' }], [['extra'], { RELEASE_TAG: tag }],
    ] as [string[], Record<string, string>][]) {
      const failure = await cli(root, versionScript, args, env);
      expect(failure.status).not.toBe(0);
      expect(failure.stderr).toMatch(/RELEASE_TAG|usage|argument/i);
    }

    for (const args of [
      [], ['unknown', ...stage.slice(1)], stage.slice(0, -1), [...stage, 'extra'],
      assemble.slice(0, -1), [...assemble, 'extra'],
    ]) {
      const failure = await cli(root, assetsScript, args);
      expect(failure.status).not.toBe(0);
      expect(failure.stderr).toMatch(/usage|argument|command/i);
      expectAbsent(staged);
      expectAbsent(output);
    }
    const stagedResult = await cli(root, assetsScript, stage);
    expect(stagedResult.status, stagedResult.stderr).toBe(0);
    expectFiles(staged, Object.fromEntries(Object.entries(payload.windows).map(([name, bytes]) => [normalize(name), bytes])));
    const assembled = await cli(root, assetsScript, assemble);
    expect(assembled.status, assembled.stderr).toBe(0);
    expectFiles(output, { ...installers, [sumsName]: checksumBytes });
    for (const platform of platforms) expectFiles(inputs[platform], payload[platform]);
  }, 30_000);

  it('passes the token and exact arguments to shell-free gh calls from the CLI', async () => {
    await loadReleaseModule('publish-release');
    manifests(root);
    const releaseDir = mergedFixture(root);
    const log = join(root, 'gh-exec-file.jsonl');
    const bin = putFiles(join(root, 'bin'), {
      'stub-gh.cjs': `const childProcess = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { promisify } = require('node:util');
const execFile = childProcess.execFile;
function stubExecFile(file, ...parameters) {
  if (file !== 'gh') return execFile(file, ...parameters);
  const callback = parameters.pop();
  const [args, options = {}] = parameters;
  const token = (options.env ?? process.env).GH_TOKEN;
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, token, shell: options.shell ?? false }) + '\\n');
  if (args[1] === 'view') {
    const stderr = 'release not found';
    const error = Object.assign(new Error(stderr), { code: 1, stdout: '', stderr });
    queueMicrotask(() => callback(error, '', stderr));
  } else {
    queueMicrotask(() => callback(null, '', ''));
  }
}
stubExecFile[promisify.custom] = (file, ...parameters) => new Promise((resolve, reject) => {
  stubExecFile(file, ...parameters, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
});
childProcess.execFile = stubExecFile;
require('node:module').syncBuiltinESMExports();
`,
    });
    const args = ['publish', releaseDir];
    const env = {
      PATH: bin, RELEASE_TAG: tag, RELEASE_REPO: repo, GH_TOKEN: 'fixture-token',
      NODE_OPTIONS: `--require "${join(bin, 'stub-gh.cjs')}"`,
    };
    for (const [argv, overrides] of [
      [[], {}], [['unknown', releaseDir], {}], [['publish'], {}], [[...args, 'extra'], {}],
      [args, { RELEASE_TAG: '' }], [args, { RELEASE_REPO: '' }], [args, { RELEASE_REPO: 'owner' }],
      [args, { RELEASE_REPO: 'owner/repo/extra' }], [args, { RELEASE_REPO: 'owner/repo space' }],
    ] as [string[], Record<string, string>][]) {
      const failure = await cli(root, 'publish-release.ts', argv, { ...env, ...overrides });
      expect(failure.status).not.toBe(0);
      expect(failure.stderr).toMatch(/usage|argument|command|RELEASE_TAG|RELEASE_REPO|repository/i);
      expectAbsent(log);
    }
    const missingTag = await cli(root, 'publish-release.ts', args, {
      PATH: env.PATH, RELEASE_REPO: repo, GH_TOKEN: env.GH_TOKEN, NODE_OPTIONS: env.NODE_OPTIONS,
    });
    expect(missingTag.status).not.toBe(0);
    expect(missingTag.stderr).toMatch(/tag/i);
    expectAbsent(log);
    const result = await cli(root, 'publish-release.ts', args, env);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      { args: viewArgs, token: env.GH_TOKEN, shell: false },
      { args: createArgs(releaseDir), token: env.GH_TOKEN, shell: false },
    ]);
  }, 30_000);

  it('preserves the legacy Windows staging API and CLI', async () => {
    const bundle = putFiles(join(root, 'src-tauri', 'target', 'release', 'bundle', 'nested'), {
      ...payload.windows, 'ignored.txt': 'ignored',
    });
    const apiDir = join(root, 'from-api');
    await stageWindowsRelease(join(bundle, '..'), apiDir);
    const cliDir = join(root, 'from-cli');
    const result = await cli(root, 'stage-windows-release.ts', [], { RELEASE_STAGING_DIR: 'from-cli' });
    expect(result.status, result.stderr).toBe(0);
    const files = Object.fromEntries(Object.entries(payload.windows).map(([name, bytes]) => [normalize(name), bytes]));
    const checksums = Object.keys(files).sort().map((name) =>
      `${createHash('sha256').update(files[name]).digest('hex')}  ${name}\n`).join('');
    for (const directory of [apiDir, cliDir]) {
      expectFiles(directory, { ...files, [sumsName]: Buffer.from(checksums) });
    }
  });
});
