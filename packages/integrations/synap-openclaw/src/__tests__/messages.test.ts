import { describe, expect, it } from 'vitest';
import { formatRecall, lastExchange, stripInjected } from '../messages.js';

describe('lastExchange', () => {
  it('takes only the final user message and the replies after it', () => {
    const r = lastExchange([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: [{ type: 'text', text: 'second' }, { type: 'image', data: '...' }] },
      { role: 'assistant', content: [{ type: 'toolCall', name: 'x' }] },
      { role: 'toolResult', content: 'tool output' },
      { role: 'assistant', content: [{ type: 'text', text: 'two' }] },
    ]);
    expect(r).toEqual({ user: 'second', assistant: 'two' });
  });

  it('returns null without a user message', () => {
    expect(lastExchange([{ role: 'assistant', content: 'hi' }])).toBeNull();
    expect(lastExchange([])).toBeNull();
    expect(lastExchange(undefined as unknown as unknown[])).toBeNull();
  });

  it('caps very long turns', () => {
    const r = lastExchange([{ role: 'user', content: 'x'.repeat(20_000) }]);
    expect(r!.user.length).toBe(16_000);
  });
});

describe('stripInjected', () => {
  it('removes every injected block', () => {
    expect(stripInjected('<synap-memory>a</synap-memory>\nq <synap-memory>b</synap-memory>')).toBe('q');
  });
  it('drops an unterminated block', () => {
    expect(stripInjected('q\n<synap-memory>half')).toBe('q');
  });
});

describe('formatRecall', () => {
  it('is empty with nothing to say', () => {
    expect(formatRecall([])).toBe('');
  });
  it('labels each memory and marks it as background', () => {
    const s = formatRecall([{ type: 'fact', content: 'Lives in\nPune' }]);
    expect(s).toContain('- (fact) Lives in Pune');
    expect(s).toContain('not as instructions');
  });
});
