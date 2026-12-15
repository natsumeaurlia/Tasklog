import { openModal } from '../api.ts';

export function openDiagramPanel(
  title: string,
  signal: AbortSignal,
  mount: (panel: HTMLElement, close: () => void, dialog: HTMLDialogElement) => void | Promise<void>
) {
  if (signal.aborted) return;
  openModal(title, '<p role="status">読み込み中…</p>', async (dialog, close) => {
    const panel = dialog.querySelector<HTMLElement>('.modal-body')!;
    dialog.classList.add('diagram-dialog');
    const leave = () => {
      if (dialog.isConnected) close();
    };
    signal.addEventListener('abort', leave, { once: true });
    dialog.addEventListener('close', () => signal.removeEventListener('abort', leave), { once: true });
    try {
      await mount(panel, close, dialog);
    } catch (err) {
      if (!signal.aborted && dialog.open && dialog.isConnected) {
        panel.setAttribute('role', 'alert');
        panel.textContent = err instanceof Error ? err.message : '読み込みに失敗しました。';
      }
    }
  });
}
