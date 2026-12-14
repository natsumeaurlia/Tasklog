import { it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const viewPath = '../../src/updates.ts';
const apiPath = '../../src/api.ts';
const { bindVersionMenu, showUpdates, versionMenu } = await import(viewPath);
const { state } = await import(apiPath);

it('only claims an expanded operator notice, dismisses it and applies once from settings', async () => {
  const { window } = new JSDOM('<aside class="collapsed"><footer id="sidebar-version"></footer></aside><main></main>');
  const { document } = window;
  const root = document.querySelector('footer')!;
  const settings = document.querySelector('main')!;
  const fetch = globalThis.fetch;
  const saved = { canUpdate: state.canUpdate, serverBuild: state.serverBuild };
  const build = { version: '3.1.0', buildId: 'example', distribution: 'official' };
  Object.assign(globalThis, { window, document });
  Object.defineProperty(document, 'hidden', { value: false });
  Object.assign(root, { getClientRects: () => [{}], getBoundingClientRect: () => ({ top: 100, bottom: 120 }) });
  const calls: string[] = [];
  let offline = true;
  let seen = false;
  let applied = false;
  let releaseNotice!: () => void;
  const pending = new Promise<void>((resolve) => {
    releaseNotice = resolve;
  });
  globalThis.fetch = (async (url: string) => {
    calls.push(url);
    if (url === '/api/health') {
      if (offline) throw new Error('offline');
      return Response.json({ build: { ...build, version: '3.1.1' } });
    }
    if (url.endsWith('/notice')) {
      seen = true;
      await pending;
      return Response.json({ candidate: { id: 'patch' } });
    }
    if (url.endsWith('/apply')) {
      applied = true;
      return Response.json({ jobId: 'job' });
    }
    return Response.json({
      build: applied ? { ...build, version: '3.1.1' } : build,
      candidate: applied ? null : { id: 'patch', version: '3.1.1', seen },
      history: applied ? [{ id: 'job', target_version: '3.1.1', status: 'done', created_at: 1 }] : [],
    });
  }) as typeof fetch;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    Object.assign(state, { canUpdate: false, serverBuild: build });
    showUpdates(root);
    await tick();
    assert.equal(root.textContent, 'v3.1.0');
    assert.equal(calls.length, 0);
    settings.innerHTML = versionMenu();
    bindVersionMenu(settings);
    await tick();
    assert.equal(state.serverBuild, build);
    offline = false;
    bindVersionMenu(settings);
    await tick();
    assert.equal(root.textContent, 'v3.1.1');
    state.canUpdate = true;
    showUpdates(root);
    await tick();
    assert.ok(root.querySelector('.update-expand'));
    assert.equal(seen, false);
    root.parentElement!.classList.remove('collapsed');
    showUpdates(root);
    await tick();
    // Navigate while D1 has recorded the claim but its response has not arrived yet.
    assert.equal(seen, true);
    showUpdates(root);
    await tick();
    root.parentElement!.classList.add('collapsed');
    releaseNotice();
    await tick();
    assert.equal(root.querySelector('.update-patch'), null);
    assert.ok(root.querySelector('.update-expand'));
    root.parentElement!.classList.remove('collapsed');
    showUpdates(root);
    await tick();
    assert.equal(root.querySelector('.update-patch')?.getAttribute('aria-label'), 'Tasklog 全体を v3.1.1 に更新');
    assert.ok(root.querySelector('.update-expand'));
    const notice = root.querySelector('.update-patch');
    bindVersionMenu(settings);
    await tick();
    assert.equal(root.querySelector('a')?.textContent, 'v3.1.1');
    assert.equal(root.querySelector('.update-patch'), notice);
    root.querySelector('.update-dismiss')!.click();
    showUpdates(root);
    await tick();
    assert.equal(root.textContent, 'v3.1.0');
    showUpdates(settings, true);
    await tick();
    settings.querySelector('button')!.click();
    await tick();
    assert.ok(settings.textContent?.includes('更新済み'));
    assert.equal(calls.filter((p) => p.endsWith('/notice')).length, 1);
    assert.equal(calls.filter((p) => p.endsWith('/apply')).length, 1);
  } finally {
    Object.assign(state, saved);
    globalThis.fetch = fetch;
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
  }
});
