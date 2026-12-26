/**
 * Cross-platform syntax check: walks src/ with Node fs and runs
 * `node --check` on every JavaScript file, without POSIX shell loops.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

const targets = [...walk(path.join(ROOT, 'src')), path.join(ROOT, 'server.js')].sort();
let failed = 0;

for (const file of targets) {
  const res = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (res.status !== 0) {
    failed += 1;
    console.error(`Syntax check failed: ${path.relative(ROOT, file)}`);
  }
}

if (failed > 0) {
  console.error(`${failed} file(s) failed syntax check.`);
  process.exit(1);
}
console.log(`syntax ok (${targets.length} files)`);
