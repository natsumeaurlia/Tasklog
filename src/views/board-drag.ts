/** Delegated handlers keep the drop targets live when filtering, including empty lanes. */
export function bindBoardDrag(
  lanes: HTMLElement,
  manual: () => boolean,
  move: (key: string, status: number, before: string | null) => void
) {
  let source: HTMLElement | null = null;
  let target: HTMLElement | null = null;
  let marker: HTMLElement | null = null;

  function clearTarget() {
    target?.classList.remove('drag-over');
    marker?.classList.remove('drop-before', 'drop-after');
    marker = target = null;
  }

  function finish() {
    source?.classList.remove('dragging');
    source = null;
    clearTarget();
  }

  lanes.ondragstart = (e) => {
    const card = (e.target as Element).closest<HTMLElement>('.board-card[draggable=true]');
    if (!card || !e.dataTransfer || card.hasAttribute('aria-busy')) {
      e.preventDefault();
      return;
    }
    source = card;
    card.classList.add('dragging');
    e.dataTransfer.setData('text/plain', card.dataset.issueKey!);
    e.dataTransfer.effectAllowed = 'move';
  };
  lanes.ondragend = finish;
  lanes.ondragleave = (e) => {
    if (!lanes.contains(e.relatedTarget as Node | null)) clearTarget();
  };

  function destination(e: DragEvent) {
    const zone = (e.target as Element).closest<HTMLElement>('[data-drop-status]');
    if (!zone || !source || (!manual() && zone.contains(source))) return null;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    target = zone;
    zone.classList.add('drag-over');
    if (!manual()) return zone;
    const card = (e.target as Element).closest<HTMLElement>('.board-card');
    if (card) {
      const bounds = card.getBoundingClientRect();
      marker = card;
      card.classList.add(e.clientY < bounds.top + bounds.height / 2 ? 'drop-before' : 'drop-after');
    } else {
      // A gap between two cards belongs to the card just below it.
      const list = zone.querySelectorAll<HTMLElement>('.board-card');
      marker = Array.from(list).find((node) => node.getBoundingClientRect().top > e.clientY) ?? null;
      if (marker) marker.classList.add('drop-before');
      else if (list.length) {
        marker = list[list.length - 1];
        marker.classList.add('drop-after');
      }
    }
    return zone;
  }

  lanes.ondragover = (e) => {
    if (!source) return;
    clearTarget();
    const zone = destination(e);
    const bounds = lanes.getBoundingClientRect();
    if (e.clientX < bounds.left + 36) lanes.scrollLeft -= 32;
    else if (e.clientX > bounds.right - 36) lanes.scrollLeft += 32;
    if (zone) {
      const rect = zone.getBoundingClientRect();
      if (e.clientY < rect.top + 30) zone.scrollTop -= 24;
      else if (e.clientY > rect.bottom - 30) zone.scrollTop += 24;
    }
  };

  lanes.ondrop = (e) => {
    if (!source) return;
    clearTarget();
    const zone = destination(e);
    const key = source.dataset.issueKey!;
    const next = marker?.classList.contains('drop-after') ? marker.nextElementSibling : marker;
    const before = next?.getAttribute('data-issue-key') ?? null;
    const skip = marker === source || before === key;
    finish();
    if (zone && !skip) move(key, Number(zone.dataset.dropStatus), before);
  };
}
