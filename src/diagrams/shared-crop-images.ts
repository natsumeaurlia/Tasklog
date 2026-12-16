/** The anonymous reader can fetch only opaque, explicitly shared PNGs, never diagram resources. */
export function sharedCropImages(ids: unknown, issueToken?: string): string {
  if (!Array.isArray(ids)) return '';
  const valid = ids.filter((id): id is string => typeof id === 'string' && /^c_[a-f0-9-]{36}$/.test(id));
  if (!valid.length || (issueToken !== undefined && !/^[a-zA-Z0-9_-]{16,128}$/.test(issueToken))) return '';
  const prefix = issueToken === undefined ? 'project' : encodeURIComponent(issueToken);
  const images = valid.map(
    (id, index) =>
      `<img data-shared-crop src="/api/share/${prefix}/diagram-crops/${id}" alt="共有された図の範囲 ${index + 1}"
       loading="lazy" decoding="async" referrerpolicy="no-referrer" style="display:block;max-width:100%;height:auto;margin:8px auto">`
  );
  return `<section class="card card-body" aria-label="共有された図"><strong>共有された図</strong>${images.join('')}</section>`;
}

/** A rate-limited image can be retried without discarding a comment draft
 * or loading every successful crop again. */
export function bindSharedCropRetries(host: HTMLElement) {
  for (const image of host.querySelectorAll<HTMLImageElement>('img[data-shared-crop]')) {
    const src = image.getAttribute('src');
    if (!src) continue;
    const retry = host.ownerDocument.createElement('button');
    retry.type = 'button';
    retry.className = 'btn btn-sm';
    retry.textContent = '画像を再読み込み';
    retry.setAttribute('aria-label', image.alt + 'を再読み込み');
    const failed = () => {
      if (!retry.isConnected) image.after(retry);
    };
    image.addEventListener('error', failed);
    image.addEventListener('load', () => retry.remove());
    retry.onclick = () => {
      retry.remove();
      image.setAttribute('src', src);
    };
    if (image.complete && !image.naturalWidth) failed();
  }
}
