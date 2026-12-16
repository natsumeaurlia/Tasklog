/** Builds the OpenAPI 3.1 document of the API from the catalogue. */
import { mapValues } from 'es-toolkit';
import { GROUPS, OPERATIONS } from './operations.ts';
import type { Field, Fields, Operation } from './types.ts';

const API_TITLE = 'Tasklog API';

const API_DESCRIPTION = [
  'Tasklog の REST API です。画面が使っている API と同じもので、API キーを付ければ外部のプログラムからも呼び出せます。',
  '',
  'API キーは画面右上のメニュー「個人設定・APIキー」で確認・再発行できます。次のいずれかの方法で送ります。',
  '',
  '- `X-API-Key: pk_...` ヘッダー',
  '- `Authorization: Bearer pk_...` ヘッダー',
  '- `?apiKey=pk_...` クエリパラメーター',
  '',
  'リクエストボディとレスポンスは JSON です。エラーは `{"error": {"code": "...", "message": "..."}}` の形で、HTTP ステータスとともに返ります。',
  'プロジェクトはキー（`TASK`）または ID、課題はキー（`TASK-12`）または ID で指定できます。',
].join('\n');

type Security = Record<string, string[]>[];
const SECURITY: Security = [{ apiKeyHeader: [] }, { bearer: [] }, { apiKeyQuery: [] }, { sessionCookie: [] }];
const SECURITY_BY_ACCESS: Record<Operation['access'], Security> = {
  public: [],
  token: [],
  user: SECURITY,
  admin: SECURITY,
  session: [{ sessionCookie: [] }],
  'project-share': [{ projectShareCookie: [] }],
};

function schemaOf(field: Field): Record<string, unknown> {
  const description = field.lookup ? `${field.description}（ID で指定）` : field.description;
  if (field.type.endsWith('[]'))
    return {
      type: 'array',
      description,
      items: { type: field.type.slice(0, -2) },
      ...(field.length === undefined ? {} : { minItems: field.length, maxItems: field.length }),
    };
  if (field.properties) return { ...objectSchema(field.properties), description };
  const schema: Record<string, unknown> = { type: field.nullable ? [field.type, 'null'] : field.type, description };
  if (field.type === 'object') schema.additionalProperties = true;
  if (field.enum) schema.enum = field.nullable ? [...field.enum, null] : field.enum;
  return schema;
}

function parametersOf(fields: Fields | undefined, where: 'path' | 'query'): Record<string, unknown>[] {
  return Object.entries(fields ?? {}).map(([name, field]) => {
    const { description, ...schema } = schemaOf(field);
    return { name, in: where, required: where === 'path' || field.required === true, description, schema };
  });
}

function objectSchema(fields: Fields): Record<string, unknown> {
  const required = Object.entries(fields)
    .filter(([, field]) => field.required)
    .map(([name]) => name);
  const schema: Record<string, unknown> = {
    type: 'object',
    properties: mapValues(fields, schemaOf),
  };
  if (required.length > 0) schema.required = required;
  return schema;
}

function requestBodyOf(op: Operation): Record<string, unknown> | undefined {
  if (op.binaryBody) return { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } };
  if (!op.body) return undefined;
  const schema = objectSchema(op.body);
  return { required: !!schema.required, content: { 'application/json': { schema } } };
}

function describe(op: Operation): Record<string, unknown> {
  const group = GROUPS.find((candidate) => candidate.id === op.group);
  const described: Record<string, unknown> = {
    operationId: op.id,
    tags: [group?.title ?? op.group],
    summary: op.summary,
    security: SECURITY_BY_ACCESS[op.access],
    parameters: [
      ...parametersOf(op.params, 'path'),
      ...parametersOf(op.query, 'query'),
      ...(op.idempotencyKey ? [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', format: 'uuid' } }] : []),
    ],
    responses: {
      [op.method === 'POST' ? '2XX' : '200']: {
        description: '成功',
        content: { [op.produces ?? 'application/json']: { schema: op.produces ? { type: 'string' } : { type: 'object' } } },
      },
      default: { description: 'エラー', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  };
  const desc = [op.description, op.access === 'admin' ? '管理者権限が必要。' : ''].filter(Boolean).join(' ');
  if (desc) described.description = desc;
  const requestBody = requestBodyOf(op);
  if (requestBody) described.requestBody = requestBody;
  if (op.cli) described['x-tasklog-cli'] = `tasklog ${op.cli}`;
  if (op.tool) described['x-tasklog-mcp-tool'] = op.tool;
  return described;
}

export function buildOpenApi(options: { version: string; serverUrl: string }): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of OPERATIONS) {
    (paths[op.path] ??= {})[op.method.toLowerCase()] = describe(op);
  }
  return {
    openapi: '3.1.0',
    info: { title: API_TITLE, version: options.version, description: API_DESCRIPTION, license: { name: 'MIT', identifier: 'MIT' } },
    servers: [{ url: options.serverUrl }],
    tags: GROUPS.map((group) => ({ name: group.title, description: group.description })),
    paths,
    components: {
      securitySchemes: {
        apiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
        bearer: { type: 'http', scheme: 'bearer', description: 'API キー（pk_...）を Bearer トークンとして送る' },
        apiKeyQuery: { type: 'apiKey', in: 'query', name: 'apiKey' },
        projectShareCookie: { type: 'apiKey', in: 'cookie', name: 'tasklog_pshare' },
        sessionCookie: { type: 'apiKey', in: 'cookie', name: 'tasklog_session' },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: { code: { type: 'string', examples: ['NOT_FOUND'] }, message: { type: 'string' } },
            },
          },
        },
      },
    },
  };
}
