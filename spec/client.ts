/**
 * Calls an operation of the catalogue with named arguments. The CLI and the MCP tools both go through
 * here, so both accept the same arguments, and both take a name where the API takes an id.
 */
import * as v from 'valibot';
import { asText, dig, isRecord, isScalar } from './values.ts';
import { isRequestId } from './idempotency.ts';
import type { Field, Lookup, Method, Operation } from './types.ts';

export interface ApiRequest {
  method: Method;
  /** Path with the parameters filled in, without the query string. */
  path: string;
  query: Record<string, string>;
  /** JSON body, or undefined when the request has none. */
  body?: Record<string, unknown>;
  /** A stable retry key for diagram creation and edits. */
  idempotencyKey?: string;
  /** Stops the request, and the wait for its answer, when it aborts. */
  signal?: AbortSignal;
}

export interface ApiResponse {
  status: number;
  /** Parsed JSON, or the text of a response that is not JSON. */
  data: unknown;
  /** The seconds a `Retry-After` header asked the client to wait, when the answer had one. */
  retryAfter?: number;
}

/** Sends one request to a Tasklog server and returns its answer, whatever the status. */
export type Transport = (request: ApiRequest) => Promise<ApiResponse>;

/** The server returned an error or an invalid response. */
export class ApiError extends Error {
  status: number;
  code: string;
  /** The seconds the server asked the client to wait before trying again, when it said. */
  retryAfter?: number;

  constructor(status: number, code: string, message: string, retryAfter?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }

  static fromResponse({ status, data, retryAfter }: ApiResponse): ApiError {
    const code = dig(data, 'error', 'code');
    const message = dig(data, 'error', 'message');
    return new ApiError(
      status,
      typeof code === 'string' ? code : 'ERROR',
      typeof message === 'string' ? message : `HTTP ${status}`,
      retryAfter
    );
  }
}

/** The arguments cannot be turned into a request. Nothing was changed on the server. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface Argument {
  /** The CLI flag (with `_` as `-`) and the tool argument. */
  name: string;
  /** The API field or path parameter the value is sent as. */
  key: string;
  field: Field;
  in: 'path' | 'query' | 'body' | 'header';
}

/** The arguments an operation takes, path parameters first, in the order of the catalogue. */
export function argumentsOf(op: Operation): Argument[] {
  const sections = [
    ['path', op.params],
    ['query', op.query],
    ['body', op.body],
  ] as const;
  const out: Argument[] = [];
  for (const [where, fields] of sections) {
    for (const [key, field] of Object.entries(fields ?? {})) {
      if (!field.apiOnly) out.push({ name: field.arg ?? key, key, field, in: where });
    }
  }
  if (op.idempotencyKey)
    out.push({
      name: 'request_id',
      key: 'Idempotency-Key',
      in: 'header',
      field: { type: 'string', description: '再試行時は同じ UUID を指定。省略時は自動発行。' },
    });
  return out;
}

/** Raw responses stay unknown until the caller supplies a schema. */
export async function send(transport: Transport, request: ApiRequest): Promise<unknown>;
export async function send<T>(transport: Transport, request: ApiRequest, schema: v.GenericSchema<unknown, T>): Promise<T>;
export async function send(transport: Transport, request: ApiRequest, schema?: v.GenericSchema): Promise<unknown> {
  const response = await transport(request);
  if (response.status >= 400) throw ApiError.fromResponse(response);
  if (!schema) return response.data;
  const result = v.safeParse(schema, response.data);
  if (!result.success) throw new ApiError(response.status, 'INVALID_RESPONSE', 'API の応答形式が正しくありません');
  return result.output;
}

const Id = v.pipe(v.number(), v.safeInteger());
const Settings = v.array(v.object({ id: Id, name: v.string() }));
const ProjectSettings = v.object({ statuses: Settings, issueTypes: Settings, categories: Settings, milestones: Settings });
const Users = v.object({ users: v.array(v.object({ id: Id, user_id: v.string(), name: v.string(), email: v.string() })) });
const Me = v.object({ user: v.nullable(v.object({ id: Id })) });
const IssueProject = v.object({ issue: v.object({ project_key: v.string(), project_id: v.optional(Id) }) });
export const IssueRef = v.object({ issue: v.object({ id: Id, project_key: v.string() }) });

