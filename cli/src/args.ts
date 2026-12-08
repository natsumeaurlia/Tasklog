import { UsageError } from '../../spec/client.ts';

export interface FlagSpec {
  /** The long name without the dashes, in kebab-case. */
  name: string;
  /** One-letter alias. */
  short?: string;
  /** Takes no value: `--name` is true and `--no-name` is false. */
  boolean?: boolean;
}

export interface Parsed {
  /** Every value given for a flag, in order, under the flag's long name. */
  flags: Map<string, (string | boolean)[]>;
  positionals: string[];
}

function splitFlag(written: string, specs: readonly FlagSpec[]): { spec?: FlagSpec; negated?: FlagSpec } {
  const long = written.startsWith('--') ? written.slice(2).replaceAll('_', '-') : null;
  const spec = specs.find((candidate) => (long === null ? candidate.short === written.slice(1) : candidate.name === long));
  if (spec) return { spec };
  const negated = long?.startsWith('no-') ? specs.find((candidate) => candidate.boolean && candidate.name === long.slice(3)) : undefined;
  return { negated };
}

function isKnownOptionToken(token: string, specs: readonly FlagSpec[]): boolean {
  if (token === '--') return true;
  if (!token.startsWith('-') || token === '-') return false;
  const equals = token.indexOf('=');
  const written = equals === -1 ? token : token.slice(0, equals);
  const { spec, negated } = splitFlag(written, specs);
  return Boolean(spec || negated);
}

/**
 * Splits command-line arguments into flags and positionals. A flag is written `--name value`,
 * `--name=value` or `-n value`, and `_` in a name reads as `-`. Everything after `--` is positional.
 */
export function parseArgs(argv: readonly string[], specs: readonly FlagSpec[], options?: { strict?: boolean }): Parsed {
  const flags = new Map<string, (string | boolean)[]>();
  const positionals: string[] = [];
  const add = (name: string, value: string | boolean) => flags.set(name, [...(flags.get(name) ?? []), value]);
  const strict = Boolean(options?.strict);

  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }

    const equals = token.indexOf('=');
    const written = equals === -1 ? token : token.slice(0, equals);
    const inline = equals === -1 ? undefined : token.slice(equals + 1);
    const { spec, negated } = splitFlag(written, specs);
    if (!spec) {
      if (!negated || inline !== undefined) throw new UsageError(`不明なオプションです: ${written}`);
      add(negated.name, false);
      continue;
    }
    if (spec.boolean) {
      if (!strict || inline === undefined) {
        add(spec.name, inline ?? true);
      } else {
        const normalized = inline.trim().toLowerCase();
        if (normalized === 'true' || normalized === '1') add(spec.name, true);
        else if (normalized === 'false' || normalized === '0') add(spec.name, false);
        else throw new UsageError(`${written} には true または false を指定してください`);
      }
      continue;
    }
    if (inline === undefined && (index + 1 >= argv.length || (strict && isKnownOptionToken(argv[index + 1], specs)))) {
      throw new UsageError(`${written} には値が必要です`);
    }
    add(spec.name, inline ?? argv[++index]);
  }
  return { flags, positionals };
}

/** The last value given for a flag that takes one. */
export function flagValue(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name)?.at(-1);
  return value === undefined ? undefined : String(value);
}

/** Whether a boolean flag is on. */
export function flagOn(parsed: Parsed, name: string): boolean {
  const value = parsed.flags.get(name)?.at(-1);
  return value === true || value === 'true' || value === '1';
}
