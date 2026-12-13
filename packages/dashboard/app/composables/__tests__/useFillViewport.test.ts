import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { mount } from '@vue/test-utils';
import {
  computeFill,
  pickLevel,
  useFillViewport,
  type FillMetrics,
  type FillViewport,
  type FillViewportOptions,
} from '../useFillViewport';

function metrics(over: Partial<FillMetrics> = {}): FillMetrics {
  return {
    layoutHeight: 900,
    visualHeight: 900,
    scale: 1,
    rootTop: 69,
    bottomGap: 24,
    navHeight: 0,
    ...over,
  };
}

describe('computeFill', () => {
  it('gives the height between the root top and the layout bottom padding', () => {
    expect(computeFill(metrics())).toEqual({ height: 807, inset: 0, keyboardOpen: false });
  });

  it('follows the root top when the strip above wraps to two rows', () => {
    const oneRow = computeFill(
      metrics({ layoutHeight: 844, visualHeight: 844, rootTop: 101, bottomGap: 72, navHeight: 57 }),
    );
    const twoRows = computeFill(
      metrics({ layoutHeight: 844, visualHeight: 844, rootTop: 146, bottomGap: 72, navHeight: 57 }),
    );

    expect(oneRow.height - twoRows.height).toBe(45);
    expect(twoRows.height).toBe(626);
  });

  it('reserves the fixed nav when it is taller than the layout padding', () => {
    expect(computeFill(metrics({ bottomGap: 12, navHeight: 57 })).height).toBe(900 - 69 - 57);
  });

  it('rounds down so the page never overflows by a fraction of a pixel', () => {
    expect(computeFill(metrics({ rootTop: 68.5 })).height).toBe(807);
  });

  it('uses the layout height when the visual viewport API is missing', () => {
    expect(computeFill(metrics({ visualHeight: null })).height).toBe(807);
  });

  it('treats a much shorter visual viewport as an on-screen keyboard', () => {
    const r = computeFill(
      metrics({ layoutHeight: 844, visualHeight: 450, rootTop: 146, bottomGap: 72, navHeight: 57 }),
    );

    // The nav is behind the keyboard, so nothing is reserved for it.
    expect(r).toEqual({ height: 304, inset: 394 - 72, keyboardOpen: true });
  });

  it('ignores a pinch zoom, which also shrinks the visual viewport', () => {
    const r = computeFill(metrics({ visualHeight: 450, scale: 2 }));

    expect(r).toEqual({ height: 807, inset: 0, keyboardOpen: false });
  });

  it('does not call a small difference (a horizontal scrollbar) a keyboard', () => {
    const r = computeFill(metrics({ visualHeight: 885 }));

    expect(r).toEqual({ height: 792, inset: 0, keyboardOpen: false });
  });

  it('never returns a negative height', () => {
    expect(
      computeFill(metrics({ layoutHeight: 100, visualHeight: 100, rootTop: 400 })).height,
    ).toBe(0);
  });
});

describe('pickLevel', () => {
  // Minimum content height of a page at each level: full, compact, tight.
  const need = [700, 580, 500];
  const at = (level: number): number => need[level]!;

  it('keeps the full layout while it leaves the comfort margin', () => {
    expect(pickLevel(780, 80, 3, at)).toBe(0);
  });

  it('goes one level down as soon as the margin is gone', () => {
    expect(pickLevel(779, 80, 3, at)).toBe(1);
    expect(pickLevel(660, 80, 3, at)).toBe(1);
  });

  it('uses the last level when no level leaves the margin, without measuring it', () => {
    const measured: number[] = [];
    const level = pickLevel(300, 80, 3, (l) => {
      measured.push(l);
      return at(l);
    });

    expect(level).toBe(2);
    expect(measured).toEqual([0, 1]);
  });

  it('never picks a more compact level for a taller window', () => {
    let previous = 2;
    for (let available = 300; available <= 900; available += 7) {
      const level = pickLevel(available, 80, 3, at);
      expect(level).toBeLessThanOrEqual(previous);
      previous = level;
    }
    expect(previous).toBe(0);
  });

  it('is level 0 when there is only one level', () => {
    expect(pickLevel(10, 80, 1, () => 500)).toBe(0);
  });
});