const get = <T>(transport: Transport, path: string, schema: v.GenericSchema<unknown, T>) =>
  send(transport, { method: 'GET', path, query: {} }, schema);

const PRIORITY_IDS: Record<string, number | undefined> = { 高: 2, high: 2, 中: 3, normal: 3, medium: 3, 低: 4, low: 4 };
const RESOLUTION_IDS: Record<string, number | undefined> = {
  対応済み: 0,
  fixed: 0,
  対応しない: 1,
  wontfix: 1,
  無効: 2,
  invalid: 2,
  重複: 3,
  duplicate: 3,
  再現しない: 4,
  cannotreproduce: 4,
};

/** Where each project setting is in the answer of GET /api/projects/{project}, and what it is called. */
const PROJECT_SETTINGS = {
  status: { key: 'statuses', label: '状態' },
  issueType: { key: 'issueTypes', label: '種別' },
  category: { key: 'categories', label: 'カテゴリー' },
  milestone: { key: 'milestones', label: 'マイルストーン' },
} as const;

const normalize = (value: string) => value.trim().toLowerCase();

type Resolver = (lookup: Lookup, value: string) => Promise<number>;

/** Looks names up on the server. What it fetches is kept for the one call it serves. */
function createResolver(transport: Transport, values: ReadonlyMap<string, unknown>): Resolver {
  let projectKey: Promise<string> | undefined;
  let settings: Promise<v.InferOutput<typeof ProjectSettings>> | undefined;
  let users: Promise<v.InferOutput<typeof Users>> | undefined;
  let me: Promise<v.InferOutput<typeof Me>> | undefined;

  async function findProjectKey(): Promise<string> {
    const project = values.get('project');
    if (project !== undefined) return argumentText(project, 'project');
    const issue = values.get('issue');
    if (issue === undefined) throw new UsageError('プロジェクトを特定できないため、名前では指定できません。ID を指定してください');
    const issueRef = argumentText(issue, 'issue').trim();
    const prefix = issueRef.match(/^(.+)-\d+$/);
    if (prefix && !/^\d+$/.test(prefix[1])) return prefix[1];
    // A numeric project key is also a potential ID of a different board.
    const { issue: row } = await get(transport, `/api/issues/${encodeURIComponent(issueRef)}`, IssueProject);
    return /^\d+$/.test(row.project_key) && row.project_id !== undefined ? String(row.project_id) : row.project_key;
  }

  function fromStaticNames(names: Record<string, number | undefined>, label: string, value: string): number {
    const found = names[normalize(value).replace(/[\s']/g, '')];
    if (typeof found !== 'number')
      throw new UsageError(`${label}「${value}」は指定できません。指定できる値: ${Object.keys(names).join(', ')}`);
    return found;
  }

  async function fromProject(lookup: keyof typeof PROJECT_SETTINGS, value: string): Promise<number> {
    projectKey ??= findProjectKey();
    const key = await projectKey;
    settings ??= get(transport, `/api/projects/${encodeURIComponent(key)}`, ProjectSettings);
    const { key: property, label } = PROJECT_SETTINGS[lookup];
    const candidates = (await settings)[property];
    const found = candidates.find((candidate) => normalize(candidate.name) === normalize(value));
    if (!found) {
      const names = candidates.map((candidate) => candidate.name).join(', ') || '（未登録）';
      throw new UsageError(`${label}「${value}」はプロジェクト ${key} にありません。指定できる値: ${names}`);
    }
    return found.id;
  }

  async function findUser(value: string): Promise<number> {
    const wanted = normalize(value);
    if (wanted === 'me') {
      me ??= get(transport, '/api/auth/me', Me);
      const { user } = await me;
      if (!user) throw new UsageError('me を解決できません。認証情報を確認してください');
      return user.id;
    }
    users ??= get(transport, '/api/users', Users);
    const matches = (await users).users.filter((user) => [user.user_id, user.name, user.email].some((name) => normalize(name) === wanted));
    if (matches.length > 1) throw new UsageError(`「${value}」に複数のユーザーが一致します。対象を確認し、数値 ID を指定してください`);
    if (!matches.length)
      throw new UsageError(`ユーザー「${value}」が見つかりません。ユーザーID・氏名・メールアドレス・me のいずれかで指定してください`);
    return matches[0].id;
  }

  return async (lookup, value) => {
    if (lookup === 'priority') return fromStaticNames(PRIORITY_IDS, '優先度', value);
    if (lookup === 'resolution') return fromStaticNames(RESOLUTION_IDS, '完了理由', value);
    if (lookup === 'user') return findUser(value);
    if (lookup === 'issue') return (await get(transport, `/api/issues/${encodeURIComponent(value)}`, IssueRef)).issue.id;
    return fromProject(lookup, value);
  };
}

const MAX_LIST_ITEMS = 100;

function argumentText(value: unknown, name: string): string {
  if (value == null || !isScalar(value)) throw new UsageError(`${name} には文字列を指定してください`);
  return String(value);
}

function splitList(value: unknown, name: string, max = MAX_LIST_ITEMS): unknown[] {
  const items =
    typeof value === 'string'
      ? value
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean)
      : Array.isArray(value)
        ? value
        : [value];
  if (items.length > max) throw new UsageError(`${name} に指定できるのは${max}件までです`);
  return items;
}

function toNumber(value: unknown, name: string, type: 'integer' | 'number'): number {
  const parsed = typeof value === 'number' ? value : Number(asText(value).trim() || NaN);
  if (!Number.isFinite(parsed)) throw new UsageError(`${name} には数値を指定してください`);
  if (type === 'integer' && !Number.isSafeInteger(parsed)) throw new UsageError(`${name} には整数を指定してください`);
  return parsed;
}

function parseJson(value: unknown, name: string): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    throw new UsageError(`${name} には JSON を指定してください（${err instanceof Error ? err.message : String(err)}）`);
  }
}

