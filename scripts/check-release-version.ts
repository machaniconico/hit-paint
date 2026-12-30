import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function validVersion(version: unknown): version is string {
  if (typeof version !== 'string') return false;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([A-Za-z0-9.-]+))?$/.exec(version);
  if (!match) return false;
  return !match[4] || match[4].split('.').every(part => part !== '' && !/^0\d+$/.test(part));
}

function cargoVersion(source: string): string | undefined {
  let inPackage = false;
  let version: string | undefined;
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) inPackage = /^\s*\[package\]\s*(?:#.*)?$/.test(line);
    if (inPackage && /^\s*version\b/.test(line)) {
      const match = /^\s*version\s*=\s*"([^"]+)"\s*(?:#.*)?$/.exec(line);
      if (!match || version !== undefined) return undefined;
      version = match[1];
    }
  }
  return version;
}

export async function checkReleaseVersion(repoRoot: string, releaseTag: string): Promise<void> {
  const files = ['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml'];
  const versions = await Promise.all(files.map(async file => {
    const source = await readFile(join(repoRoot, file), 'utf8');
    let version: unknown;
    try {
      version = file.endsWith('.toml') ? cargoVersion(source) : JSON.parse(source)?.version;
    } catch {
      throw new Error(`Invalid JSON in ${file}`);
    }
    if (!validVersion(version)) throw new Error(`Missing or invalid version in ${file}`);
    return version;
  }));
  if (!versions.every(version => version === versions[0])) {
    throw new Error(`Version mismatch: ${files.map((file, i) => file + '=' + versions[i]).join(', ')}`);
  }
  if (releaseTag !== `v${versions[0]}`) throw new Error(`RELEASE_TAG must equal v${versions[0]}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw new Error('Usage: check-release-version.ts');
  if (!process.env.RELEASE_TAG) throw new Error('RELEASE_TAG is required');
  await checkReleaseVersion(process.cwd(), process.env.RELEASE_TAG);
}
