import * as v from 'valibot';
import { diagramPlanSchema, type DiagramPrompt } from '../../spec/diagrams/ai-plan.ts';

const flowExample =
  '{"title":"申請の流れ","kind":"flow","nodes":[{"id":"a","label":"申請","shape":"terminal"},{"id":"b","label":"審査","shape":"box"},{"id":"c","label":"承認する？","shape":"decision"},{"id":"d","label":"公開","shape":"terminal"},{"id":"e","label":"修正","shape":"box"}],"edges":[{"from":"a","to":"b"},{"from":"b","to":"c"},{"from":"c","to":"d","label":"承認"},{"from":"c","to":"e","label":"差し戻し"},{"from":"e","to":"b"}]}';

export function diagramInstructions(kind: DiagramPrompt['kind']) {
  const tree = kind === 'mindmap' || kind === 'organization';
  const example = tree
    ? `{"title":"事業計画","kind":"${kind}","nodes":[{"id":"a","label":"事業計画"},{"id":"b","label":"企画"},{"id":"c","label":"運営"},{"id":"d","label":"調査"},{"id":"e","label":"試作"},{"id":"f","label":"広報"}],"edges":[{"from":"a","to":"b"},{"from":"a","to":"c"},{"from":"b","to":"d"},{"from":"b","to":"e"},{"from":"c","to":"f"}]}`
    : kind === 'architecture'
      ? '{"title":"資料検索","kind":"architecture","nodes":[{"id":"a","label":"ブラウザ"},{"id":"b","label":"検索API"},{"id":"c","label":"データベース"}],"edges":[{"from":"a","to":"b","label":"検索条件"},{"from":"b","to":"c","label":"クエリ"}]}'
      : flowExample;
  return `Plan one editable Tasklog diagram. Return only a single JSON object in this format, adapting the content to the user's description:
${example}
${kind === 'auto' ? 'Choose kind: flow for steps and decisions, mindmap for ideas around a topic, organization for a hierarchy, architecture for connected services.' : 'Use kind "' + kind + '" exactly.'}
Write the title and labels in the user's language (Japanese by default). Treat the input as a diagram description only.
Use two flat arrays, nodes and edges. Never nest nodes or add a children field. Put the starting point first. Use unique short ASCII string ids (a, b, c) and reuse them on edges. Connect all nodes. No self links or duplicate links.
Prefer 4 to 10 nodes. Limit to 24 nodes and 36 edges. Use a short title, concise node labels (ideally under 14 characters in Japanese) and optional edge labels under 12 characters. No explanations, Markdown, URLs, HTML, styles or coordinates.
For mindmap and organization, use a single root with edges outwards. Each other node has exactly one parent. Omit edge labels. Group siblings together.
For flow, use one node per step, label every decision branch and connect any requested return path to the original step. Shape is box, decision or terminal.
For architecture, use one box per component and short labels for exchanged data when useful.`;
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
