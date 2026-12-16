import * as v from 'valibot';

export const diagramKinds = ['flow', 'mindmap', 'organization', 'architecture'] as const;
export const diagramPromptLimit = 2000;
export const diagramPromptSchema = v.strictObject({
  prompt: v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(diagramPromptLimit)),
  kind: v.optional(v.picklist(['auto', ...diagramKinds]), 'auto'),
});
export type DiagramPrompt = v.InferOutput<typeof diagramPromptSchema>;

const id = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,32}$/));
const text = (limit: number) =>
  v.pipe(
    v.string(),
    v.trim(),
    v.nonEmpty(),
    v.maxLength(limit),
    v.check((s) => !s.includes('\u0000'))
  );

// The model describes relationships, never executable markup, assets, coordinates or persistent IDs.
const graph = v.strictObject({
  title: text(80),
  kind: v.picklist(diagramKinds),
  nodes: v.pipe(
    v.array(
      v.strictObject({
        id,
        label: text(48),
        shape: v.optional(v.picklist(['box', 'decision', 'terminal'])),
      })
    ),
    v.minLength(2),
    v.maxLength(24)
  ),
  edges: v.pipe(
    v.array(
      v.strictObject({
        from: id,
        to: id,
        label: v.optional(
          v.pipe(
            v.string(),
            v.trim(),
            v.maxLength(16),
            v.check((s) => !s.includes('\u0000'))
          )
        ),
      })
    ),
    v.minLength(1),
    v.maxLength(36)
  ),
});
export type DiagramPlan = v.InferOutput<typeof graph>;

function validGraph({ nodes, edges, kind }: DiagramPlan) {
  const ids = new Set(nodes.map((n) => n.id));
  if (ids.size !== nodes.length) return false;
  const tree = kind === 'mindmap' || kind === 'organization';
  const links = new Set<string>();
  const adjacent = new Map(nodes.map((n) => [n.id, new Set<string>()]));
  const children = new Set<string>();
  for (const { from, to } of edges) {
    if (from === to || !ids.has(from) || !ids.has(to)) return false;
    const key = from + ':' + to;
    if (links.has(key) || (tree && children.has(to))) return false;
    links.add(key);
    children.add(to);
    adjacent.get(from)!.add(to);
    adjacent.get(to)!.add(from);
  }
  if (tree && children.size !== nodes.length - 1) return false;
  const reachable = new Set([nodes[0].id]);
  for (const id of reachable) for (const next of adjacent.get(id)!) reachable.add(next);
  return reachable.size === nodes.length;
}

export const diagramPlanSchema = v.pipe(graph, v.check(validGraph));
