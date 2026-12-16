/**
 * The vocabulary of the API catalogue in `operations.ts`. The OpenAPI document, the API reference page,
 * the `tasklog` CLI and the MCP tools are all derived from that one catalogue.
 */

export type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export type FieldType = 'string' | 'integer' | 'number' | 'boolean' | 'string[]' | 'integer[]' | 'number[]' | 'object' | 'object[]';

/** A project or space setting an argument is looked up in, so the CLI and the tools take a name where the API takes an id. */
export type Lookup = 'status' | 'issueType' | 'category' | 'milestone' | 'user' | 'priority' | 'resolution' | 'issue';

export interface Field {
  type: FieldType;
  description: string;
  required?: boolean;
  /** Documented fields inside an object. Other properties are allowed. */
  properties?: Fields;
  /** Exact number of entries for a fixed-size array. */
  length?: number;
  enum?: readonly (string | number)[];
  /** Also takes `null`, whose meaning the description gives, such as a key lifetime of null for one that never expires. */
  nullable?: boolean;
  /** The name of the CLI flag and the tool argument, when it differs from the API field name. */
  arg?: string;
  /** The CLI and the tools also accept a name for this id, and send the id it resolves to. */
  lookup?: Lookup;
  /** With `lookup`: values that are sent as they are, such as `not_closed`. */
  keep?: readonly string[];
  /** With `lookup`: the API takes all of a project's list at once, so the limit on list items does not apply. */
  whole?: boolean;
  /** One-letter CLI alias. */
  short?: string;
  /** The CLI takes this argument by position, after the path parameters. */
  positional?: boolean;
  /** Documented in the API reference only: the CLI and the tools do not offer it. */
  apiOnly?: boolean;
}

export type Fields = Record<string, Field>;

/**
 * Who may call an operation: anyone, a signed-in user, an administrator, the holder of a credential of its own,
 * or a user signed in on the screen, whose personal API key is refused (`session`).
 */
export type Access = 'public' | 'user' | 'admin' | 'token' | 'session' | 'project-share';

export interface Operation {
  /** Unique id, also the OpenAPI `operationId`. */
  id: string;
  group: string;
  method: Method;
  /** URL template. A `{name}` segment is a path parameter described under the same name in `params`. */
  path: string;
  summary: string;
  description?: string;
  access: Access;
  params?: Fields;
  query?: Fields;
  body?: Fields;
  binaryBody?: boolean;
  /** Requires an Idempotency-Key UUID. CLI/MCP may supply request_id or let the client generate one. */
  idempotencyKey?: boolean;
  /** The CLI command, such as `issue list`. Operations without one are reached with `tasklog api`. */
  cli?: string;
  /** The MCP tool name. Operations without one are not offered as a tool. */
  tool?: string;
  /** For a list response: the property that holds the rows, and the columns shown unless others are asked for. */
  list?: { rows: string; columns: readonly string[] };
  /** The media type of a response that is not JSON. */
  produces?: string;
  /** Removes data. The CLI asks for confirmation and the tool is marked destructive. */
  destructive?: boolean;
  /** Dotted paths of the answer that the CLI and the tools leave out, such as the caller's own API key. */
  secret?: readonly string[];
}

export interface Group {
  id: string;
  title: string;
  description: string;
}
