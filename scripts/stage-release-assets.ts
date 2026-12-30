import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const formats = {
  windows: ['.exe', '.msi'],
  linux: ['.appimage', '.deb'],
  macos: ['.dmg'],
};
export type ReleasePlatform = keyof typeof formats;
const platforms = Object.keys(formats) as ReleasePlatform[];
const sums = 'SHA256SUMS.txt';
type Asset = { name: string; source: string };

async function inputRoot(path: string): Promise<string> {
  if (!path || typeof path !== 'string' || !(await lstat(resolve(path))).isDirectory()) {
    throw new Error(`Expected a directory, not a link: ${path}`);
  }
  return realpath(resolve(path));
}

// Only raw Tauri bundles allow unrelated entries and nested directories.
async function scan(root: string, extensions: string[], mode: 'bundle' | 'artifact' | 'release',
                    assets: Map<string, Asset>): Promise<void> {
  const missing = new Set(extensions);
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const source = join(directory, entry.name);
      const extension = extname(entry.name).toLowerCase();
      if (mode === 'release' && entry.name === sums && entry.isFile()) continue;
      if (mode === 'bundle' && entry.isFile() &&
          /^(?:linuxdeploy|appimagetool)(?:[-._].*)?\.appimage$/i.test(entry.name)) continue;
      if (!extensions.includes(extension)) {
        if (mode !== 'bundle') throw new Error(`Unexpected release entry: ${source}`);
        if (entry.isDirectory()) await visit(source);
        continue;
      }
      const name = mode === 'release' ? entry.name : entry.name.replaceAll(' ', '.');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`Unsafe installer name: ${name}`);
      const stat = await lstat(source);
      if (!stat.isFile() || !stat.size) throw new Error(`Expected a nonempty installer: ${source}`);
      const key = name.toLowerCase();
      if (assets.has(key)) throw new Error(`Duplicate installer: ${name}`);
      assets.set(key, { name, source });
      missing.delete(extension);
    }
  }
  await visit(root);
  if (missing.size) throw new Error(`Missing installers in ${root}: ${[...missing].join(', ')}`);
}

async function copyAssets(roots: string[], output: string, assets: Map<string, Asset>): Promise<void> {
  if (!output) throw new Error('Output directory is required');
  const path = resolve(output);
  const destination = join(await realpath(dirname(path)), basename(path));
  for (const root of roots) {
    const rel = relative(root, destination);
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
      throw new Error(`Output overlaps input: ${root}`);
    }
  }
  // Exclusive mkdir must succeed before we own anything to clean up.
  await mkdir(destination);
  try {
    for (const { source, name } of assets.values()) {
      await copyFile(source, join(destination, name), constants.COPYFILE_EXCL);
    }
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

export async function stageReleaseAssets(
  platform: ReleasePlatform, bundleRoot: string, stagingDir: string,
): Promise<void> {
  if (!platforms.includes(platform)) throw new Error(`Unknown platform: ${platform}`);
  const root = await inputRoot(bundleRoot);
  const assets = new Map<string, Asset>();
  await scan(root, formats[platform], 'bundle', assets);
  await copyAssets([root], stagingDir, assets);
}

export async function collectReleaseAssets(
  stagedDirs: Readonly<Record<ReleasePlatform, string>>, releaseDir: string,
): Promise<void> {
  if (Reflect.ownKeys(stagedDirs).length !== platforms.length ||
      platforms.some(platform => !Object.prototype.hasOwnProperty.call(stagedDirs, platform))) {
    throw new Error('Expected exactly windows, linux and macos directories');
  }
  const roots = await Promise.all(platforms.map(platform => inputRoot(stagedDirs[platform])));
  if (new Set(roots).size !== roots.length) throw new Error('Duplicate artifact directories');
  const assets = new Map<string, Asset>();
  for (const [i, platform] of platforms.entries()) {
    await scan(roots[i], formats[platform], 'artifact', assets);
  }
  await copyAssets(roots, releaseDir, assets);
}

async function releaseManifest(releaseDir: string) {
  const root = await inputRoot(releaseDir);
  const assets = new Map<string, Asset>();
  await scan(root, Object.values(formats).flat(), 'release', assets);
  const names = [...assets.values()].map(asset => asset.name).sort();
  const lines: string[] = [];
  for (const name of names) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(root, name))) hash.update(chunk);
    lines.push(`${hash.digest('hex')}  ${name}\n`);
  }
  return { root, names, contents: lines.join('') };
}

export async function writeReleaseChecksums(releaseDir: string): Promise<void> {
  const { root, contents } = await releaseManifest(releaseDir);
  const temporary = join(root, `.${sums}.${randomUUID()}`);
  const file = await open(temporary, 'wx');
  try {
    try {
      await file.writeFile(contents);
    } finally {
      await file.close();
    }
    await rename(temporary, join(root, sums));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function verifiedReleaseFiles(releaseDir: string): Promise<string[]> {
  const { root, names, contents } = await releaseManifest(releaseDir);
  if (await readFile(join(root, sums), 'utf8') !== contents) throw new Error(`Invalid ${sums}`);
  return [...names, sums].map(name => join(root, name));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'stage' && args.length === 3) {
    await stageReleaseAssets(args[0] as ReleasePlatform, args[1], args[2]);
  } else if (command === 'assemble' && args.length === 4) {
    const [windows, linux, macos, releaseDir] = args;
    await collectReleaseAssets({ windows, linux, macos }, releaseDir);
    await writeReleaseChecksums(releaseDir);
  } else {
    throw new Error('Usage: stage <platform> <bundleRoot> <stagingDir> | assemble <windowsDir> <linuxDir> <macosDir> <releaseDir>');
  }
}
