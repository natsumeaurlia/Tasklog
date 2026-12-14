export class DiagramError extends Error {
  readonly status: number;
  readonly code: string;
  readonly current?: unknown;
  constructor(message: string, status = 422, code = 'INVALID_DIAGRAM', current?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.current = current;
  }
}

export function invalid(message = '図のデータが正しくありません'): never {
  throw new DiagramError(message);
}
export function unavailable(): never {
  throw new DiagramError('図が見つかりません', 404, 'NOT_FOUND');
}
export function forbidden(): never {
  throw new DiagramError('この図を変更する権限がありません', 403, 'FORBIDDEN');
}
export function mismatchedRequest(): never {
  throw new DiagramError('同じリクエスト識別子が異なる操作で使用されています', 409, 'IDEMPOTENCY_CONFLICT');
}
export function missingObject(rev?: number): never {
  const hint = rev && rev > 1 ? ' 履歴から直前の版を開いてください。' : ' 再読み込みしてください。';
  throw new DiagramError('保存したデータを読み込めません。' + hint, 503, 'DIAGRAM_DATA_MISSING');
}
export function tooLarge(): never {
  throw new DiagramError('ファイルのサイズが上限を超えています', 413, 'PAYLOAD_TOO_LARGE');
}
