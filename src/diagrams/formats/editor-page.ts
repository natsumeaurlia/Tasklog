import { loadOriginal, readDiagram, type DiagramInfo } from '../client.ts';
import { drawioPreview, drawioVersion, priorDrawioMapping } from './drawio-version.ts';
import { editorDrafts, type DrawioDraft } from './editor-drafts.ts';
import { createEditorProtocol, editorUrl } from './editor-protocol.ts';
import { importDiagram } from './index.ts';

function downloadXml(xml: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([xml], { type: 'application/xml' }));
  a.download = 'Tasklog-復旧用.drawio';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function mount() {
  const main = document.querySelector('main')!;
  const id = main.dataset.id!;
  const actor = Number(main.dataset.actor);
  const life = new AbortController();
  const { signal } = life;
  const status = document.querySelector<HTMLElement>('#status')!;
  const name = document.querySelector<HTMLElement>('#name')!;
  const back = document.querySelector<HTMLAnchorElement>('#back')!;
  const start = document.querySelector<HTMLButtonElement>('#start')!;
  const download = document.querySelector<HTMLButtonElement>('#download')!;
  const consent = document.querySelector<HTMLElement>('#consent')!;
  const recovery = document.querySelector<HTMLElement>('#recovery')!;
  const drafts = editorDrafts(actor, id);
  const inform = (message: string) => {
    status.textContent = message;
  };
  function failed(error: unknown) {
    if (signal.aborted) return;
    const reason = error instanceof Error ? error.message : '編集を続けられません。';
    inform(reason + (download.hidden ? ' 図に戻って原本を取得できます。' : ' XMLを取得し、図に戻ってファイルから保存できます。'));
  }
  async function authorized(base?: DiagramInfo) {
    const { diagram, revision, capabilities, drawio_editor } = await readDiagram(id);
    signal.throwIfAborted();
    if (
      !Number.isSafeInteger(actor) ||
      drawio_editor?.actor_id !== actor ||
      !capabilities.can_edit ||
      !capabilities.can_read_source ||
      diagram.id !== id ||
      diagram.format !== 'drawio' ||
      diagram.archived_at ||
      diagram.write_mode !== 'single' ||
      !revision?.source_blob ||
      !revision.sha256 ||
      revision.rev !== diagram.head
    )
      throw new Error('この図は現在、外部エディターを利用できません。');
    if (base && (base.head !== diagram.head || base.epoch !== diagram.epoch))
      throw new Error('ほかの版が先に保存されました。最新版に自動で上書きはしません。');
    return { diagram, revision };
  }
  const { diagram } = await authorized();
  name.textContent = diagram.title;
  const version = () => '版' + diagram.head;
  inform(version() + '・同意するまで外部エディターには接続しません。');
  let opening = false;
  async function launch(draft?: DrawioDraft) {
    if (opening) return;
    opening = true;
    start.disabled = true;
    try {
      inform('原本と編集権限を確認しています…');
      const { revision } = await authorized(diagram);
      const file = draft ? new Blob([draft.xml]) : await (await loadOriginal(id, revision, signal)).blob();
      const parsed = await importDiagram(new File([file], 'original.drawio'), signal);
      if (!draft && revision.sha256 !== parsed.sha256) throw new Error('原本の内容が保存時と一致しません。');
      const xml = new TextDecoder('utf-8', { fatal: true }).decode(parsed.source);
      let previous = await priorDrawioMapping(id, revision, signal);
      await authorized(diagram);
      const access = { enabledByAdmin: true, consented: true };
      const url = editorUrl(access);
      if (!url) throw new Error('外部編集が許可されていません。');
      const frame = document.createElement('iframe');
      frame.title = 'draw.io 外部エディター';
      frame.referrerPolicy = 'no-referrer';
      frame.sandbox.add('allow-scripts', 'allow-same-origin');
      frame.src = url;
      consent.hidden = true;
      main.append(frame);
      inform('draw.io を開いています…');
      const key = drafts.createKey();
      let restored = draft;
      let store = Promise.resolve();
      let waiting: DrawioDraft | null | undefined;
      function persist(value?: string) {
        // Coalesce rapid edits without letting a delayed write land after a successful save or discard.
        waiting = value === undefined ? null : { key, base: diagram.head, epoch: diagram.epoch, changed: Date.now(), xml: value };
        store = store
          .then(async () => {
            const row = waiting;
            waiting = undefined;
            if (row === undefined) return;
            if (row) await drafts.write(row);
            else await drafts.remove(key);
          })
          .catch(() => inform('端末の退避データを更新できません。閉じる前にXMLを取得してください。'));
      }
      let loaded = false;
      const attempt = new AbortController();
      function resetLaunch() {
        clearTimeout(timeout);
        attempt.abort();
        frame.remove();
        back.onclick = download.onclick = null;
        download.hidden = true;
        opening = start.disabled = consent.hidden = false;
      }
      const timeout = window.setTimeout(() => {
        if (loaded || signal.aborted) return;
        protocol?.dispose();
        resetLaunch();
        failed(new Error('外部エディターに接続できません。'));
      }, 30_000);
      const protocol = createEditorProtocol(
        access,
        frame.contentWindow,
        xml,
        {
          async authorize() {
            // Re-read the server gate after init. A slow or reloaded frame never inherits stale permissions.
            await authorized(diagram);
            if (!frame.isConnected || signal.aborted) return false;
            loaded = true;
            clearTimeout(timeout);
            inform(version() + (draft ? '・端末から復元しました。保存して新しい版を作成してください。' : '・外部編集中'));
            return true;
          },
          busy(value) {
            // Export loads a snapshot into the frame, so prevent edits until all pages have returned.
            frame.inert = value;
            if (value) frame.blur();
          },
          async prepare(value) {
            inform('XMLを検証中…');
            const imported = await importDiagram(new File([value], 'editor.drawio'), signal);
            await authorized(diagram);
            const update = drawioVersion(diagram, imported, 'manual', signal, previous);
            const pageIds = update.manifest.pages.map((p) => p.sourcePageId);
            let submitted = false;
            return {
              pageIds,
              async preview(index, bytes) {
                inform('プレビューを保存中… ' + (index + 1) + '/' + pageIds.length);
                await update.addPreview(index, await drawioPreview(new Blob([bytes], { type: 'image/png' })));
              },
              async commit(attemptSignal) {
                // A replay can legitimately observe the head advanced by its own earlier POST.
                await authorized(submitted ? undefined : diagram);
                attemptSignal.throwIfAborted();
                submitted = true;
                const rev = await update.commit(attemptSignal);
                attemptSignal.throwIfAborted();
                diagram.head = rev;
                previous = update.manifest;
              },
            };
          },
          backupLocally(value) {
            persist(value);
            inform('未保存の変更があります。draw.ioの「保存」で新しい版を作成します。');
          },
          saved(latest) {
            persist(latest);
            const original = restored;
            restored = undefined;
            if (original)
              store = store
                .then(async () => {
                  await drafts.removeRestored(original);
                })
                .catch(() => inform('復元前の退避データを整理できませんでした。'));
            inform(version() + 'を保存しました。' + (latest ? 'その後の変更は未保存です。' : ''));
          },
          confirmDiscard: () => window.confirm('未保存の変更を破棄して図に戻りますか？'),
          close() {
            persist();
            life.abort();
            void store.then(() => location.replace(back.href));
          },
          failed(error) {
            if (!loaded) resetLaunch();
            failed(error);
          },
        },
        !!draft
      );
      if (!protocol) {
        resetLaunch();
        throw new Error('外部エディターを開けません。');
      }
      download.hidden = false;
      download.onclick = () => downloadXml(protocol.xml());
      back.onclick = (event) => {
        event.preventDefault();
        protocol.exit();
      };
      window.addEventListener(
        'message',
        (event) => {
          void protocol.receive(event).catch(failed);
        },
        { signal: attempt.signal }
      );
      window.addEventListener(
        'offline',
        () => {
          protocol.disconnect();
          inform('接続が切れました。再接続後に保存を押すか、XMLを取得してください。');
        },
        { signal: attempt.signal }
      );
      window.addEventListener(
        'beforeunload',
        (event) => {
          if (!protocol.dirty()) return;
          event.preventDefault();
          event.returnValue = true;
        },
        { signal: attempt.signal }
      );
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timeout);
          protocol.disconnect();
          protocol.dispose();
          attempt.abort();
          frame.remove();
        },
        { once: true, signal: attempt.signal }
      );
    } catch (error) {
      opening = false;
      start.disabled = false;
      consent.hidden = false;
      failed(error);
    }
  }

  window.addEventListener('pagehide', () => life.abort(), { once: true });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });
  start.onclick = () => {
    void launch();
  };
  start.disabled = false;
  try {
    for (const draft of await drafts.list()) {
      const row = document.createElement('div');
      const caption = document.createElement('p');
      caption.textContent = '端末に退避したXML（版' + draft.base + 'から編集、' + new Date(draft.changed).toLocaleString('ja-JP') + '）';
      row.append(caption);
      const button = (text: string, action: () => void) => {
        const control = document.createElement('button');
        control.type = 'button';
        control.textContent = text;
        control.onclick = action;
        row.append(control);
      };
      if (draft.epoch === diagram.epoch && draft.base === diagram.head)
        button('同意してこのXMLを復元', () => {
          void launch(draft);
        });
      else caption.append(' 最新版とは異なるため、XMLを取得し、別の図として保存してください。');
      button('XMLを取得', () => downloadXml(draft.xml));
      button('退避データを削除', () => {
        if (window.confirm('この端末に退避したXMLを削除しますか？'))
          void drafts
            .removeRestored(draft)
            .then((removed) => {
              if (removed) row.remove();
              else inform('退避データが別のタブで変更されました。ページを開き直して確認してください。');
            })
            .catch(failed);
      });
      recovery.append(row);
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    inform('端末の退避データを開けません。編集する場合は閉じる前にXMLを取得してください。');
  }
}

void mount().catch((error: unknown) => {
  document.querySelector<HTMLElement>('#status')!.textContent = error instanceof Error ? error.message : '編集権限を確認できません。';
});
