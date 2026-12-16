import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { COMMON_FLAGS } from '../../cli/src/commands.ts';
import { BUILT_IN, NOUNS, flagName } from '../../cli/src/help.ts';
import { PRIORITIES, RESOLUTIONS } from '../../server/db.ts';
import { argumentsOf, buildRequest } from '../../spec/client.ts';
import type { Transport } from '../../spec/client.ts';
import { renderDocs } from '../../spec/docs.ts';
import { createMcpServer, listTools } from '../../spec/mcp.ts';
import { buildOpenApi } from '../../spec/openapi.ts';
import { GROUPS, OPERATIONS } from '../../spec/operations.ts';
import { findRouteFile, routePattern } from '../../spec/routes.ts';
import { VERSION } from '../../spec/version.ts';

const ROOT = path.join(import.meta.dirname, '../..');
const ROUTES = path.join(ROOT, 'routes');

/** Every route file of the API, as a path under `routes/`. */
const routeFiles = fs
  .readdirSync(path.join(ROUTES, 'api'), { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .map((file) => `api/${file.split(path.sep).join('/')}`);

function exportedMethods(file: string): string[] {
  const source = fs.readFileSync(path.join(ROUTES, file), 'utf8');
  return [...source.matchAll(/^export const (GET|POST|PUT|PATCH|DELETE)\b/gm)].map((match) => match[1]);
}

// Catch-all files answer 404 for whatever no other file serves.
const CATCH_ALL = ['api/[...path].ts', 'api/projects/[key]/[...].ts'];
// Handlers that exist only to refuse a method, or, for the health check, to answer every method alike.
const UNDOCUMENTED = new Set(
  Object.entries({
    'api/health.ts': ['POST', 'PUT', 'PATCH', 'DELETE'],
    'api/connector/mcp.ts': ['GET', 'DELETE'],
    'api/mcp.ts': ['GET', 'DELETE'],
    'api/projects/[key]/wikis/[...wiki].ts': ['POST', 'PUT'],
    'api/projects/[key]/wikis/index.ts': ['PUT', 'PATCH', 'DELETE'],
  }).flatMap(([file, methods]) => methods.map((method) => `${file} ${method}`))
);

const unused: Transport = () => Promise.reject(new Error('This test sends no request'));

it('forwards the page cursor in CLI requests and exposes it to the matching MCP tools', async () => {
  const tools = listTools();
  for (const [id, args] of [
    ['diagram.projectList', { project: 'TASK' }],
    ['diagram.issues', { diagram: 'd_1' }],
  ] as const) {
    const operation = OPERATIONS.find((op) => op.id === id);
    assert.ok(operation?.cli && operation.tool);
    const cursor = '2026-01-01+next=';
    assert.deepEqual((await buildRequest(operation, { ...args, cursor }, unused)).query, { cursor });
    const tool = tools.find((item) => item.name === operation.tool);
    assert.equal(tool?.inputSchema.properties.cursor?.type, 'string');
    assert.ok(!tool.inputSchema.required.includes('cursor'));
    const queries: unknown[] = [];
    const mcp = createMcpServer({
      version: VERSION,
      transport: async (request) => {
        queries.push(request.query);
        return { status: 200, data: { items: [] } };
      },
    });
    await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool.name, arguments: { ...args, cursor } } });
    assert.deepEqual(queries, [{ cursor }]);
  }
});
describe('API catalogue', () => {
  it('describes every handler of every route file, and nothing that is not served', () => {
    const documented = new Set<string>();
    for (const op of OPERATIONS) {
      const file = findRouteFile(op.path, routeFiles);
      assert.ok(file, `${op.id}: no route file serves ${op.path}`);
      assert.ok(exportedMethods(file).includes(op.method), `${op.id}: ${file} does not export ${op.method}`);
      documented.add(`${file} ${op.method}`);
    }
    const served = routeFiles
      .filter((file) => !CATCH_ALL.includes(file))
      .flatMap((file) => exportedMethods(file).map((method) => `${file} ${method}`));
    const missing = served.filter((handler) => !documented.has(handler) && !UNDOCUMENTED.has(handler));
    assert.deepEqual(missing, [], 'Handlers missing from spec/operations.ts');
    assert.deepEqual(
      [...UNDOCUMENTED].filter((handler) => !served.includes(handler) || documented.has(handler)),
      [],
      'Stale entries in UNDOCUMENTED'
    );
  });

  it('maps route files to router patterns', () => {
    assert.equal(routePattern('api/issues/[key]/index.ts'), '/api/issues/:key');
    assert.equal(routePattern('api/dashboard/calendar.ics.ts'), '/api/dashboard/calendar.ics');
    assert.equal(routePattern('api/projects/[key]/wikis/[...name].ts'), '/api/projects/:key/wikis/:name{.+}');
    // A fixed segment wins over a parameter in the same place, for templates and for concrete paths alike.
    assert.equal(findRouteFile('/api/users/me', routeFiles), 'api/users/me.ts');
    assert.equal(findRouteFile('/api/projects/TASK/issues/batch', routeFiles), 'api/projects/[key]/issues/batch.ts');
    assert.equal(findRouteFile('/api/issues/TASK-1', routeFiles), 'api/issues/[key]/index.ts');
    assert.equal(findRouteFile('/api/no/such/place', routeFiles), null);
  });

  it('gives every operation a unique id, command and tool name, and parameters that match its path', () => {
    for (const key of ['id', 'cli', 'tool'] as const) {
      const names = OPERATIONS.map((op) => op[key]).filter((name) => name !== undefined);
      assert.deepEqual(
        names.filter((name, index) => names.indexOf(name) !== index),
        [],
        `Duplicate ${key}`
      );
    }
    for (const op of OPERATIONS) {
      assert.ok(
        GROUPS.some((group) => group.id === op.group),
        `${op.id}: unknown group ${op.group}`
      );
      const inPath = [...op.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
      assert.deepEqual(Object.keys(op.params ?? {}), inPath, `${op.id}: params do not match ${op.path}`);
      if (op.tool) assert.match(op.tool, /^[a-z][a-z_]+$/, `${op.id}: tool name`);
      if (op.list) assert.ok(op.method === 'GET' && op.list.columns.length > 0, `${op.id}: list`);

      const names = argumentsOf(op).map((argument) => argument.name);
      assert.equal(new Set(names).size, names.length, `${op.id}: two arguments share a name`);
      if (!op.cli) continue;
      for (const name of names) {
        assert.ok(!COMMON_FLAGS.some((flag) => flag.name === flagName(name)), `${op.id}: --${flagName(name)} is a flag of every command`);
      }
      const shorts = argumentsOf(op).flatMap((argument) => argument.field.short ?? []);
      assert.ok(
        shorts.every((short) => !COMMON_FLAGS.some((flag) => flag.short === short)),
        `${op.id}: short flag`
      );
    }
  });

  it('labels every command noun the overview lists', () => {
    const nouns = new Set(
      [...OPERATIONS.flatMap((op) => op.cli ?? []), ...BUILT_IN.map((command) => command.cli)].flatMap((cli) =>
        cli.includes(' ') ? cli.split(' ')[0] : []
      )
    );
    assert.deepEqual([...nouns].sort(), Object.keys(NOUNS).sort());
  });

  it('resolves the names of priorities and resolutions to the ids the server uses', async () => {
    const edit = OPERATIONS.find((op) => op.id === 'issues.update')!;
    for (const { id, name } of PRIORITIES) {
      assert.equal((await buildRequest(edit, { issue: 'TASK-1', priority: name }, unused)).body?.priority_id, id);
    }
    for (const { id, name } of RESOLUTIONS) {
      assert.equal((await buildRequest(edit, { issue: 'TASK-1', resolution: name }, unused)).body?.resolution_id, id);
    }
  });

  it('takes a whole list to reorder, past the limit on other lists', async () => {
    const ids = Array.from({ length: 101 }, (_, i) => i + 1);
    for (const id of ['categories.reorder', 'statuses.reorder']) {
      const reorder = OPERATIONS.find((op) => op.id === id)!;
      assert.deepEqual((await buildRequest(reorder, { project: 'TASK', ids: ids.join(',') }, unused)).body, { ids });
    }
  });

  it('reports the version of the package', () => {
    const versionOf = (file: string) => (JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8')) as { version: string }).version;
    assert.equal(VERSION, versionOf('package.json'));
    assert.equal(versionOf('cli/package.json'), VERSION);
  });
});

describe('OpenAPI document and reference page', () => {
  const document = buildOpenApi({ version: '1.2.3', serverUrl: 'https://tasklog.example.com' }) as any;

  it('lists every operation under its path and method', () => {
    assert.equal(document.openapi, '3.1.0');
    assert.equal(document.info.version, '1.2.3');
    assert.deepEqual(document.servers, [{ url: 'https://tasklog.example.com' }]);
    for (const op of OPERATIONS) {
      assert.equal(document.paths[op.path][op.method.toLowerCase()].operationId, op.id);
    }
    assert.equal(Object.values(document.paths).flatMap((item) => Object.keys(item as object)).length, OPERATIONS.length);
  });

  it('describes diagram write headers, binary uploads, crop coordinates and nested issue fields', () => {
    const diagram = '/api/diagrams/{diagram}';
    const paths = document.paths;
    for (const operation of OPERATIONS.filter((op) => op.id.startsWith('diagram.'))) {
      const api = paths[operation.path][operation.method.toLowerCase()];
      const key = api.parameters.find((field: { name: string }) => field.name === 'Idempotency-Key');
      assert.equal(key?.required ?? false, operation.method !== 'GET' && operation.id !== 'diagram.resolve', operation.id);
    }
    const binary = paths[diagram + '/blobs'].post.requestBody;
    assert.equal(binary.required, true);
    assert.equal(binary.content['application/octet-stream'].schema.format, 'binary');
    const crops = paths[diagram + '/public-crops'].post.requestBody.content['application/json'].schema;
    assert.deepEqual(crops.required, ['rev', 'page_id', 'region', 'share', 'confirmed']);
    const { items, minItems, maxItems } = crops.properties.region;
    assert.deepEqual([items.type, minItems, maxItems], ['number', 4, 4]);
    const issue = paths[diagram + '/issues'].post.requestBody.content['application/json'].schema;
    assert.deepEqual(issue.required, ['anchor_id', 'issue']);
    assert.deepEqual(issue.properties.issue.required, ['summary']);
    assert.deepEqual(paths['/api/share/project/diagram-crops/{crop}'].get.security, [{ projectShareCookie: [] }]);
    assert.equal(document.components.securitySchemes.projectShareCookie.name, 'tasklog_pshare');
    assert.deepEqual(paths['/api/diagrams/resolve'].post.requestBody.content['application/json'].schema.required, ['items']);
  });

  it('describes parameters, bodies and who may call', () => {
    const create = document.paths['/api/projects/{project}/issues'].post;
    assert.deepEqual(create.parameters[0], {
      name: 'project',
      in: 'path',
      required: true,
      description: 'プロジェクトキー（例: TASK）またはプロジェクトID',
      schema: { type: 'string' },
    });
    const body = create.requestBody.content['application/json'].schema;
    assert.deepEqual(body.required, ['summary']);
    assert.equal(body.properties.status_id.type, 'integer');
    assert.deepEqual(body.properties.notify_user_ids, {
      type: 'array',
      description: 'お知らせするユーザー（ID で指定）',
      items: { type: 'integer' },
    });
    assert.equal(create['x-tasklog-cli'], 'tasklog issue create');
    assert.equal(create['x-tasklog-mcp-tool'], 'create_issue');
    assert.equal(create.security.length, 4);

    assert.deepEqual(document.paths['/api/health'].get.security, []);
    assert.ok(document.paths['/api/org'].patch.description.includes('管理者権限が必要'));
    assert.ok(Object.keys(document.components.securitySchemes).includes('apiKeyHeader'));
  });

  it('offers only the session cookie for what a personal API key may not call', () => {
    for (const op of OPERATIONS) {
      const source = fs.readFileSync(path.join(ROUTES, findRouteFile(op.path, routeFiles)!), 'utf8');
      const sessionOnly = /\b(requireSession|refuseApiKey)\(/.test(source);
      assert.equal(op.access === 'session', sessionOnly, `${op.id}: access is ${op.access}`);
      if (sessionOnly) assert.deepEqual(document.paths[op.path][op.method.toLowerCase()].security, [{ sessionCookie: [] }], op.id);
    }
  });

  it('describes a value the API also takes as null', () => {
    const decide = document.paths['/api/cli-auth/requests/{code}'].post.requestBody.content['application/json'].schema;
    assert.deepEqual(decide.properties.expires_in_days.type, ['integer', 'null']);
    assert.deepEqual(decide.properties.expires_in_days.enum, [30, 90, 365, null]);
    assert.deepEqual(decide.required, ['action', 'user_id']);
  });

  it('renders every operation on the reference page, with markup escaped', () => {
    const html = renderDocs({ version: '1.2.3', origin: 'https://tasklog.example.com/"><script>' });
    for (const op of OPERATIONS) assert.ok(html.includes(`id="${op.id}"`), op.id);
    assert.ok(html.includes('tasklog issue create'));
    assert.ok(!html.includes('"><script>'));
  });
});