describe('useFillViewport', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mountRoot(options?: FillViewportOptions): {
    fill: FillViewport;
    el: HTMLElement;
    unmount: () => void;
  } {
    let fill!: FillViewport;
    const Comp = defineComponent({
      setup() {
        const root = ref<HTMLElement | null>(null);
        fill = useFillViewport(root, options);
        return () =>
          h('div', { class: 'content', style: 'padding-bottom: 24px' }, [
            h('div', { ref: root, class: 'root' }),
          ]);
      },
    });
    const wrapper = mount(Comp, { attachTo: document.body });
    const el = (wrapper.element as HTMLElement).querySelector<HTMLElement>('.root')!;
    return { fill, el, unmount: () => wrapper.unmount() };
  }

  it('writes the measured height to --fill-height on the root', () => {
    vi.stubGlobal('innerHeight', 900);
    const { fill, el, unmount } = mountRoot();
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ top: 69 } as DOMRect);

    fill.refresh();

    expect(fill.height.value).toBe(807);
    expect(el.style.getPropertyValue('--fill-height')).toBe('807px');
    expect(el.style.getPropertyValue('--fill-inset')).toBe('0px');
    expect(fill.keyboardOpen.value).toBe(false);
    unmount();
  });

  it('re-measures after a window resize', async () => {
    vi.stubGlobal('innerHeight', 900);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0),
    );
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    const { fill, el, unmount } = mountRoot();
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ top: 69 } as DOMRect);
    fill.refresh();

    vi.stubGlobal('innerHeight', 600);
    window.dispatchEvent(new Event('resize'));
    await new Promise((r) => setTimeout(r, 5));

    expect(fill.height.value).toBe(507);
    expect(el.style.getPropertyValue('--fill-height')).toBe('507px');
    unmount();
  });

  describe('compact levels', () => {
    const options: FillViewportOptions = {
      compactClasses: ['is-compact', 'is-tight'],
      comfort: 80,
    };

    // The root is 700px tall in full, 580 compact; while measured it must not be stretched.
    function fakeLayout(el: HTMLElement): { stretched: () => boolean } {
      let stretched = false;
      vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => {
        if (el.hasAttribute('data-fill-measure')) {
          if (el.style.getPropertyValue('min-height') !== '0px') stretched = true;
        }
        const height = el.classList.contains('is-tight')
          ? 500
          : el.classList.contains('is-compact')
            ? 580
            : 700;
        return { top: 69, height } as DOMRect;
      });
      return { stretched: () => stretched };
    }

    it('applies no class while the content fits with room to spare', () => {
      vi.stubGlobal('innerHeight', 900);
      const { fill, el, unmount } = mountRoot(options);
      const layout = fakeLayout(el);

      fill.refresh();

      expect(fill.height.value).toBe(807);
      expect(fill.level.value).toBe(0);
      expect(el.className).toBe('root');
      expect(layout.stretched()).toBe(false);
      unmount();
    });

    it('applies the first class when the full layout leaves too little room', () => {
      vi.stubGlobal('innerHeight', 780);
      const { fill, el, unmount } = mountRoot(options);
      fakeLayout(el);

      fill.refresh();

      expect(fill.height.value).toBe(687);
      expect(fill.level.value).toBe(1);
      expect(el.classList.contains('is-compact')).toBe(true);
      expect(el.classList.contains('is-tight')).toBe(false);
      unmount();
    });

    it('applies every class when no level leaves room, and cleans up after measuring', () => {
      vi.stubGlobal('innerHeight', 600);
      const { fill, el, unmount } = mountRoot(options);
      fakeLayout(el);

      fill.refresh();

      expect(fill.level.value).toBe(2);
      expect(el.classList.contains('is-compact')).toBe(true);
      expect(el.classList.contains('is-tight')).toBe(true);
      expect(el.hasAttribute('data-fill-measure')).toBe(false);
      expect(el.style.getPropertyValue('min-height')).toBe('');
      unmount();
    });

    it('relaxes again when the window grows', async () => {
      vi.stubGlobal('innerHeight', 600);
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
        setTimeout(() => cb(0), 0),
      );
      vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
      const { fill, el, unmount } = mountRoot(options);
      fakeLayout(el);
      fill.refresh();
      expect(fill.level.value).toBe(2);

      vi.stubGlobal('innerHeight', 900);
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 5));

      expect(fill.level.value).toBe(0);
      expect(el.className).toBe('root');
      unmount();
    });

    it('removes its classes on unmount', () => {
      vi.stubGlobal('innerHeight', 600);
      const { fill, el, unmount } = mountRoot(options);
      fakeLayout(el);
      fill.refresh();

      unmount();

      expect(el.className).toBe('root');
    });

    it('reports level 0 and touches no class without compactClasses', () => {
      vi.stubGlobal('innerHeight', 600);
      const { fill, el, unmount } = mountRoot();
      fakeLayout(el);

      fill.refresh();

      expect(fill.level.value).toBe(0);
      expect(el.className).toBe('root');
      unmount();
    });
  });

  it('removes its listeners and variables on unmount', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const { el, unmount } = mountRoot();
    const added = add.mock.calls.filter((call) => String(call[0]) === 'resize');
    expect(added).toHaveLength(1);

    unmount();

    const removed = remove.mock.calls.filter((call) => String(call[0]) === 'resize');
    expect(removed).toHaveLength(1);
    expect(removed[0]![1]).toBe(added[0]![1]);
    expect(el.style.getPropertyValue('--fill-height')).toBe('');
    expect(el.style.getPropertyValue('--fill-inset')).toBe('');
  });
});
