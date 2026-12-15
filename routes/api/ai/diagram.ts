import { eq } from 'drizzle-orm';
import * as v from 'valibot';
import { defineHandler } from 'void';
import { diagramPromptSchema } from '../../../spec/diagrams/ai-plan.ts';
import { aiAvailable, callCloudflareOrExternalLLM, handleLlmFailure, spendAiRequest } from '#server/ai.ts';
import { requireSession } from '#server/auth.ts';
import { diagramsEnabled } from '#server/diagrams/access.ts';
import { diagramInstructions, readDiagramPlan } from '#server/diagrams/ai.ts';
import { error, json, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { orgSettings } from '#server/schema.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireSession(c.get('currentUser'), c.req.raw);
  if (denied) return denied;
  if (!diagramsEnabled(c.env) || user.link) return error('作図ボードは利用できません', 404);
  if (user.role === 'guest') return error('図を作成する権限がありません', 403);
  const input = v.safeParse(diagramPromptSchema, await parseBody(c.req.raw));
  if (!input.success) return error('図の種類と説明を確認してください。説明は1〜2,000文字で入力してください。', 422);
  const { prompt, kind } = input.output;
  const org = (await orm(c.env.DB).select().from(orgSettings).where(eq(orgSettings.id, 1)).get()) ?? null;
  if (!aiAvailable(c.env, org)) return handleLlmFailure(org?.ai_enabled === 0 ? { disabled: true } : null)!;
  const spent = await spendAiRequest(c.env.DB, user.id);
  if (spent) return spent;
  // No project, document or diagram data is needed to generate a preview.
  const result = await callCloudflareOrExternalLLM(c.env, org, diagramInstructions(kind, prompt), prompt, {
    json: true,
    maxTokens: 2048,
  }).catch(() => null);
  if (!result?.text) return error('AIに接続できませんでした。時間をおいて再試行してください。', 502, 'AI_UPSTREAM_ERROR');
  const plan = readDiagramPlan(result.text, kind);
  if (!plan)
    return error('図のつながりを読み取れませんでした。手順や分岐を具体的に書いて再生成してください。', 502, 'INVALID_DIAGRAM_PLAN');
  return json({ plan, provider: result.provider }, 200, { 'Cache-Control': 'private, no-store' });
});
