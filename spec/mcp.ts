/**
 * A Model Context Protocol server that offers the catalogue's tools. It handles one JSON-RPC message
 * at a time and keeps no session, so the same code serves the stdio transport of `tasklog mcp` and
 * the HTTP endpoint of the server.
 */
import { ApiError, UsageError, argumentsOf, callOperation, selectFields } from './client.ts';
import type { Transport } from './client.ts';
import { GROUPS, OPERATIONS } from './operations.ts';
import type { Field, Operation } from './types.ts';

/** Protocol revisions this server speaks, newest first. */
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const ERROR_PARSE = -32700;
const ERROR_INVALID_REQUEST = -32600;
const ERROR_METHOD_NOT_FOUND = -32601;
const ERROR_INVALID_PARAMS = -32602;
const ERROR_INTERNAL = -32603;

/** A failure of the protocol itself, answered as a JSON-RPC error. */
export class RpcError extends Error {
  code: number;

  data?: { reason: string };

  constructor(code: number, message: string, data?: { reason: string }) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const INSTRUCTIONS = [
  'Tasklog（プロジェクト管理ツール）を操作するツールです。',
  '課題は TASK-12 のような課題キーで、プロジェクトは TASK のようなプロジェクトキーで指定します。',
  '状態・種別・カテゴリー・マイルストーン・優先度・担当者は、ID のほか名前でも指定できます（担当者はユーザーID・氏名・メールアドレス・me）。',
  'プロジェクトで使える状態や種別などは get_project で確認できます。',
  '一覧を返すツールは主要な項目だけを返します。ほかの項目が必要なときは fields で指定してください（* ですべて）。',
].join('\n');

export interface McpOptions {
  transport: Transport;
  /** Server version reported to the client. */
  version: string;
  /** Groups of the catalogue to offer tools from. All of them when empty or omitted. */
  toolsets?: readonly string[];
  /** Offer only the tools that read. */
  readOnly?: boolean;
  operations?: readonly Operation[];
  instructions?: string;
  events?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  oauth?: boolean;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: { reason: string } };
}

interface JsonSchema {
  type: string;
  description?: string;
  enum?: readonly (string | number)[];
  items?: { type: string };
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, JsonSchema>; required: string[]; additionalProperties: false };
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
}

function schemaOf(field: Field): JsonSchema {
  const description = field.lookup ? `${field.description}（名前または ID）` : field.description;
  if (field.type === 'string[]' || field.type === 'integer[]' || field.type === 'object[]') {
    const items = field.lookup ? 'string' : field.type.slice(0, -2);
    return { type: 'array', description, items: { type: items } };
  }
  // An argument that is looked up takes a name or an id, so its schema is text whatever the API field is.
  const schema: JsonSchema = { type: field.lookup ? 'string' : field.type, description };
  if (field.enum) schema.enum = field.enum;
  return schema;
}

function defineTool(op: Operation): ToolDefinition {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const { name, field } of argumentsOf(op)) {
    properties[name] = schemaOf(field);
    if (field.required) required.push(name);
  }
  if (op.list) {
    properties.fields = {
      type: 'string',
      description: `返す項目をカンマ区切りで指定する。* ですべての項目。省略時: ${op.list.columns.join(',')}`,
    };
  }
  return {
    name: op.tool!,
    title: op.summary,
    description: op.description ? `${op.summary}。${op.description}` : op.summary,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: {
      readOnlyHint: op.method === 'GET',
      destructiveHint: op.destructive === true,
      idempotentHint: op.method !== 'POST',
      openWorldHint: false,
    },
  };
}

/** The operations offered as tools under the given options. */
function toolOperations(options: Pick<McpOptions, 'toolsets' | 'readOnly'> = {}): Operation[] {
  const toolsets = options.toolsets?.length ? options.toolsets : GROUPS.map((group) => group.id);
  return OPERATIONS.filter((op) => op.tool && toolsets.includes(op.group) && (!options.readOnly || op.method === 'GET'));
}

export function listTools(options: Pick<McpOptions, 'toolsets' | 'readOnly'> = {}): ToolDefinition[] {
  return toolOperations(options).map(defineTool);
}

function textResult(text: string, isError = false): { content: { type: 'text'; text: string }[]; isError?: true } {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };
}

async function callTool(op: Operation, input: Record<string, unknown>, transport: Transport): Promise<ReturnType<typeof textResult>> {
  const { fields, ...args } = input;
  try {
    let data = await callOperation(op, args, transport);
    if (op.list && fields !== '*') {
      const wanted = typeof fields === 'string' && fields.trim() ? fields.split(',').map((field) => field.trim()) : op.list.columns;
      data = selectFields(op, data, wanted);
    }
    return textResult(typeof data === 'string' ? data : JSON.stringify(data));
  } catch (err) {
    // A failed call is an answer the model can act on, so it goes back as a tool result, not as a protocol error.
    if (err instanceof ApiError) return textResult(`エラー (${err.status} ${err.code}): ${err.message}`, true);
    if (err instanceof UsageError) return textResult(`引数エラー: ${err.message}`, true);
    return textResult(`エラー: ${(err as Error).message}`, true);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Returns the function that answers one JSON-RPC message. It resolves to undefined for a notification,
 * which gets no answer.
 */
export function createMcpServer(options: McpOptions): (message: unknown) => Promise<JsonRpcResponse | undefined> {
  const operations = options.operations ?? toolOperations(options);

  async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false }, ...(options.events ? { events: {} } : {}) },
        serverInfo: { name: 'tasklog', title: 'Tasklog', version: options.version },
        instructions: options.instructions ?? INSTRUCTIONS,
      };
    }
    if (method === 'ping') return {};
    if (method === 'tools/list')
      return {
        tools: operations.map((op) => {
          const tool = defineTool(op);
          if (!options.oauth) return tool;
          const securitySchemes = [{ type: 'oauth2', scopes: op.method === 'GET' ? ['tasks:read'] : ['tasks:read', 'tasks:write'] }];
          return { ...tool, securitySchemes, _meta: { securitySchemes } };
        }),
      };
    if (options.events && method.startsWith('events/')) return options.events(method, params);
    if (method === 'tools/call') {
      const op = operations.find((candidate) => candidate.tool === params.name);
      if (!op) throw new RpcError(ERROR_INVALID_PARAMS, `Unknown tool: ${String(params.name)}`);
      return callTool(op, isObject(params.arguments) ? params.arguments : {}, options.transport);
    }
    throw new RpcError(ERROR_METHOD_NOT_FOUND, `Method not found: ${method}`);
  }

  return async (message) => {
    if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      // An answer to a request this server never sends, or something that is not JSON-RPC at all.
      if (isObject(message) && message.method === undefined && ('result' in message || 'error' in message)) return undefined;
      return { jsonrpc: '2.0', id: null, error: { code: ERROR_INVALID_REQUEST, message: 'Invalid Request' } };
    }
    const id = typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null;
    if (message.id === undefined) return undefined;
    try {
      return { jsonrpc: '2.0', id, result: await dispatch(message.method, isObject(message.params) ? message.params : {}) };
    } catch (err) {
      const code = err instanceof RpcError ? err.code : ERROR_INTERNAL;
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code,
          message: err instanceof RpcError ? err.message : 'Internal error',
          ...(err instanceof RpcError && err.data ? { data: err.data } : {}),
        },
      };
    }
  };
}

/** The answer to text that is not JSON. */
export const PARSE_ERROR: JsonRpcResponse = { jsonrpc: '2.0', id: null, error: { code: ERROR_PARSE, message: 'Parse error' } };
