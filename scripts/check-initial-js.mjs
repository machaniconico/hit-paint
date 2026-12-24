#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const limit = 125_000;
const dist = path.resolve('dist');
const manifest = JSON.parse(readFileSync(path.join(dist, '.vite/manifest.json'), 'utf8'));
const visited = new Set();
const scripts = new Set();

function visit(key) {
  if (visited.has(key)) return;
  visited.add(key);
  const chunk = manifest[key];
  if (!chunk) throw new Error(`Missing Vite manifest chunk: ${key}`);
  if (chunk.file.endsWith('.js')) scripts.add(chunk.file);
  for (const dependency of chunk.imports ?? []) visit(dependency);
}

visit('index.html');
if (!scripts.size) throw new Error('Vite manifest contains no initial JavaScript.');

let total = 0;
for (const script of [...scripts].sort()) {
  const bytes = gzipSync(readFileSync(path.join(dist, script))).length;
  total += bytes;
  console.log(`[initial-js] ${script}: ${bytes} gzip bytes`);
}

console.log(`[initial-js] Total: ${total} / ${limit} gzip bytes`);
if (total > limit) process.exitCode = 1;
