import { expect, test } from 'bun:test';
import * as diagram from '../../routes/api/ai/diagram.ts';
import { diagramInstructions } from '../../server/diagrams/ai.ts';
import { issueApiKey } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';
import type { Env } from '../../server/types.ts';

const path = '/api/ai/diagram';
const plan = {
  title: '公開申請',
  kind: 'flow',
  nodes: [
    { id: 'a', label: '申請', shape: 'terminal' },
    { id: 'b', label: '承認する？', shape: 'decision' },
    { id: 'c', label: '公開' },
    { id: 'd', label: '修正' },
  ],
  edges: [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c', label: '承認' },
    { from: 'b', to: 'd', label: '差し戻し' },
    { from: 'd', to: 'a' },
  ],
};

async function fixture(enabled = true, backend = true) {
  const calls: { model: string; input: { messages: { role: string; content: string }[]; max_tokens: number } }[] = [];
  let output: unknown = plan;
  const AI = {
    async run(model: string, input: (typeof calls)[number]['input']) {
      calls.push({ model, input });
      if (output instanceof Error) throw output;
      return { response: output };
    },
  };
  const { env, sqlite } = await seededEnv({
    DIAGRAMS_MODE: enabled ? 'single' : 'off',
    ...(backend ? { AI: AI as unknown as Env['AI'] } : {}),
  });
  const member = userIdOf(sqlite, 'sato');
  const app = createRouteApp(env, { [path]: diagram });
  const headers = { Cookie: sessionCookieFor(sqlite, member) };
  const post = (body: unknown, auth: Record<string, string> = headers) => app.request(path, { method: 'POST', headers: auth, body });
  return {
    post,
    calls,
    sqlite,
    member,
    output: (next: unknown) => {
      output = next;
    },
  };
}

test('AI diagram returns an editable plan only, spends one AI request and never passes project data to the model', async () => {
  const f = await fixture();
  const prompt = '公開申請の流れを、差し戻しも含めて描いて';
  const result = await f.post({ prompt, kind: 'flow' });
  expect(result.status).toBe(200);
  expect(result.headers.get('Cache-Control')).toContain('no-store');
  expect(result.data.plan).toEqual(plan);
  expect(f.calls.length).toBe(1);
  expect(f.calls[0]).toMatchObject({
    model: '@cf/google/gemma-4-26b-a4b-it',
    input: { chat_template_kwargs: { enable_thinking: false }, response_format: { type: 'json_object' } },
  });
  const { input } = f.calls[0];
  expect(input.messages.map((m) => m.role)).toEqual(['system', 'user']);
  expect(input.messages[1].content).toBe(prompt);
  expect(input.messages[0].content).toContain('flow');
  expect(input.max_tokens).toBeLessThanOrEqual(2048);
  expect(JSON.stringify(input.messages)).not.toContain('TASK-');
  expect(f.sqlite.prepare("SELECT count FROM rate_limits WHERE bucket_key LIKE 'ai:%'").get()?.count).toBe(1);
  for (const table of ['diagrams', 'diagram_spaces', 'diagram_revisions']) {
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(0);
  }
  f.output('```json\n' + JSON.stringify(plan) + '\n```');
  expect((await f.post({ prompt })).data.plan).toEqual(plan);
});

test('AI diagram checks session, member access, feature switches and input before inference', async () => {
  const f = await fixture();
  const body = { prompt: '新規登録から利用開始まで' };
  expect((await f.post(body, {})).status).toBe(401);
  expect((await f.post(body, { 'X-API-Key': issueApiKey(f.sqlite, f.member) })).status).toBe(403);
  for (const invalid of [{}, { prompt: '   ' }, { prompt: 'x'.repeat(2001) }, { ...body, kind: 'svg' }, { ...body, project_id: 1 }]) {
    expect((await f.post(invalid)).status).toBe(422);
  }
  f.sqlite.exec('UPDATE org_settings SET ai_enabled=0');
  expect((await f.post(body)).data.error.code).toBe('AI_DISABLED');
  f.sqlite.exec('UPDATE org_settings SET ai_enabled=1');
  f.sqlite.prepare("UPDATE users SET role='guest' WHERE id=?").run(f.member);
  expect((await f.post(body)).status).toBe(403);
  expect(f.calls).toHaveLength(0);
  expect((await (await fixture(false)).post(body)).status).toBe(404);
  expect((await (await fixture(true, false)).post(body)).data.error.code).toBe('AI_NOT_CONFIGURED');
});

test('unusable model responses produce a retryable error and cannot add arbitrary elements or leak upstream failures', async () => {
  const f = await fixture();
  for (const malformed of [
    'not JSON',
    new Error('internal provider failure'),
    { ...plan, edges: plan.edges.map((edge) => ({ ...edge, label: 'a\u0000b' })) },
    { ...plan, nodes: [...plan.nodes, plan.nodes[0]] },
    { ...plan, edges: [{ from: 'a', to: 'missing' }] },
    { ...plan, edges: [...plan.edges, { from: 'c', to: 'c' }] },
    { ...plan, nodes: [...plan.nodes, { id: 'z', label: 'orphan' }] },
    { ...plan, nodes: [...plan.nodes, { id: 'z', label: 'external', shape: 'image', url: 'https://example.invalid' }] },
    { ...plan, kind: 'mindmap' },
    { ...plan, title: 'a'.repeat(201) },
  ]) {
    f.output(malformed);
    const result = await f.post({ prompt: '承認の流れ', kind: 'flow' });
    expect(result.status).toBe(502);
    expect(JSON.stringify(result.data)).not.toContain('internal provider failure');
    expect(result.data.plan).toBeUndefined();
  }
});

test('AI diagram shares the hourly assistant budget, even when another AI tool consumed it', async () => {
  const f = await fixture();
  const body = { prompt: '開発からリリースまで' };
  expect((await f.post(body)).status).toBe(200);
  f.sqlite.prepare('UPDATE rate_limits SET count=60 WHERE bucket_key=?').run('ai:user:' + f.member);
  expect((await f.post(body)).status).toBe(429);
  expect(f.calls).toHaveLength(1);
});

test('architecture guidance keeps the AWS example specific to ECS requests', () => {
  expect(diagramInstructions('auto', 'AWS の ECS の標準の構成')).toContain('ECS on Fargate');
  expect(diagramInstructions('architecture', 'Google Cloud で構築するWebサービス')).not.toContain('Fargate');
  expect(diagramInstructions('flow', 'ECSのリリース手順')).not.toContain('Fargate');
});