/** Turns a value from the command line (text) or from a tool call (JSON) into what the API field takes. */
function coerce(value: unknown, field: Field, name: string) {
  switch (field.type) {
    case 'string':
      return argumentText(value, name);
    case 'integer':
    case 'number':
      return toNumber(value, name, field.type);
    case 'boolean': {
      const text = normalize(asText(value));
      if (['true', '1'].includes(text)) return true;
      if (['false', '0'].includes(text)) return false;
      throw new UsageError(`${name} には true または false を指定してください`);
    }
    case 'string[]':
      return splitList(value, name).map((item) => argumentText(item, name));
    case 'number[]':
      return splitList(value, name).map((item) => toNumber(item, name, 'number'));
    case 'integer[]':
      return splitList(value, name).map((item) => toNumber(item, name, 'integer'));
    case 'object': {
      const parsed = parseJson(value, name);
      if (!isRecord(parsed)) throw new UsageError(`${name} にはオブジェクトを指定してください`);
      return parsed;
    }
    case 'object[]': {
      const parsed = parseJson(value, name);
      if (!Array.isArray(parsed) || !parsed.every(isRecord)) throw new UsageError(`${name} にはオブジェクトの配列を指定してください`);
      return parsed;
    }
  }
}

/** Resolves names to ids. The result keeps the shape of the field: a list, comma-separated text, or one id. */
async function lookUp(value: unknown, name: string, field: Field, lookup: Lookup, resolver: Resolver) {
  const one = async (item: unknown): Promise<string | number> => {
    if (typeof item === 'number') return toNumber(item, name, 'integer');
    if (typeof item !== 'string' || !item.trim()) throw new UsageError(`${name} には名前か ID を指定してください`);
    const text = item.trim();
    if (field.keep?.includes(text)) return text;
    return /^\d+$/.test(text) ? toNumber(text, name, 'integer') : resolver(lookup, text);
  };
  if (field.type === 'integer[]') return Promise.all(splitList(value, name, field.whole ? Infinity : undefined).map(one));
  if (field.type === 'string') return (await Promise.all(splitList(value, name).map(one))).join(',');
  return one(value);
}

