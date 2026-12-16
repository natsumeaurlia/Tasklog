/** Minimal keyboard event shape accepted by `isImeComposing` across browser DOM and unit tests. */
export interface ImeKeyboardEventLike {
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly key?: string;
  readonly code?: string;
  readonly target?: EventTarget | null;
  readonly currentTarget?: EventTarget | null;
  preventDefault?: () => void;
}

interface CompositionState {
  composing: boolean;
  endedAt: number;
  sawComposingEnter: boolean;
}

/**
 * Safari dispatches `compositionend` immediately before the confirmation `keydown` (`Enter`),
 * with `isComposing === false`. A tight window after `compositionend` catches that trailing Enter
 * without blocking a real follow-up Enter press.
 */
const POST_COMPOSITION_GUARD_MS = 60;

const states = new WeakMap<EventTarget, CompositionState>();
const matchedPostCompositionEvents = new WeakSet<object>();

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function getOrCreateState(target: EventTarget): CompositionState {
  let st = states.get(target);
  if (!st) {
    st = { composing: false, endedAt: 0, sawComposingEnter: false };
    states.set(target, st);
  }
  return st;
}

function resolveTrackedState(event: ImeKeyboardEventLike): CompositionState | undefined {
  if (event.target) {
    const targetState = states.get(event.target);
    if (targetState) return targetState;
  }
  if (event.currentTarget) {
    return states.get(event.currentTarget);
  }
  return undefined;
}

function isFormInputTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object' || !('tagName' in target)) return false;
  return String((target as { tagName: unknown }).tagName).toLowerCase() === 'input';
}

function checkPostCompositionEnter(event: ImeKeyboardEventLike): boolean {
  if (event.key !== 'Enter') return false;
  if (matchedPostCompositionEvents.has(event)) return true;

  const st = resolveTrackedState(event);
  if (!st || st.endedAt === 0 || st.sawComposingEnter) return false;
  if (nowMs() - st.endedAt <= POST_COMPOSITION_GUARD_MS) {
    st.endedAt = 0;
    matchedPostCompositionEvents.add(event);
    return true;
  }
  st.endedAt = 0;
  return false;
}

/**
 * Returns true when `event` belongs to an active or just-confirmed IME composition:
 * - Standard `event.isComposing`
 * - IME virtual keyCode `229` (`VK_PROCESSKEY`)
 * - W3C `'Process'` key
 * - Safari's post-`compositionend` Enter `keydown` (tracked via `attachImeGuard`)
 */
export function isImeComposing(event: ImeKeyboardEventLike): boolean {
  if (event.isComposing === true) return true;
  if (event.keyCode === 229) return true;
  if (event.key === 'Process') return true;

  const st = resolveTrackedState(event);
  if (st?.composing) return true;

  return checkPostCompositionEnter(event);
}

/**
 * Attaches composition lifecycle listeners to `el` (for example `document`, a `<dialog>`,
 * a `<form>`, or an `<input>`) so `isImeComposing` catches Safari's post-`compositionend`
 * Enter quirk and native form submission on `<input>` does not misfire on IME confirmation.
 * Returns a cleanup function that removes the listeners.
 */
export function attachImeGuard(el: EventTarget): () => void {
  const onCompositionStart = (ev: Event) => {
    const target = ev.target ?? el;
    const st = getOrCreateState(target);
    st.composing = true;
    st.endedAt = 0;
    st.sawComposingEnter = false;
  };

  const onCompositionEnd = (ev: Event) => {
    const target = ev.target ?? el;
    const st = getOrCreateState(target);
    st.composing = false;
    st.endedAt = nowMs();
  };

  const onKeyDown = (ev: Event) => {
    const ke = ev as ImeKeyboardEventLike;
    const target = ke.target ?? el;
    const st = states.get(target);

    if (ke.isComposing || ke.keyCode === 229 || st?.composing) {
      // Android soft keyboards can hide both identifiers on confirmation. Preserve the
      // immediate next Enter there while still guarding ordinary IME keys such as KeyN.
      const unidentified = ke.keyCode === 229 && ke.key === 'Unidentified' && !ke.code;
      if (st && (unidentified || ke.key === 'Enter' || ke.code === 'Enter' || ke.code === 'NumpadEnter')) {
        st.sawComposingEnter = true;
      }
      if (!ke.isComposing && ke.keyCode === 229 && ke.key === 'Enter' && isFormInputTarget(ke.target)) {
        ev.preventDefault();
      }
      return;
    }

    if (checkPostCompositionEnter(ke) && isFormInputTarget(ke.target)) {
      ev.preventDefault();
    }
  };

  const onKeyUp = (ev: Event) => {
    const ke = ev as ImeKeyboardEventLike;
    if (ke.key !== 'Enter') return;
    const target = ke.target ?? el;
    const st = states.get(target);
    if (st) {
      st.endedAt = 0;
      st.sawComposingEnter = false;
    }
  };

  el.addEventListener('compositionstart', onCompositionStart, true);
  el.addEventListener('compositionend', onCompositionEnd, true);
  el.addEventListener('keydown', onKeyDown, true);
  el.addEventListener('keyup', onKeyUp, true);

  return () => {
    el.removeEventListener('compositionstart', onCompositionStart, true);
    el.removeEventListener('compositionend', onCompositionEnd, true);
    el.removeEventListener('keydown', onKeyDown, true);
    el.removeEventListener('keyup', onKeyUp, true);
  };
}
