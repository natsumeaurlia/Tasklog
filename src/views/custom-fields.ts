import { asText, esc } from '../api.ts';
import type { ApiData } from '../api.ts';

export const CUSTOM_FIELD_TYPE_LABELS: Record<string, string> = {
  text: '文字列',
  textarea: '文章',
  number: '数値',
  date: '日付',
  select: '選択リスト',
};

const INPUT_PREFIX = 'cf_';

function inputHtml(field: ApiData, value: unknown): string {
  const name = `${INPUT_PREFIX}${field.id}`;
  const required = field.required ? 'required' : '';
  const current = asText(value);
  if (field.field_type === 'textarea') {
    return `<textarea class="form-control" name="${name}" ${required} style="min-height:64px;">${esc(current)}</textarea>`;
  }
  if (field.field_type === 'select') {
    const options = (field.options || []) as string[];
    return `<select class="form-control" name="${name}" ${required}>
      <option value=""></option>
      ${options.map((o) => `<option value="${esc(o)}" ${o === current ? 'selected' : ''}>${esc(o)}</option>`).join('')}
    </select>`;
  }
  const type = field.field_type === 'number' ? 'number' : field.field_type === 'date' ? 'date' : 'text';
  const step = field.field_type === 'number' ? 'step="any"' : '';
  return `<input class="form-control" type="${type}" ${step} name="${name}" ${required} value="${esc(current)}" />`;
}

/** Rows for the issue form's attribute grid, one per custom field of the project. */
export function customFieldRowsHtml(fields: ApiData[], values: Record<string, unknown>): string {
  return fields
    .map(
      (f) => `<div class="issue-meta-row">
        <span class="issue-meta-label">${esc(f.name)}${f.required ? ' <span style="color:#d9534f;">*</span>' : ''}</span>
        <div class="issue-meta-val">${inputHtml(f, values[f.id])}</div>
      </div>`
    )
    .join('');
}

/** Moves the `cf_<id>` entries of a form payload into the `custom_fields` object the issue API reads. */
export function takeCustomFieldValues(payload: Record<string, unknown>): Record<string, string> {
  const values: Record<string, string> = {};
  for (const key of Object.keys(payload)) {
    if (!key.startsWith(INPUT_PREFIX)) continue;
    values[key.slice(INPUT_PREFIX.length)] = asText(payload[key]);
    delete payload[key];
  }
  return values;
}

/** Rows for the issue detail's attribute table. */
export function customFieldDetailRowsHtml(fields: ApiData[], values: Record<string, unknown>): string {
  return fields
    .map((f) => {
      const v = values[f.id];
      const shown = v == null || v === '' ? '' : f.field_type === 'textarea' ? esc(v).replace(/\n/g, '<br>') : esc(v);
      return `<div class="issue-meta-row">
        <span class="issue-meta-label">${esc(f.name)}</span>
        <span class="issue-meta-val">${shown}</span>
      </div>`;
    })
    .join('');
}
