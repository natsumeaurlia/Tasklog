import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';

const home = resolve(process.argv[2]);
const noddle = join(home, 'noddle');
const web = join(noddle, 'web');
const leafer = join(home, 'deps/package');
const git = (...args) => execFileSync('git', ['-C', noddle, ...args], { encoding: 'utf8' }).trim();
const hash = (file, expected) => assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), expected, file);
assert.equal(git('rev-parse', 'HEAD'), 'd00da0b076bda8cbbac132da2a5cc7ddbf5c05e0');
assert.equal(git('status', '--porcelain', '--', 'web/src', 'web/package-lock.json', 'LICENSE'), '');
hash(join(noddle, 'LICENSE'), '1393a7d97b0f5b7b39cb8079abc71cfbf84ea0a96802c73e130cb899cbd4d51b');
hash(join(web, 'package-lock.json'), '745a4298c6c76456b36b35d95f5e3269bb9efdf43da07e369a70f595ec56462c');
hash(join(leafer, 'LICENSE'), '59646fafdf669b2550a07550553707b31c95734246de753d63463f8eed760a66');
const modulePath = join(leafer, 'dist/web.module.min.js');
hash(modulePath, 'aca9dbeb91c5b1e96bd79d9e39d112a9091432725632e54b93272e954876cb59');

const bytes = {};
const external = {
  'bench:leafer': modulePath,
  'bench:layer': join(web, 'src/features/diagram/DiagramLayer.tsx'),
  'bench:store': join(web, 'src/state/diagramStore.ts'),
  'bench:react': join(web, 'node_modules/react/index.js'),
  'bench:root': join(web, 'node_modules/react-dom/client.js'),
  'bench:dom': join(web, 'node_modules/react-dom/index.js'),
};
for (const name of ['leafer', 'noddle', 'driver']) {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dirname, name + '.mjs')],
    target: 'browser',
    external: ['/candidate.js'],
    minify: true,
    format: 'esm',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'isolated-candidates',
        setup(build) {
          build.onResolve({ filter: /^bench:/ }, ({ path }) => ({ path: external[path] }));
        },
      },
    ],
  });
  if (!built.success) throw new AggregateError(built.logs, 'Benchmark bundle failed');
  assert.equal(built.outputs.length, 1, 'Unexpected assets or chunks');
  const data = new Uint8Array(await built.outputs[0].arrayBuffer());
  writeFileSync(join(home, name + '.js'), data);
  bytes[name] = { raw: data.length, gzip9: gzipSync(data, { level: 9 }).byteLength };
}
writeFileSync(join(home, 'bytes.json'), JSON.stringify(bytes));
console.log(bytes);
