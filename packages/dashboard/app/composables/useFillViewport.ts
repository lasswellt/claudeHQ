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
 *
 * Compact levels (optional): given `compactClasses`, the composable also owns those classes on the
 * root. It measures the root's minimum content height with none, one, two... of them applied and
 * keeps the first level that leaves `comfort` px to spare, or all of them when none does. The
 * level therefore follows what the content needs at the current width, not a fixed window height.
 * While it measures, the root carries `data-fill-measure` (and min-height 0) so the page's CSS can
 * keep the measurement independent of transient state such as the tab that is open.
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
  /** How many of `compactClasses` are applied to the root (0 when none are given). */
  level: Ref<number>;
  /** Re-measure now (also re-reads which elements sit above the root). */
  refresh: () => void;
}

export interface FillViewportOptions {
  /** Fixed bar at the bottom of the window that the page must stay clear of. */
  navSelector?: string;
  /** Classes that make the root's fixed rows smaller, mildest first. Level n applies the first n. */
  compactClasses?: readonly string[];
  /** Height in px a level must leave free beyond the root's minimum content height. */
  comfort?: number;
}

/** A visual viewport this much shorter than the layout viewport means a keyboard is up. */
const KEYBOARD_MIN_PX = 120;
const HEIGHT_VAR = '--fill-height';
const INSET_VAR = '--fill-inset';
const MEASURE_ATTR = 'data-fill-measure';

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

/**
 * The lowest level whose minimum content height leaves `comfort` px free in `available`; the last
 * level when none does (it is not measured: there is nothing more compact to fall back to).
 */
export function pickLevel(
  available: number,
  comfort: number,
  levels: number,
  minHeightAt: (level: number) => number,
): number {
  const last = Math.max(0, levels - 1);
  for (let level = 0; level < last; level++) {
    if (minHeightAt(level) + comfort <= available) return level;
  }
  return last;
}

export function useFillViewport(
  rootRef: Ref<HTMLElement | null>,
  options: FillViewportOptions = {},
): FillViewport {
  const navSelector = options.navSelector ?? '.bottom-nav';
  const compactClasses = options.compactClasses ?? [];
  const comfort = options.comfort ?? 0;
  const height = ref<number | null>(null);
  const keyboardOpen = ref(false);
  const level = ref(0);
  let observer: ResizeObserver | null = null;
  let contentObserver: ResizeObserver | null = null;
  let childObserver: MutationObserver | null = null;
  const observedContent = new Set<Element>();
  let frame: number | null = null;
  let observePending = false;
  let revealPending = false;
  let fitPending = false;
  let fittedWidth = -1;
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
      fitPending = true;
    }
    // Rows wrap differently at another width, so the content needs a different height.
    if (el.clientWidth !== fittedWidth) fitPending = true;
    el.style.setProperty(INSET_VAR, `${result.inset}px`);
    keyboardOpen.value = result.keyboardOpen;
  }

  function applyLevel(el: HTMLElement, count: number): void {
    compactClasses.forEach((name, index) => el.classList.toggle(name, index < count));
  }

  /**
   * Picks the compact level for the current height, width and content. Synchronous: the classes are
   * tried and measured in one go, so nothing in between is painted and no observer sees it.
   */
  function fitLevel(): void {
    fitPending = false;
    const el = rootRef.value;
    const available = height.value;
    if (!el || available === null || compactClasses.length === 0) return;
    fittedWidth = el.clientWidth;
    const left = window.scrollX;
    const top = window.scrollY;
    const minHeight = el.style.getPropertyValue('min-height');
    const priority = el.style.getPropertyPriority('min-height');
    el.setAttribute(MEASURE_ATTR, '');
    el.style.setProperty('min-height', '0px', 'important');
    const chosen = pickLevel(available, comfort, compactClasses.length + 1, (candidate) => {
      applyLevel(el, candidate);
      return el.getBoundingClientRect().height;
    });
    applyLevel(el, chosen);
    if (minHeight) el.style.setProperty('min-height', minHeight, priority);
    else el.style.removeProperty('min-height');
    el.removeAttribute(MEASURE_ATTR);
    // Rows that changed height while a scrolled page was measured make the browser adjust the
    // scroll position to keep its place; put it back where the reader had it.
    if (window.scrollX !== left || window.scrollY !== top) {
      window.scrollTo({ left, top, behavior: 'instant' });
    }
    level.value = chosen;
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

  /** The root and its rows: a row that changes size can change which level fits. */
  function observeContent(): void {
    const el = rootRef.value;
    if (!contentObserver || !el) return;
    const current = new Set<Element>([el, ...Array.from(el.children)]);
    for (const node of observedContent) {
      if (current.has(node)) continue;
      contentObserver.unobserve(node);
      observedContent.delete(node);
    }
    for (const node of current) {
      if (observedContent.has(node)) continue;
      contentObserver.observe(node);
      observedContent.add(node);
    }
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
    observeContent();
    measure();
    fitLevel();
  }

  function run(): void {
    frame = null;
    if (observePending) observeAbove();
    measure();
    if (fitPending) fitLevel();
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

  // Something above the root changed size: the height is written now, the level on the next frame
  // (changing the rows from inside a resize observer callback would make the observer loop).
  function onAboveResize(): void {
    measure();
    if (fitPending) schedule();
  }

  function onContentResize(): void {
    fitPending = true;
    schedule();
  }

  // Rows were added or removed (data arrived, a panel opened). Runs before the next paint.
  function onRowsChanged(): void {
    observeContent();
    fitLevel();
  }

  onMounted(() => {
    mountedRoot = rootRef.value;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(onAboveResize);
      if (compactClasses.length > 0) contentObserver = new ResizeObserver(onContentResize);
    }
    if (compactClasses.length > 0 && mountedRoot && typeof MutationObserver !== 'undefined') {
      childObserver = new MutationObserver(onRowsChanged);
      childObserver.observe(mountedRoot, { childList: true });
    }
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
    contentObserver?.disconnect();
    contentObserver = null;
    observedContent.clear();
    childObserver?.disconnect();
    childObserver = null;
    mountedRoot?.style.removeProperty(HEIGHT_VAR);
    mountedRoot?.style.removeProperty(INSET_VAR);
    if (mountedRoot) applyLevel(mountedRoot, 0);
    mountedRoot = null;
  });

  return { height, keyboardOpen, level, refresh };
}
