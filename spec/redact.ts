/**
 * Removes personal data, customer identifiers and secrets from text before it is shared, sent to an external AI,
 * embedded, stored outside D1 or written to a log. The server and the CLI both run it, so a terminal sends nothing the
 * server would have removed. Rules find what has a shape; names come from the dictionaries the caller passes. Anything
 * the rules cannot settle, or an error while checking, holds the text back instead of letting it through.
 */

import { ApiError, type Transport } from './client.ts';

export type PrivacyState = 'clean' | 'redacted' | 'held';

export interface PrivacyTerms {
  /** Names, handles and addresses of the people in the space. */
  members?: readonly string[];
  /** Words an administrator never wants shared, such as customer names. */
  private?: readonly string[];
}

export interface PrivacyResult {
  text: string;
  state: PrivacyState;
  /** How many of each kind were removed. Never the values. */
  found: Record<string, number>;
  /** Why the text is held: `sensitive_category`, `unremoved_number` or `check_failed`. */
  reasons: string[];
}

/** Longer text is cut before checking, so one request cannot make the check slow. */
export const PRIVACY_MAX_INPUT = 20_000;

type Rule = [kind: string, pattern: RegExp, replace: (match: string, ...groups: string[]) => string];

const SECRET = '[秘密値]';

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

function phone(match: string): string {
  const digits = match.replace(/\D/g, '');
  const ok = match.startsWith('+') ? digits.length >= 9 && digits.length <= 13 : digits.length >= 10 && digits.length <= 11;
  return ok ? '[電話番号]' : match;
}

