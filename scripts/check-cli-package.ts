#!/usr/bin/env node
/**
 * Checks what `npm publish` would send for the tasklog CLI, after `bun run build:cli`. CI and a person
 * publishing by hand run the same checks. Exits non-zero and lists every difference it finds.
 *
 * Usage: node scripts/check-cli-package.ts
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'cli');
const BUNDLE = path.join(CLI, 'dist', 'tasklog.mjs');
const CLI_LICENSE = path.join(CLI, 'LICENSE');
const EXPECTED_FILES = ['LICENSE', 'README.md', 'dist/tasklog.mjs', 'package.json'];
const FORBIDDEN_FIELDS = ['private', 'dependencies', 'devDependencies', 'scripts'];

const problems: string[] = [];
const manifest = JSON.parse(readFileSync(path.join(CLI, 'package.json'), 'utf8')) as Record<string, unknown>;

const packed = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: CLI, encoding: 'utf8' })) as {
  files: { path: string }[];
}[];
const files = (packed.at(0)?.files ?? []).map((file) => file.path).sort();
if (JSON.stringify(files) !== JSON.stringify(EXPECTED_FILES)) {
  problems.push(`The package holds ${files.join(', ')} instead of exactly ${EXPECTED_FILES.join(', ')}`);
}

if (!existsSync(BUNDLE)) {
  problems.push('cli/dist/tasklog.mjs is missing: run `bun run build:cli` first');
} else {
  const firstLine = readFileSync(BUNDLE, 'utf8').split('\n', 1)[0];
  if (firstLine !== '#!/usr/bin/env node') {
    problems.push(`The first line of cli/dist/tasklog.mjs is "${firstLine}", not the node shebang`);
  }
  const reported = execFileSync(process.execPath, [BUNDLE, '--version'], { encoding: 'utf8' }).trim();
  if (reported !== manifest.version) {
    problems.push(`cli/dist/tasklog.mjs reports version ${reported}, but cli/package.json is ${String(manifest.version)}: rebuild it`);
  }
}

for (const field of FORBIDDEN_FIELDS) {
  if (field in manifest) problems.push(`cli/package.json has "${field}", which a published package with no dependencies must not have`);
}

if (!existsSync(CLI_LICENSE)) {
  problems.push('cli/LICENSE is missing');
} else if (!readFileSync(CLI_LICENSE).equals(readFileSync(path.join(ROOT, 'LICENSE')))) {
  problems.push('cli/LICENSE differs from LICENSE');
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}
console.log(`tasklog-cli ${String(manifest.version)}: ${EXPECTED_FILES.join(', ')}`);
