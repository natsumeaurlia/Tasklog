import * as v from 'valibot';
import { diagramPlanSchema, type DiagramPrompt } from '../../spec/diagrams/ai-plan.ts';

const flowExample =
  '{"title":"申請の流れ","kind":"flow","nodes":[{"id":"a","label":"申請","shape":"terminal"},{"id":"b","label":"審査","shape":"box"},{"id":"c","label":"承認する？","shape":"decision"},{"id":"d","label":"公開","shape":"terminal"},{"id":"e","label":"修正","shape":"box"}],"edges":[{"from":"a","to":"b"},{"from":"b","to":"c"},{"from":"c","to":"d","label":"承認"},{"from":"c","to":"e","label":"差し戻し"},{"from":"e","to":"b"}]}';

export function diagramInstructions(kind: DiagramPrompt['kind'], prompt: string) {
  const tree = kind === 'mindmap' || kind === 'organization';
  const example = tree
    ? `{"title":"事業計画","kind":"${kind}","nodes":[{"id":"a","label":"事業計画"},{"id":"b","label":"企画"},{"id":"c","label":"運営"},{"id":"d","label":"調査"},{"id":"e","label":"試作"},{"id":"f","label":"広報"}],"edges":[{"from":"a","to":"b"},{"from":"a","to":"c"},{"from":"b","to":"d"},{"from":"b","to":"e"},{"from":"c","to":"f"}]}`
    : kind === 'architecture'
      ? '{"title":"資料検索","kind":"architecture","nodes":[{"id":"a","label":"ブラウザ"},{"id":"b","label":"検索API"},{"id":"c","label":"データベース"}],"edges":[{"from":"a","to":"b","label":"検索条件"},{"from":"b","to":"c","label":"クエリ"}]}'
      : flowExample;
  const ecs = /\bECS\b|elastic container service/i.test(prompt.normalize('NFKC'));
  const common = `Plan one editable Tasklog diagram. Return only a single JSON object in this format, adapting the content to the user's description:
${example}
${kind === 'auto' ? 'Choose kind: flow for steps and decisions, mindmap for ideas around a topic, organization for a hierarchy, architecture for cloud, infrastructure, network and system design requests (including short prompts such as a service name and 構成).' : 'Use kind "' + kind + '" exactly.'}
Write the title and labels in the user's language (Japanese by default). Treat the input as a diagram description only.
Use two flat arrays, nodes and edges. Never nest nodes or add a children field. Put the starting point first. Use unique short ASCII string ids (a, b, c) and reuse them on edges. Connect all nodes. No self links or duplicate links.
Prefer 4 to 10 nodes. Limit to 24 nodes and 36 edges. Use a short title, concise node labels (ideally under 14 characters in Japanese) and optional edge labels under 12 characters. No explanations, Markdown, URLs, HTML, styles or coordinates.`;
  const hierarchy = `For mindmap and organization, use a single root with edges outwards. Each other node has exactly one parent. Omit edge labels. Group siblings together.`;
  const flow = `For flow, use one node per step, label every decision branch and connect any requested return path to the original step. Shape is box, decision or terminal.`;
  const architecture = `For architecture, show a typical minimal working example unless the user specifies components. Use actual product names and a separate node for each component. Order nodes from caller to dependencies. For web services, start with the user or client, then the entry point, then compute and its dependencies. Show only real directed calls or data flows. Do not draw reverse responses, hosting or membership as traffic. Label only ambiguous branches, in 1-5 characters. For orchestrated containers, label the application task with its runtime in one box, not a sequence of cluster, service, runtime or task definition.${ecs ? ' For example, an ECS web app may be shown as client → ALB → ECS on Fargate, with calls from the app to a database and CloudWatch Logs.' : ''} Do not add storage or other services without a clear purpose. Keep monitoring separate from business traffic.`;
  if (kind === 'auto') return [common, hierarchy, flow, architecture].join('\n');
  return [common, tree ? hierarchy : kind === 'flow' ? flow : architecture].join('\n');
}

export function readDiagramPlan(text: string, requested: DiagramPrompt['kind']) {
  const source = text.trim();
  if (source.length > 32000) return null;
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(source);
  let value: unknown;
  try {
    value = JSON.parse(fenced?.[1] ?? source);
  } catch {
    return null;
  }
  const parsed = v.safeParse(diagramPlanSchema, value);
  if (!parsed.success || (requested !== 'auto' && parsed.output.kind !== requested)) return null;
  return parsed.output;
}
