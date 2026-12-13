import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue';

/**
 * Sizes a page root to the part of the window that is actually visible, so a flex column inside it
 * can give its spare height to one pane and keep its last row on screen.
 *
 * Nothing is assumed about the chrome: the root's own document top is measured (the status strip
 * above it can wrap), the bottom reserve is read from the layout (content padding, fixed bottom
 * nav), and the visual viewport is used so the on-screen keyboard counts.
 *
 * Writes on the root:
 *   --fill-height  px available between the root's top and the bottom reserve (use as min-height)
 *   --fill-inset   px of extra bottom margin while a keyboard covers the page, so the page can be
 *                  scrolled until its last row sits on top of the keyboard
 *
 * The root must carry `data-fill-viewport`; useTerminal then leaves the keyboard to the page.
 */

export interface FillMetrics {
  /** Layout viewport height (window.innerHeight). */
  layoutHeight: number;
  /** visualViewport.height, or null when the API is missing. */
  visualHeight: number | null;
  /** visualViewport.scale. A pinch zoom shrinks the visual viewport too and is not a keyboard. */
  scale: number;
  /** Document Y of the root's top edge. */
  rootTop: number;
  /** Space the layout keeps under the page: bottom padding of the content wrapper. */
  bottomGap: number;
  /** Height of the fixed bottom nav when it is displayed, else 0. */
  navHeight: number;
}

export interface FillResult {
  height: number;
  inset: number;
  keyboardOpen: boolean;
}

export interface FillViewport {
  /** Available height in px; null until the first measurement. */
  height: Ref<number | null>;
  keyboardOpen: Ref<boolean>;
  /** Re-measure now (also re-reads which elements sit above the root). */
  refresh: () => void;
}

export interface FillViewportOptions {
  /** Fixed bar at the bottom of the window that the page must stay clear of. */
  navSelector?: string;
}

/** A visual viewport this much shorter than the layout viewport means a keyboard is up. */
const KEYBOARD_MIN_PX = 120;
const HEIGHT_VAR = '--fill-height';
const INSET_VAR = '--fill-inset';

export function computeFill(m: FillMetrics): FillResult {
  const zoomed = Math.abs(m.scale - 1) > 0.01;
  const visible =
    m.visualHeight !== null && !zoomed ? Math.min(m.visualHeight, m.layoutHeight) : m.layoutHeight;
  const covered = m.layoutHeight - visible;
  const keyboardOpen = covered >= KEYBOARD_MIN_PX;
  // The fixed nav and the padding that clears it are behind the keyboard while it is open.
  const reserve = keyboardOpen ? 0 : Math.max(m.bottomGap, m.navHeight);
  return {
    height: Math.max(0, Math.floor(visible - m.rootTop - reserve)),
    inset: keyboardOpen ? Math.max(0, Math.ceil(covered - m.bottomGap)) : 0,
    keyboardOpen,
  };
}

export function useFillViewport(
  rootRef: Ref<HTMLElement | null>,
  options: FillViewportOptions = {},
): FillViewport {
  const navSelector = options.navSelector ?? '.bottom-nav';
  const height = ref<number | null>(null);
  const keyboardOpen = ref(false);
  let observer: ResizeObserver | null = null;
  let frame: number | null = null;
  let observePending = false;
  let revealPending = false;
  let mountedRoot: HTMLElement | null = null;

  function displayedNav(): HTMLElement | null {
    const nav = document.querySelector<HTMLElement>(navSelector);
    return nav && nav.getClientRects().length > 0 ? nav : null;
  }

  function measure(): void {
    const el = rootRef.value;
    if (!el) return;
    const vv = window.visualViewport ?? null;
    const parent = el.parentElement;
    const result = computeFill({
      layoutHeight: window.innerHeight,
      visualHeight: vv ? vv.height : null,
      scale: vv ? vv.scale : 1,
      rootTop: el.getBoundingClientRect().top + window.scrollY,
      bottomGap: parent ? Number.parseFloat(getComputedStyle(parent).paddingBottom) || 0 : 0,
      navHeight: displayedNav()?.getBoundingClientRect().height ?? 0,
    });
    if (height.value !== result.height) {
      el.style.setProperty(HEIGHT_VAR, `${result.height}px`);
      height.value = result.height;
    }
    el.style.setProperty(INSET_VAR, `${result.inset}px`);
    keyboardOpen.value = result.keyboardOpen;
  }

  /** Everything laid out before the root: previous siblings of the root and of each ancestor. */
  function observeAbove(): void {
    const el = rootRef.value;
    if (!observer || !el) return;
    observer.disconnect();
    for (
      let node: HTMLElement | null = el;
      node && node !== document.body;
      node = node.parentElement
    ) {
      for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
        observer.observe(sib);
      }
    }
    const nav = displayedNav();
    if (nav) observer.observe(nav);
  }

  /**
   * The keyboard just opened or changed size and the page reflowed under it. Scroll so the page's
   * last row sits on top of the keyboard, unless that would push the focused field off the top.
   */
  function revealAboveKeyboard(): void {
    const el = rootRef.value;
    const vv = window.visualViewport;
    if (!el || !vv) return;
    const active = document.activeElement;
    const inside = active instanceof HTMLElement && el.contains(active);
    // Typing somewhere else (command bar, a dialog): leave the scroll position alone.
    if (active && active !== document.body && !inside) return;
    const visibleTop = vv.offsetTop;
    const visibleBottom = vv.offsetTop + vv.height;
    let delta = el.getBoundingClientRect().bottom - visibleBottom;
    if (inside) {
      const box = active.getBoundingClientRect();
      if (box.top - delta < visibleTop) delta = box.bottom - visibleBottom;
    }
    if (Math.abs(delta) >= 1) window.scrollBy(0, delta);
  }

  function refresh(): void {
    observeAbove();
    measure();
  }

  function run(): void {
    frame = null;
    if (observePending) refresh();
    else measure();
    if (revealPending && keyboardOpen.value) revealAboveKeyboard();
    observePending = false;
    revealPending = false;
  }

  // One pass per frame, after Vue has patched the DOM for the same event (breakpoint changes).
  function schedule(): void {
    if (frame === null) frame = requestAnimationFrame(run);
  }

  // A window resize can cross a breakpoint and swap the elements above the root.
  function onWindowResize(): void {
    observePending = true;
    schedule();
  }

  function onVisualResize(): void {
    revealPending = true;
    schedule();
  }

  onMounted(() => {
    mountedRoot = rootRef.value;
    if (typeof ResizeObserver !== 'undefined') observer = new ResizeObserver(measure);
    window.addEventListener('resize', onWindowResize);
    window.visualViewport?.addEventListener('resize', onVisualResize);
    window.visualViewport?.addEventListener('scroll', schedule);
    refresh();
  });

  onBeforeUnmount(() => {
    window.removeEventListener('resize', onWindowResize);
    window.visualViewport?.removeEventListener('resize', onVisualResize);
    window.visualViewport?.removeEventListener('scroll', schedule);
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    observer?.disconnect();
    observer = null;
    mountedRoot?.style.removeProperty(HEIGHT_VAR);
    mountedRoot?.style.removeProperty(INSET_VAR);
    mountedRoot = null;
  });

  return { height, keyboardOpen, refresh };
}
