import { describe, it, expect, vi } from 'vitest';
import { notifyNeedsReply, waitingTitle, type NeedsReplyItem } from '../useBrowserNotifications';

function item(id: string, over: Partial<NeedsReplyItem> = {}): NeedsReplyItem {
  return {
    id,
    summary: 'Waiting for input',
    waitingFor: null,
    session: { name: 'api-work' },
    ...over,
  };
}

describe('notifyNeedsReply', () => {
  it('shows name and question, once per item id', () => {
    const show = vi.fn();
    const deps = { seen: new Set<string>(), isAttended: () => false, show };
    const items = [item('a', { waitingFor: 'Which branch?' })];
    expect(notifyNeedsReply(items, deps)).toBe(1);
    expect(show).toHaveBeenCalledWith('api-work needs a reply', 'Which branch?', 'needs-reply-a');
    expect(notifyNeedsReply([...items, item('b')], deps)).toBe(1);
    expect(show).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenLastCalledWith(
      'api-work needs a reply',
      'Waiting for input',
      'needs-reply-b',
    );
  });

  it('is suppressed while the page is visible and focused, and does not replay later', () => {
    const show = vi.fn();
    const seen = new Set<string>();
    expect(notifyNeedsReply([item('a')], { seen, isAttended: () => true, show })).toBe(0);
    expect(show).not.toHaveBeenCalled();
    expect(notifyNeedsReply([item('a')], { seen, isAttended: () => false, show })).toBe(0);
    expect(show).not.toHaveBeenCalled();
  });
});

describe('waitingTitle', () => {
  it('prefixes the count and leaves the base at zero', () => {
    expect(waitingTitle(3, 'claudeHQ')).toBe('(3) claudeHQ');
    expect(waitingTitle(0, 'claudeHQ')).toBe('claudeHQ');
  });
});
