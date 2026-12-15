import { and, eq, sql } from 'drizzle-orm';
import { Parser } from 'htmlparser2';
import { authUserColumns } from './auth.ts';
import { commitIssueChange } from './connector/events.ts';
import { recordActivity } from './db.ts';
import { nowSql, extractIssueKeys } from './http.ts';
import { reindexIssue, upsertSearchIndex } from './jp-search.ts';
import { orm, rawBatchItem } from './orm.ts';
import { projectRole } from './projects.ts';
import { consumeRateLimit } from './rate-limit.ts';
import { issueComments, issues, users } from './schema.ts';
import { dispatchProjectWebhooks } from './webhooks.ts';
import type { ParsedEmail } from 'void/email';
import type { Env, IssueRow, IssueTypeRow, ProjectRow, StatusRow } from './types.ts';

/** An inbound message with its subject and body already decoded by `parseEmail` from `void/email`. */
export interface InboundEmail {
  /** Envelope sender and recipient, as Cloudflare received them. */
  from: string;
  to: string;
  /** The address of the From header, which DMARC protects. */
  headerFrom: string | null;
  /** Every Authentication-Results and ARC-Authentication-Results value, those the sender wrote included. */
  authResults: string[];
  subject: string;
  text: string;
}

/** Text past this length is not read: the body keeps 10,000 characters of it. The markup before it has no limit. */
const MAX_TEXT_LENGTH = 200_000;
/** Tags nested past this depth are not read: the parser searches its open tags for every end tag, and no real mail nests this deep. */
const MAX_DEPTH = 500;
/** `title` and not `head`: a document may leave `</head>` out, and the parser then keeps `head` open over the body. */
const SKIPPED = new Set(['script', 'style', 'title']);
const LINE_END = new Set(['p', 'div', 'li']);

/** The text of an HTML part: a line break for each block end, no tags, and none of the script, style or title text. */
function htmlToText(html: string): string {
  let out = '';
  let skipped = 0;
  let depth = 0;
  const add = (text: string) => {
    out += text;
    if (out.length > MAX_TEXT_LENGTH) parser.pause();
  };
  const parser = new Parser({
    // By name alone: `onopentag` would have the parser collect every attribute first.
    onopentagname(name) {
      if (++depth > MAX_DEPTH) parser.pause();
      if (SKIPPED.has(name)) skipped++;
      else if (name === 'br') add('\n');
    },
    ontext(text) {
      if (!skipped) add(text);
    },
    onclosetag(name) {
      depth--;
      if (SKIPPED.has(name)) skipped--;
      else if (LINE_END.has(name)) add('\n');
    },
  });
  parser.end(html);
  return out.slice(0, MAX_TEXT_LENGTH).replace(/\u00a0/g, ' ');
}

/** The decoded fields of a parsed message. A mail with only an HTML part keeps its text without the tags. */
export function inboundFromParsed(
  envelope: { from: string; to: string },
  parsed: Pick<ParsedEmail, 'subject' | 'text' | 'html' | 'from' | 'headers'>
): InboundEmail {
  // From the parsed headers, not `message.headers`, which joins repeated fields into one value.
  const authResults = parsed.headers
    .filter(({ key }) => key === 'authentication-results' || key === 'arc-authentication-results')
    .map(({ value }) => value);
  return {
    from: envelope.from,
    to: envelope.to,
    headerFrom: parsed.from?.address ?? null,
    authResults,
    subject: parsed.subject || '',
    text: parsed.text || htmlToText(parsed.html || ''),
  };
}

/**
 * True when one result says the sender failed: DMARC failed, or SPF failed and that same result shows no DKIM pass
 * of the sender's domain or a parent of it. Each result stands alone, so a header the sender wrote can make the mail
 * fail but cannot excuse another header's failure.
 */
function failedAuthentication(results: string[], senderDomain: string): boolean {
  return results.some((value) => {
    const parts = value.split(';').map((part) => part.trim());
    const says = (verdict: RegExp) => parts.some((part) => verdict.test(part));
    const signedBySender = parts.some((part) => {
      const signer = /^dkim\s*=\s*pass\b.*\bheader\.d\s*=\s*(\S+)/i.exec(part)?.[1].toLowerCase().replace(/\.$/, '');
      return signer !== undefined && (senderDomain === signer || senderDomain.endsWith(`.${signer}`));
    });
    return says(/^dmarc\s*=\s*fail\b/i) || (says(/^spf\s*=\s*(soft)?fail\b/i) && !signedBySender);
  });
}

const SENDER_HOURLY_LIMIT = 60;

/** What became of an inbound mail. A refused mail changed nothing. */
export type InboundOutcome =
  | { accepted: 'issue' | 'comment'; issueKey: string }
  | { refused: 'unauthenticated' | 'unknown_project' | 'unknown_sender' | 'not_a_member' | 'rate_limited' };

/**
 * Inbound Email-to-Issue. A mail acts as the Tasklog user whose address sent it, with that user's access:
 * - The address `<PROJECT_KEY>@your-domain` (or `issues+<PROJECT_KEY>@your-domain`) names the project.
 * - The sender must be an active user who can open that project; anyone else is refused.
 * - A subject carrying the key of an issue in that project (e.g. `[TASK-12]`) appends a comment to it,
 *   any other subject creates a new issue.
 *
 * The sender is the envelope address, and the From header must name the same address. A domain without DMARC is
 * still only as strong as the sender authentication of the mail platform in front of it.
 */
