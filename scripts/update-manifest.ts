import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { relative, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { VERSION } from '../spec/version.ts';
import { isUpgrade } from '../spec/build.ts';
import { MAX_RELEASE_BYTES, type Installer, type Bundle, type Release } from '../updater/types.ts';

const {
  TAG,
  GITHUB_SHA: commit,
  TASKLOG_RELEASE_BUILD_ID: buildId,
  TASKLOG_UPDATE_RANGE: range,
  TASKLOG_UPDATE_SIGNING_KEY: key,
} = process.env;
const pkg = JSON.parse(readFileSync('cli/package.json', 'utf8'));
if (TAG !== 'v' + VERSION || pkg.version !== VERSION || !buildId || !commit) throw new Error('Release version or build ID mismatch');
const server = 'cli/dist/server';
const read = (name: string) => readFileSync(server + '/' + name);
const files = (side: string) =>
  readdirSync(server + '/' + side, { recursive: true, encoding: 'utf8', withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.endsWith('/.vite'))
    .map((entry) => relative(server + '/' + side, join(entry.parentPath, entry.name)))
    .sort();
const config = JSON.parse(read('ssr/wrangler.json').toString());
const model = config.vars.WORKERS_AI_MODEL;
const names = files('migrations').filter((name) => name.endsWith('.sql'));
const hash = createHash('sha256');
for (const name of names)
  hash
    .update(name)
    .update('\0')
    .update(read('migrations/' + name))
    .update('\0');
const migrations = hash.digest('hex');
// A D1 binding runs one statement per call, so SQLite marks where each one ends.
const scratch = new DatabaseSync(':memory:');
function statements(sql: string) {
  const found: string[] = [];
  for (;;) {
    let next;
    try {
      next = scratch.prepare(sql);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ERR_INVALID_ARG_VALUE') return found;
      throw err;
    }
    const text = next.sourceSQL;
    if (!sql.startsWith(text)) throw new Error('Unsupported migration text');
    next.run();
    if (scratch.isTransaction) throw new Error('D1 rejects transaction statements');
    found.push(text.trim());
    sql = sql.slice(text.length);
  }
}
const bundle: Bundle = {
  modules: {},
  assets: {},
  migrations: Object.fromEntries(names.map((name) => [name, statements(read('migrations/' + name).toString())])),
  compatibility_date: config.compatibility_date,
  compatibility_flags: config.compatibility_flags,
  routing: { run_worker_first: config.assets.run_worker_first, not_found_handling: config.assets.not_found_handling },
};
for (const name of files('ssr')) {
  if (name === 'wrangler.json') continue;
  if (!name.endsWith('.js') && !name.endsWith('.mjs')) throw new Error('Unsupported module ' + name);
  bundle.modules[name] = read('ssr/' + name).toString();
}
const mime: Record<string, string> = {
  js: 'application/javascript',
  css: 'text/css',
  html: 'text/html',
  json: 'application/json',
  woff2: 'font/woff2',
  svg: 'image/svg+xml',
  png: 'image/png',
  ico: 'image/x-icon',
  txt: 'text/plain; charset=utf-8',
};
for (const name of files('client')) {
  const data = read('client/' + name);
  const type = mime[name.split('.').at(-1)!];
  if (!type) throw new Error('Unsupported asset ' + name);
  const hash = createHash('sha256').update(type).update('\0').update(data).digest('hex').slice(0, 32);
  bundle.assets['/' + name] = { type, hash, size: data.length, data: data.toString('base64') };
}
if (
  config.main !== 'index.js' ||
  !bundle.modules['index.js'] ||
  !Object.values(bundle.modules).some((text) => text.includes(buildId)) ||
  !read('client/index.html').includes(buildId) ||
  !files('client').some((file) => file.endsWith('.js') && read('client/' + file).includes(buildId)) ||
  !names.length ||
  !model
)
  throw new Error('Incomplete release build');
const info = 'cli/dist/updater.json';
rmSync(info, { force: true });
if (key) {
  const signingKey = createPrivateKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'pkcs8' });
  if (signingKey.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 signing key is required');
  const publicKey = createPublicKey(signingKey).export({ format: 'der', type: 'spki' }).toString('base64');
  const installer: Installer = { version: VERSION, buildId, publicKey, migrations, names, model };
  const archive = JSON.stringify(bundle);
  if (Buffer.byteLength(archive) > MAX_RELEASE_BYTES) throw new Error('Worker update exceeds the download limit');
  writeFileSync(info, JSON.stringify(installer));
  const integrity = createHash('sha256').update(archive).digest('hex');
  const [from] = range?.split('..') ?? [];
  const release: Release = {
    format: 1,
    version: VERSION,
    commit,
    buildId,
    migrations,
    names,
    model,
    integrity,
    from: from && range === from + '..' + VERSION && isUpgrade(from, VERSION) ? from : null,
  };
  const payload = JSON.stringify(release);
  const signature = sign(null, Buffer.from(payload), signingKey).toString('base64');
  writeFileSync('release-assets/update.json', JSON.stringify({ payload, signature }));
  writeFileSync('release-assets/tasklog-worker.json', archive);
} else console.log('No update signing key configured. Publishing a manual release.');
