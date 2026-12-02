#!/usr/bin/env node
/**
 * Phase 0-5 UI freeze gate.
 *
 * Compares the frozen UI paths against the immutable blueprint checkpoint
 * commit. This sees staged, unstaged, untracked, deleted and modified files.
 */
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const BASE = '8469c1afa72e6ed485a1fecf79fb033d71479406';
const FROZEN_PATHS = ['src/App.tsx', 'src/ui', 'src/styles'];

function git(args, options = {}) {
  return execFileSync('git', args, {
    encoding: options.encoding ?? 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}

function fail(message) {
  console.error(`[ui-freeze] FAIL: ${message}`);
  process.exit(1);
}

let root;
try {
  root = git(['rev-parse', '--show-toplevel']).trim();
} catch {
  fail('not inside a Git work tree.');
}
process.chdir(root);

try {
  git(['cat-file', '-e', `${BASE}^{commit}`]);
} catch {
  fail(
    `immutable blueprint baseline ${BASE} is missing from this repository. ` +
    'Restore the Phase 0 checkpoint before running the UI freeze gate.',
  );
}

let baselineFiles;
try {
  baselineFiles = git([
    'ls-tree', '-r', '--name-only', BASE, '--', ...FROZEN_PATHS,
  ]).split('\n').filter(Boolean);
} catch (error) {
  fail(`could not read frozen files from baseline ${BASE}: ${error.message}`);
}
if (baselineFiles.length === 0) {
  fail(`baseline ${BASE} contains no frozen UI files; refusing to pass.`);
}

const changes = new Map();
const diffArgs = ['--name-status', '--no-renames', '-z'];
const frozen = ['--', ...FROZEN_PATHS];

// Check both snapshots independently: worktree edits can reverse staged edits.
for (const [location, options] of [
  ['index', ['--cached', BASE]],
  ['working tree', []],
]) {
  const fields = git(['diff', ...diffArgs, ...options, ...frozen]).split('\0');
  for (let i = 0; i < fields.length - 1; i += 2) {
    const [status, file] = fields.slice(i, i + 2);
    const entries = changes.get(file) ?? [];
    entries.push(`${status} (${location})`);
    changes.set(file, entries);
  }
}

const untracked = git([
  'ls-files', '--others', '--exclude-standard', '-z', ...frozen,
]).split('\0').filter(Boolean);
for (const file of untracked) {
  const entries = changes.get(file) ?? [];
  entries.push('?? (untracked)');
  changes.set(file, entries);
}

if (changes.size > 0) {
  console.error(`[ui-freeze] FROZEN UI CHANGED against ${BASE}`);
  console.error('[ui-freeze] src/App.tsx, src/ui/** and src/styles/** must not change in Phase 0-5.');
  for (const file of [...changes.keys()].sort()) {
    console.error(`  ${file}: ${changes.get(file).join(', ')}`);
  }
  console.error(`[ui-freeze] ${changes.size} frozen path(s) differ.`);
  process.exit(1);
}

console.log(`[ui-freeze] OK: ${baselineFiles.length} frozen files match ${BASE}.`);