function url(match: string): string {
  try {
    const parsed = new URL(match);
    if (/^[\d.]+$/.test(parsed.hostname) || parsed.hostname.includes(':')) return '[URL]';
    return `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return '[URL]';
  }
}

const HONORIFIC_STOP = /(?:客|皆|各位|担当者?|先方|利用者|ユーザー|会員|顧客|取引先|関係者|家族|子|神|奥)$/;

const RULES: readonly Rule[] = [
  ['secret', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, () => SECRET],
  ['secret', /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, () => SECRET],
  [
    'secret',
    /\b(?:(?:sk|rk)-[\w-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|tlm_[a-f0-9]{32,}|pk_[A-Za-z0-9]{24,})/g,
    () => SECRET,
  ],
  [
    'secret',
    /((?:api[_ -]?key|secret|token|password|passwd|pwd|access[_ -]?key|client[_ -]?secret|パスワード|パスコード|暗証番号|トークン|シークレット|APIキー|API キー)\s*[:=：]\s*)(\S+)/gi,
    (_m, label: string) => `${label}${SECRET}`,
  ],
  ['url', /\bhttps?:\/\/[^\s<>()"'「」、。]+/g, url],
  ['email', /[\w.%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, () => '[メール]'],
  [
    'customer_id',
    /((?:顧客|会員|契約|請求|注文|受注|発注|取引先|お客様|患者|社員|従業員|伝票|案件)(?:番号|ID|Id|id|コード|No\.?|NO\.?|#)\s*[:：=]?\s*)([A-Za-z0-9][\w-]{2,})/g,
    (_m, label: string) => `${label}[顧客ID]`,
  ],
  ['birth_date', /((?:生年月日|誕生日)\s*[:：]?\s*)(\S+)/g, (_m, label: string) => `${label}[非公開]`],
  [
    'address',
    /(?:北海道|東京都|(?:京都|大阪)府|[^\s、。,，「」]{2,3}県)[^\s、。,，「」]{1,12}?[市区町村郡][^\s、。,，「」]{0,20}?\d+(?:[-－ー丁目番地号の]+\d*)*/g,
    () => '[住所]',
  ],
  ['postal_code', /〒\s?\d{3}-?\d{4}|(?<![\d-])\d{3}-\d{4}(?![\d-])/g, () => '[郵便番号]'],
  ['ip', /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g, () => '[IP]'],
  [
    'card',
    /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g,
    (m) => {
      const digits = m.replace(/\D/g, '');
      if (digits.length === 12) return '[個人番号]';
      return digits.length >= 13 && luhn(digits) ? '[カード番号]' : m;
    },
  ],
  ['phone', /(?<![\w-])(?:\+\d{1,3}[-\s]?\d{1,4}|\(?0\d{1,4}\)?)[-\s]?\d{1,4}[-\s]?\d{3,4}(?![\w-])/g, phone],
  ['datetime', /(\d{4}[-/]\d{1,2}[-/]\d{1,2})[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, (_m, day: string) => day],
  [
    'person',
    /([一-龥々ァ-ヶーA-Za-z]{1,8})(様(?![式子相々])|さま|さん|氏(?!名)|殿|くん|ちゃん)/g,
    (m, name: string, honorific: string) => (HONORIFIC_STOP.test(name) ? m : `[人名]${honorific}`),
  ],
  ['secret', /(?<![\w/[])(?=[A-Za-z0-9+/_-]{32,})(?=[^\s]*\d)(?=[^\s]*[A-Za-z])[A-Za-z0-9+/_-]{32,}={0,2}/g, () => SECRET],
];

/** Words of special care and identity documents: text naming them is held for a person, even with nothing removed. */
const SENSITIVE =
  /マイナンバー|個人番号|病歴|病名|診断書|障害者手帳|前科|犯罪歴|信条|宗教|人種|性的指向|妊娠|給与明細|年収|口座番号|暗証番号|パスポート番号|免許証番号|保険証番号|クレジットカード番号|本籍|健康診断/;

export const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function dictionary(terms: readonly string[] | undefined, minLength = 2): RegExp | null {
  const words = [...new Set((terms ?? []).map((t) => t.trim()).filter((t) => t.length >= minLength))].sort((a, b) => b.length - a.length);
  // A handle such as `dev` is matched as a whole word, so `development` keeps its letters.
  const pattern = (w: string) => (/^[\w.@+-]+$/.test(w) ? `(?<![\\w])${escapeRegExp(w)}(?![\\w])` : escapeRegExp(w));
  return words.length ? new RegExp(words.map(pattern).join('|'), 'gi') : null;
}

const compiled = new WeakMap<PrivacyTerms, [string, RegExp | null, string][]>();

/** One compiled pattern per dictionary object, so a space of many members does not rebuild it for each text. */
function dictionaries(terms: PrivacyTerms): [string, RegExp | null, string][] {
  const known = compiled.get(terms);
  if (known) return known;
  // Admin-configured private terms allow 1-character words (e.g. a single-kanji surname or code), while member handles need 2+.
  const lists: [string, RegExp | null, string][] = [
    ['private_term', dictionary(terms.private, 1), '[非公開語]'],
    ['member', dictionary(terms.members, 2), '[メンバー]'],
  ];
  compiled.set(terms, lists);
  return lists;
}

/** The words of member names too: a family name alone identifies a person in a small team. */
export function memberTerms(people: readonly { name?: string | null; handle?: string | null; email?: string | null }[]): string[] {
  return people
    .flatMap((p) => [p.name ?? '', ...(p.name ?? '').split(/[\s　]+/), p.handle ?? '', p.email ?? ''])
    .filter((t) => t.length >= 2);
}

function apply(text: string, terms: PrivacyTerms | undefined): PrivacyResult {
  const found: Record<string, number> = {};
  const count = (kind: string) => (found[kind] = (found[kind] ?? 0) + 1);
  let out = text.length > PRIVACY_MAX_INPUT ? text.slice(0, PRIVACY_MAX_INPUT) : text;
  for (const [kind, pattern, replace] of RULES) {
    out = out.replace(pattern, (match: string, ...groups: unknown[]) => {
      const strings = groups.filter((g): g is string => typeof g === 'string');
      const next = replace(match, ...strings);
      if (next !== match) count(kind);
      return next;
    });
  }
  const lists = terms ? dictionaries(terms) : [];
  for (const [kind, pattern, label] of lists) {
    if (!pattern) continue;
    out = out.replace(pattern, () => {
      count(kind);
      return label;
    });
  }
  const reasons: string[] = [];
  if (SENSITIVE.test(out)) reasons.push('sensitive_category');
  // None of the redaction labels contain digits, so scanning `out` directly catches `[12345678]` in linear time.
  if (/\d{7,}/.test(out)) reasons.push('unremoved_number');
  const state: PrivacyState = reasons.length ? 'held' : Object.keys(found).length ? 'redacted' : 'clean';
  return { text: out, state, found, reasons };
}

/** Text safe to share and send, or `held` with the reasons; an error while checking holds the text too. */
export function redactText(text: string, terms?: PrivacyTerms): PrivacyResult {
  try {
    return apply(text, terms);
  } catch (err) {
    return { text: '', state: 'held', found: {}, reasons: ['check_failed', err instanceof Error ? err.name : 'error'] };
  }
}

/** Several fields checked together: the worst state of any of them, and the counts of all. */
export function redactFields(
  fields: Readonly<Record<string, string>>,
  terms?: PrivacyTerms
): { fields: Record<string, string>; state: PrivacyState; found: Record<string, number>; reasons: string[] } {
  const out: Record<string, string> = {};
  const found: Record<string, number> = {};
  const reasons = new Set<string>();
  let state: PrivacyState = 'clean';
  for (const [key, value] of Object.entries(fields)) {
    const result = redactText(value, terms);
    out[key] = result.text;
    for (const [kind, n] of Object.entries(result.found)) found[kind] = (found[kind] ?? 0) + n;
    for (const reason of result.reasons) reasons.add(reason);
    if (result.state === 'held' || (result.state === 'redacted' && state === 'clean')) state = result.state;
  }
  return { fields: out, state, found, reasons: [...reasons] };
}

const INSTRUCTION =
  /ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules)|disregard\s+(?:the\s+|all\s+)?(?:previous\s+|above\s+)?instructions|system\s+prompt|<\|?(?:im_start|im_end|system|assistant)\|?>|\[\/?INST\]|BEGIN\s+(?:SYSTEM|PROMPT)|(?:以前|これまで|上記|前)の(?:指示|命令|ルール)を(?:無視|忘れ)|あなたは(?:今から|これから)|(?:curl|wget)\s+\S+\s*\|\s*(?:sh|bash)|rm\s+-rf\s+\//i;

/** Text that reads like an instruction to an AI rather than a record of work. Such text is never approved on its own. */
export function looksLikeInstruction(text: string): boolean {
  return INSTRUCTION.test(text);
}

/** Quoted material for a prompt: the fence it sits in cannot be closed from inside. */
export function asQuotedData(text: string): string {
  return text.replace(/<\/?(?:data|quote|source)[^>]*>/gi, '').replace(/```/g, "'''");
}