export async function handleInboundEmail(
  message: InboundEmail,
  env: Pick<Env, 'DB' | 'APP_URL'>,
  ctx: Pick<ExecutionContext, 'waitUntil'>
): Promise<InboundOutcome> {
  const fromEmail = String(message.from || '')
    .trim()
    .toLowerCase();
  const toEmail = String(message.to || '').trim();
  const subject = message.subject.trim() || '(件名なし)';
  const bodyText = message.text.trim().slice(0, 10000);
  if (
    message.headerFrom?.trim().toLowerCase() !== fromEmail ||
    failedAuthentication(message.authResults, fromEmail.slice(fromEmail.lastIndexOf('@') + 1))
  ) {
    return { refused: 'unauthenticated' };
  }

  const localPart = toEmail.split('@')[0] || '';
  const candidateKey = (localPart.includes('+') ? localPart.split('+').pop()! : localPart).toUpperCase();
  const activeSender = and(eq(sql`LOWER(${users.email})`, fromEmail), eq(users.status, 'active'));
  const senderQuery = rawBatchItem(env.DB, orm(env.DB).select(authUserColumns).from(users).where(activeSender));
  const [projRes, senderRes] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM projects WHERE project_key = UPPER(?)').bind(candidateKey),
    senderQuery.statement,
  ]);
  const project = projRes.results[0] as ProjectRow | undefined;
  if (!project || project.importing) return { refused: 'unknown_project' };

  const sender = senderQuery.rows(senderRes).at(0);
  if (!sender) return { refused: 'unknown_sender' };
  if (!(await projectRole(env.DB, sender, project.id))) return { refused: 'not_a_member' };
  const quota = await consumeRateLimit(env.DB, { key: `inbound:sender:${sender.id}`, limit: SENDER_HOURLY_LIMIT, windowSec: 3600 });
  if (!quota.allowed) return { refused: 'rate_limited' };
  const now = nowSql();

  const subjectKeys = extractIssueKeys(subject);
  const existing =
    subjectKeys.length === 0
      ? null
      : ((
          await env.DB.prepare('SELECT * FROM issues WHERE project_id = ? AND issue_key IN (SELECT UPPER(value) FROM json_each(?))')
            .bind(project.id, JSON.stringify(subjectKeys))
            .all<IssueRow>()
        ).results.sort((a, b) => subjectKeys.indexOf(a.issue_key.toUpperCase()) - subjectKeys.indexOf(b.issue_key.toUpperCase()))[0] ??
        null);
  if (existing) {
    const content = `メール返信 (${fromEmail}):\n\n${bodyText}`;
    const change = {
      projectId: project.id,
      event: 'issue.commented',
      actor: sender,
      payload: { issue_key: existing.issue_key, summary: existing.summary, comment: content },
    };
    const {
      results: [cmRes],
      queued,
    } = await commitIssueChange(env, change, [
      orm(env.DB).insert(issueComments).values({ issue_id: existing.id, content, created_by: sender.id, created_at: now, updated_at: now }),
    ]);
    await reindexIssue(env.DB, existing.id);
    await recordActivity(env.DB, {
      projectId: existing.project_id,
      type: 3,
      issueId: existing.id,
      commentId: cmRes.meta.last_row_id,
      content: { issue_key: existing.issue_key, summary: existing.summary, comment: content.slice(0, 140) },
      userId: sender.id,
    });
    dispatchProjectWebhooks(env, ctx, change, queued);
    return { accepted: 'comment', issueKey: existing.issue_key };
  }

  const [typeRes, stRes, seqRes] = await env.DB.batch([
    env.DB.prepare('SELECT id FROM issue_types WHERE project_id = ? ORDER BY display_order ASC LIMIT 1').bind(project.id),
    env.DB.prepare('SELECT id FROM statuses WHERE project_id = ? ORDER BY display_order ASC LIMIT 1').bind(project.id),
    env.DB.prepare('UPDATE projects SET issue_seq = issue_seq + 1, updated_at = ? WHERE id = ? RETURNING issue_seq').bind(now, project.id),
  ]);
  const defType = typeRes.results[0] as Pick<IssueTypeRow, 'id'> | undefined;
  const defSt = stRes.results[0] as Pick<StatusRow, 'id'> | undefined;
  const nextSeq = (seqRes.results[0] as { issue_seq: number }).issue_seq;
  const issueKey = `${project.project_key}-${nextSeq}`;
  const desc = `送信元: ${fromEmail}\n\n${bodyText}`;
  const change = {
    projectId: project.id,
    event: 'issue.created',
    actor: sender,
    payload: { issue_key: issueKey, summary: subject, description: desc.slice(0, 400) },
  };
  const {
    results: [res],
    queued,
  } = await commitIssueChange(env, change, [
    orm(env.DB)
      .insert(issues)
      .values({
        project_id: project.id,
        key_id: nextSeq,
        issue_key: issueKey,
        issue_type_id: defType?.id || null,
        summary: subject,
        description: desc,
        status_id: defSt?.id || null,
        priority_id: 3,
        created_by: sender.id,
        updated_by: sender.id,
        created_at: now,
        updated_at: now,
      }),
  ]);
  await upsertSearchIndex(env.DB, {
    entityType: 'issue',
    entityId: res.meta.last_row_id,
    projectId: project.id,
    entityKey: issueKey,
    title: subject,
    body: desc,
    updatedAt: now,
  });
  await recordActivity(env.DB, {
    projectId: project.id,
    type: 1,
    issueId: res.meta.last_row_id,
    content: { issue_key: issueKey, summary: subject, description: desc.slice(0, 140) },
    userId: sender.id,
  });
  dispatchProjectWebhooks(env, ctx, change, queued);
  return { accepted: 'issue', issueKey };
}
