import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { attachImeGuard, isImeComposing } from '../../src/ime.ts';

function makeKeyEvent(
  type: 'keydown' | 'keyup',
  props: { key: string; isComposing?: boolean; keyCode?: number }
): Event & { key: string; isComposing: boolean; keyCode: number } {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
    key: string;
    isComposing: boolean;
    keyCode: number;
  };
  Object.defineProperty(ev, 'key', { value: props.key, configurable: true });
  Object.defineProperty(ev, 'isComposing', { value: props.isComposing ?? false, configurable: true });
  Object.defineProperty(ev, 'keyCode', { value: props.keyCode ?? (props.key === 'Enter' ? 13 : 0), configurable: true });
  return ev;
}

describe('IME composition guard (src/ime.ts)', () => {
  it('detects active IME composition via isComposing, keyCode 229, and Process key', () => {
    assert.equal(isImeComposing({ isComposing: true, key: 'Enter', keyCode: 13 }), true);
    assert.equal(isImeComposing({ isComposing: false, key: 'Enter', keyCode: 229 }), true);
    assert.equal(isImeComposing({ isComposing: false, key: 'Process', keyCode: 229 }), true);
    assert.equal(isImeComposing({ isComposing: false, key: 'Process', keyCode: 0 }), true);
  });

  it('allows normal Enter and shortcut keys when not composing', () => {
    assert.equal(isImeComposing({ isComposing: false, key: 'Enter', keyCode: 13 }), false);
    assert.equal(isImeComposing({ isComposing: false, key: '/', keyCode: 191 }), false);
    assert.equal(isImeComposing({ isComposing: false, key: 'p', keyCode: 80 }), false);
    assert.equal(isImeComposing({ isComposing: false, key: 'k', keyCode: 75 }), false);
  });

  it('catches Safari post-compositionend Enter without blocking the intentional follow-up Enter', () => {
    const input = new EventTarget() as EventTarget & { tagName: string };
    input.tagName = 'INPUT';
    const detach = attachImeGuard(input);

    try {
      // Safari sequence: compositionstart -> compositionend -> keydown(Enter, isComposing=false, keyCode=13)
      input.dispatchEvent(new Event('compositionstart', { bubbles: true }));

      const midCheck = makeKeyEvent('keydown', { key: 'a', isComposing: false, keyCode: 65 });
      let midResult = false;
      const checkMid = (e: Event) => {
        midResult = isImeComposing(e);
      };
      input.addEventListener('keydown', checkMid, { once: true });
      input.dispatchEvent(midCheck);
      assert.equal(midResult, true);

      input.dispatchEvent(new Event('compositionend', { bubbles: true }));

      // First Enter immediately after compositionend is Safari's confirmation Enter: must be guarded and prevented on <input>.
      const safariConfirmEnter = makeKeyEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
      let firstCheck = false;
      let repeatCheck = false;
      input.addEventListener(
        'keydown',
        (e: Event) => {
          firstCheck = isImeComposing(e);
          // Idempotent on the same KeyboardEvent instance across multiple listeners.
          repeatCheck = isImeComposing(e);
        },
        { once: true }
      );
      input.dispatchEvent(safariConfirmEnter);
      assert.equal(firstCheck, true);
      assert.equal(repeatCheck, true);
      assert.equal(safariConfirmEnter.defaultPrevented, true);

      // Second Enter is the user's real submit intent: must NOT be blocked.
      const realSubmitEnter = makeKeyEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
      let secondCheck = true;
      input.addEventListener(
        'keydown',
        (e: Event) => {
          secondCheck = isImeComposing(e);
        },
        { once: true }
      );
      input.dispatchEvent(realSubmitEnter);
      assert.equal(secondCheck, false);
      assert.equal(realSubmitEnter.defaultPrevented, false);
    } finally {
      detach();
    }
  });

  it('keeps a follow-up Enter after an unidentified soft-keyboard confirmation', () => {
    const input = Object.assign(new EventTarget(), { tagName: 'INPUT' });
    const detach = attachImeGuard(input);
    try {
      input.dispatchEvent(new Event('compositionstart'));
      input.dispatchEvent(Object.assign(makeKeyEvent('keydown', { key: 'Unidentified', keyCode: 229, isComposing: true }), { code: '' }));
      input.dispatchEvent(new Event('compositionend'));
      const submit = makeKeyEvent('keydown', { key: 'Enter' });
      input.dispatchEvent(submit);
      assert.equal(submit.defaultPrevented, false);
      assert.equal(isImeComposing(submit), false);
    } finally {
      detach();
    }
  });

  it('does not block a quick follow-up Enter in Chrome/Firefox where composing Enter fired before compositionend', () => {
    const input = new EventTarget() as EventTarget & { tagName: string };
    input.tagName = 'INPUT';
    const detach = attachImeGuard(input);

    try {
      input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      const chromeConfirm = makeKeyEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
      let duringCompose = false;
      input.addEventListener(
        'keydown',
        (e: Event) => {
          duringCompose = isImeComposing(e);
        },
        { once: true }
      );
      input.dispatchEvent(chromeConfirm);
      assert.equal(duringCompose, true);
      // Never call preventDefault() during active isComposing === true so browser IME finishes committing.
      assert.equal(chromeConfirm.defaultPrevented, false);

      input.dispatchEvent(new Event('compositionend', { bubbles: true }));
      input.dispatchEvent(makeKeyEvent('keyup', { key: 'Enter', isComposing: false, keyCode: 13 }));

      const submitEnter = makeKeyEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
      let afterCompose = true;
      input.addEventListener(
        'keydown',
        (e: Event) => {
          afterCompose = isImeComposing(e);
        },
        { once: true }
      );
      input.dispatchEvent(submitEnter);
      assert.equal(afterCompose, false);
      assert.equal(submitEnter.defaultPrevented, false);
    } finally {
      detach();
    }
  });
});