/** Builds the request for an operation. Looking names up may send requests of its own. */
export async function buildRequest(op: Operation, args: Readonly<Record<string, unknown>>, transport: Transport): Promise<ApiRequest> {
  const accepted = argumentsOf(op);
  const values = new Map<string, unknown>();
  for (const [name, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    if (!accepted.some((argument) => argument.name === name)) {
      const names = accepted.map((argument) => argument.name).join(', ') || '（なし）';
      throw new UsageError(`不明な引数です: ${name}。指定できる引数: ${names}`);
    }
    values.set(name, value);
  }
  const missing = accepted.filter((argument) => argument.field.required && !values.has(argument.name)).map((argument) => argument.name);
  if (missing.length > 0) throw new UsageError(`必須の引数がありません: ${missing.join(', ')}`);

  const resolver = createResolver(transport, values);
  let path = op.path;
  let idempotencyKey: string | undefined;
  const query: Record<string, string> = {};
  const body: Record<string, unknown> = {};
  for (const { name, key, field, in: where } of accepted) {
    const given = values.get(name);
    if (given === undefined) continue;
    const value = field.lookup ? await lookUp(given, name, field, field.lookup, resolver) : coerce(given, field, name);
    if (where === 'path') {
      // encodeURIComponent leaves `.` and `..` as they are, and a URL reads them as steps up: `wikis/..` is the project.
      if (value === '.' || value === '..') throw new UsageError(`${name} に「.」「..」は指定できません`);
      path = path.replace(`{${key}}`, encodeURIComponent(argumentText(value, name)));
    } else if (where === 'query')
      query[key] = Array.isArray(value) ? value.map((item) => argumentText(item, name)).join(',') : argumentText(value, name);
    else if (where === 'header') {
      if (!isRequestId(value)) throw new UsageError('request_id には UUID を指定してください');
      idempotencyKey = value;
    } else body[key] = value;
  }
  return {
    method: op.method,
    path,
    query,
    body: op.body ? body : undefined,
    ...(op.idempotencyKey ? { idempotencyKey: idempotencyKey ?? crypto.randomUUID() } : {}),
  };
}

/** A copy of the data without the value at a dotted path. */
function without(data: unknown, path: readonly string[]): unknown {
  if (!isRecord(data)) return data;
  const [key, ...rest] = path;
  const { [key]: inner, ...others } = data;
  return rest.length === 0 || inner === undefined ? others : { ...others, [key]: without(inner, rest) };
}

/** Calls an operation and returns the data of its answer, without the values the catalogue marks as secret. */
export async function callOperation(op: Operation, args: Readonly<Record<string, unknown>>, transport: Transport): Promise<unknown> {
  const data = await send(transport, await buildRequest(op, args, transport));
  return (op.secret ?? []).reduce((kept, path) => without(kept, path.split('.')), data);
}

/** The value at a dotted path such as `commit.sha`. */
export function valueAt(source: unknown, path: string): unknown {
  return dig(source, ...path.split('.'));
}

function pick(source: unknown, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(fields.map((field) => [field, valueAt(source, field)]));
}

/**
 * Keeps only the named fields: of each row for a list operation, of the answer itself otherwise.
 * A field is a property name or a dotted path. The other properties of a list answer, such as its total, stay.
 */
export function selectFields(op: Operation, data: unknown, fields: readonly string[]): unknown {
  if (!op.list) return pick(data, fields);
  const rows = valueAt(data, op.list.rows);
  if (!isRecord(data) || !Array.isArray(rows)) return data;
  return { ...data, [op.list.rows]: rows.map((row) => pick(row, fields)) };
}
