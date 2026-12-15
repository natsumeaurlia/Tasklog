import { createBlankScene, type Page, type Scene } from './scene.ts';
import { drawing, type Blueprint } from './templates/drawing.ts';
import { starters, starterScene } from './templates/starters.ts';
import { engineering } from './templates/engineering.ts';
import { workshops } from './templates/workshops.ts';
import { planning } from './templates/planning.ts';
import { designTemplates } from './templates/design.ts';

const library = [...engineering, ...workshops, ...planning, ...designTemplates] as const;
type Starter = (typeof starters)[number][0];
export type TemplateName = Starter | (typeof library)[number][0];
export type DiagramTemplate = readonly [TemplateName, string, Blueprint[2], string];

const layouts = new Map<string, Blueprint>(library.map((entry) => [entry[0], entry]));
export const diagramTemplates: readonly DiagramTemplate[] = [
  ...starters,
  ...library.map(([id, name, category, description]): DiagramTemplate => [id, name, category, description]),
];
const byName = new Map<string, DiagramTemplate>(diagramTemplates.map((entry) => [entry[0], entry]));
export const templateCategories = [...new Set(diagramTemplates.map((item) => item[2]))];

export const premiumTemplates: ReadonlySet<TemplateName> = new Set<TemplateName>([
  'azure-monitor',
  'component',
  'deployment',
  'two-by-two',
  'design-thinking',
  'sales-deck',
  'after-action',
  'minutes',
  'okr',
  'five-year',
  'continuity',
  'customer-onboarding',
  'employee-onboarding',
  'spider',
  'sales-process',
  'daily-tasks',
  'research-deck',
  'event-plan',
  'logic-model',
  'sipoc',
  'cluster',
  'dependencies',
  'process-map',
  'creative-brief',
  'ipad',
  'infographic',
  'pros-cons',
]);
const otherTerms: Partial<Record<TemplateName, string>> = {
  flow: '意思決定フローチャート 分岐 承認',
  mind: 'mind map マインドマップ',
  kpt: 'Keep Problem Try 振り返り',
  kanban: 'カンバンボード Kanban',
  wireframe: '基本のワイヤーフレーム UI',
  matrix: 'インパクト・エフォートマトリクス 優先順位',
  timeline: 'プロダクトリリース計画',
  organization: '組織図',
  sitemap: 'サイトマップ',
};

export function templateById(key: string) {
  return byName.get(key);
}

function normalize(text: string) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('×', 'x')
    .replace(/[\s._・／/()-]/gu, '');
}
const terms = new Map(
  diagramTemplates.map(([id, name, category, description]) => [
    id,
    normalize(
      [id, name, category, description, otherTerms[id], layouts.get(id)?.[5], premiumTemplates.has(id) ? 'プレミアム premium' : ''].join(
        ' '
      )
    ),
  ])
);

export function searchTemplates(query = '', category = '', premiumOnly = false): readonly DiagramTemplate[] {
  const keywords = query
    .normalize('NFKC')
    .replaceAll('テンプレート', ' ')
    .split(/[\s()]+/u)
    .map(normalize)
    .filter(Boolean);
  return diagramTemplates.filter(
    ([id, , group]) =>
      (!category || group === category) &&
      (!premiumOnly || premiumTemplates.has(id)) &&
      keywords.every((word) => terms.get(id)!.includes(word))
  );
}

/** Keys stay stable across instantiations while the underlying shapes get fresh IDs. */
export function templateFields(page: Page) {
  return page.elements.flatMap((element, i) =>
    'text' in element && element.text && !element.locked ? [{ key: 't' + (i + 1), element, original: element.text }] : []
  );
}

export function diagramFromTemplate(key: TemplateName): Scene {
  const layout = layouts.get(key);
  if (!layout) {
    const starter = starters.find(([id]) => id === key);
    if (!starter) throw new RangeError('未対応のテンプレートです');
    return starterScene(starter[0]);
  }
  const scene = createBlankScene(layout[1]);
  layout[4](drawing(scene.pages[0]));
  return scene;
}
