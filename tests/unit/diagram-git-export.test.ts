import { expect, test } from 'bun:test';
import { diagramGitFile } from '../../src/diagrams/git-export.ts';

const id = 'd_aadf0215-b577-4142-b7dd-15609b928feb';
test('exports a deterministic, version-independent file with a readable and valid scene diff', async () => {
  const scene = { schema: 1, pages: [{ id: 'p_a', name: '確認', elements: [] }] };
  const swapped = { pages: [{ name: '確認', elements: [], id: 'p_a' }], schema: 1 };
  const a = await diagramGitFile(id, 'scene', new Blob([JSON.stringify(scene)]));
  const b = await diagramGitFile(id, 'scene', new Blob([JSON.stringify(swapped)]));
  expect(a.filename).toBe(id + '.json');
  expect(await a.file.text()).toBe(await b.file.text());
  expect(await a.file.text()).toContain('      "name": "確認"');
  expect(JSON.parse(await a.file.text())).toEqual(scene);
});

test('does not normalize imported files, including the BOM and line endings', async () => {
  for (const [format, suffix, data] of [
    ['drawio', '.drawio', '\uFEFF<mxfile>\r\n</mxfile>'],
    ['mermaid', '.mmd', '\uFEFFflowchart TD\r\nA[確認]'],
  ] as const) {
    const original = new Blob([data]);
    const exportResult = await diagramGitFile(id, format, original);
    expect(exportResult.filename).toBe(id + suffix);
    expect(exportResult.file).toBe(original);
  }
});
