import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { callCloudflareOrExternalLLM, handleLlmFailure, spendAiRequest } from '#server/ai.ts';
import { requireAuth } from '#server/auth.ts';
import { json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { orgSettings } from '#server/schema.ts';
import type { OrgSettingsRow } from '#server/types.ts';

const TARGET_LABELS: Partial<Record<string, string>> = {
  issue: '課題の詳細',
  comment: 'コメント',
  wiki: 'Wikiページ',
  document: 'ドキュメント',
};
const MAX_TEXT_LENGTH = 50_000;

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(c.req.raw);
  const text = String(body.text || '').trim();
  const targetLabel = TARGET_LABELS[String(body.target || 'comment')];
  if (!targetLabel) return error('レビュー対象の種類が不正です', 400);
  if (!text) return error('レビュー対象の文章を入力してください', 400);
  if (text.length > MAX_TEXT_LENGTH) return error(`レビューできる文章は${MAX_TEXT_LENGTH}文字までです`, 400);
  const spent = await spendAiRequest(c.env.DB, user.id);
  if (spent) return spent;

  // The schema types ai_provider as any text; the row type narrows it, as the raw read's type argument did.
  const org = (await orm(c.env.DB).select().from(orgSettings).where(eq(orgSettings.id, 1)).get()) as OrgSettingsRow | undefined;
  const llm = await callCloudflareOrExternalLLM(
    c.env,
    org ?? null,
    `あなたはプロジェクト管理AIアシスタントです。入力された${targetLabel}を読みやすく丁寧で抜け漏れのない日本語に推敲し、改善案の本文のみを返してください。`,
    text
  );
  const failed = handleLlmFailure(llm);
  if (failed) return failed;

  return json({
    suggestion: llm!.text,
    provider: llm!.provider,
  });
});