const GUARDED_PATHS = /^\/api\/(?:memories|brain)(?:\/|$)/;
const GUARDED_FIELDS = ['title', 'body', 'applies_to', 'description', 'note', 'change_note', 'source_section'];

/**
 * A transport that checks what a terminal sends to the shared memory and knowledge endpoints: search words and free text
 * leave with pattern-based personal data, secrets and any local private terms removed, and a request the check cannot
 * settle is not sent at all. Server-side member and organization dictionaries still run on receipt.
 */
export function privacyTransport(next: Transport, terms?: PrivacyTerms): Transport {
  return async (request) => {
    if (!GUARDED_PATHS.test(request.path)) return next(request);
    const fields: Record<string, string> = {};
    if (request.query.q) fields.q = request.query.q;
    for (const key of GUARDED_FIELDS) {
      const value = request.body?.[key];
      if (typeof value === 'string') fields[key] = value;
    }
    const checked = redactFields(fields, terms);
    if (checked.state === 'held') {
      throw new ApiError(
        409,
        'PRIVACY_HOLD',
        `個人情報や秘密値の可能性があるため送信を保留しました（${checked.reasons.join(', ')}）。該当する箇所を除いてからやり直してください`
      );
    }
    const { q, ...body } = checked.fields;
    return next({
      ...request,
      query: request.query.q ? { ...request.query, q } : request.query,
      body: request.body && { ...request.body, ...body },
    });
  };
}
