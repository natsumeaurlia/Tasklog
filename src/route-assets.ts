const retryKey = 'tasklog:route-asset-reload';

/** A tab can still refer to the previous build's chunks after a deployment.
 * Only recover at navigation boundaries, never while an editor imports a tool. */
export function recoverRouteAsset(error: unknown, content: HTMLElement, reload = () => window.location.reload()): boolean {
  if (!(error instanceof Error) || 'status' in error) return false;
  if (
    !/^(Unable to preload CSS for |Failed to fetch dynamically imported module:|error loading dynamically imported module:|Importing a module script failed\.)/i.test(
      error.message
    )
  )
    return false;

  const view = content.ownerDocument.defaultView;
  let retry = false;
  if (view && view.navigator.onLine) {
    try {
      const last = Number(view.sessionStorage.getItem(retryKey));
      if (!last || Date.now() - last > 60_000) {
        view.sessionStorage.setItem(retryKey, String(Date.now()));
        retry = true;
      }
    } catch (err) {
      console.warn('再読み込みの試行時刻を保存できないため、手動での再読み込みを案内します。', err);
    }
  }
  if (retry) {
    content.innerHTML = '<div class="card"><p role="status">最新の画面を読み込んでいます…</p></div>';
    reload();
  } else {
    content.innerHTML =
      '<div class="card"><div class="empty-state" role="alert"><p>画面を読み込めませんでした。接続を確認して、もう一度お試しください。</p><button type="button" class="btn btn-primary">再読み込み</button></div></div>';
    content.querySelector('button')!.onclick = reload;
  }
  return true;
}
