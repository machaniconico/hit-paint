import { execFile } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkReleaseVersion } from './check-release-version';
import { verifiedReleaseFiles } from './stage-release-assets';

type GhResult = { exitCode: number; stdout: string; stderr: string };
export type GhRunner = (args: readonly string[]) => Promise<GhResult>;

const runGh: GhRunner = args => new Promise((resolve, reject) => {
  execFile('gh', args, (error, stdout, stderr) => {
    const exitCode = error ? error.code : 0;
    if (typeof exitCode !== 'number') return reject(error);
    resolve({ exitCode, stdout, stderr });
  });
});

function requireSuccess(result: GhResult): void {
  if (result.exitCode !== 0) throw new Error(result.stderr || `gh exited with ${result.exitCode}`);
}

export async function publishRelease(options: {
  repoRoot: string; releaseDir: string; tag: string; repo: string; gh?: GhRunner;
}): Promise<void> {
  const { repoRoot, releaseDir, tag, repo, gh = runGh } = options;
  await checkReleaseVersion(repoRoot, tag);
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error('Invalid RELEASE_REPO, expected owner/repository');
  }
  const files = await verifiedReleaseFiles(releaseDir);
  const view = await gh(['release', 'view', tag, '--repo', repo, '--json', 'isDraft,assets']);
  if (view.exitCode !== 0) {
    if (!view.stderr.includes('release not found')) requireSuccess(view);
    requireSuccess(await gh([
      'release', 'create', tag, ...files, '--repo', repo, '--verify-tag',
      '--title', `HIT Paint EX ${tag}`, '--notes', `Automated desktop release ${tag}`,
    ]));
    return;
  }

  const release = JSON.parse(view.stdout);
  const names = new Set(files.map(file => basename(file)));
  if (typeof release?.isDraft !== 'boolean' || !Array.isArray(release.assets) ||
      release.assets.some((asset: { name: string }) => !names.has(asset?.name))) {
    throw new Error('Invalid release metadata or unexpected existing assets');
  }
  requireSuccess(await gh(['release', 'upload', tag, ...files, '--repo', repo, '--clobber']));
  if (release.isDraft) {
    requireSuccess(await gh(['release', 'edit', tag, '--repo', repo, '--draft=false']));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, releaseDir] = process.argv.slice(2);
  if (command !== 'publish' || process.argv.length !== 4) throw new Error('Usage: publish <releaseDir>');
  const { RELEASE_TAG: tag, RELEASE_REPO: repo, GH_TOKEN } = process.env;
  if (!tag || !repo || !GH_TOKEN) throw new Error('RELEASE_TAG, RELEASE_REPO and GH_TOKEN are required');
  await publishRelease({ repoRoot: process.cwd(), releaseDir, tag, repo });
}
