import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function stageWindowsRelease(bundleRoot: string, stagingDir: string): Promise<void> {
  const files = (await readdir(bundleRoot, { recursive: true, withFileTypes: true }))
    .filter((file) => file.isFile() && ['.exe', '.msi'].includes(extname(file.name).toLowerCase()));
  if (files.length === 0) throw new Error('No Windows installer artifacts were produced.');

  await mkdir(stagingDir);
  const assets: string[] = [];
  for (const file of files) {
    const name = file.name.replaceAll(' ', '.');
    await copyFile(join(file.parentPath, file.name), join(stagingDir, name), constants.COPYFILE_EXCL);
    assets.push(name);
  }

  const lines: string[] = [];
  for (const name of assets.sort()) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(stagingDir, name))) hash.update(chunk);
    lines.push(`${hash.digest('hex')}  ${name}`);
  }
  await writeFile(join(stagingDir, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stagingDir = process.env.RELEASE_STAGING_DIR;
  if (!stagingDir) throw new Error('RELEASE_STAGING_DIR is required.');
  await stageWindowsRelease('src-tauri/target/release/bundle', stagingDir);
}
