import { expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PaneHeader } from './PaneHeader';

// Invariant: without observers the header holds no observer control; with them it sits before the access switch.
test('the observers\' button is placed before the access switch, and only when there is one', () => {
  const props = { agentName: null, title: 't', held: false, onSplit() {}, onClose() {}, access: <button type="button">access</button> };
  const names = () => screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);
  const { rerender } = render(<PaneHeader {...props} observers={false} />);
  expect(names()).toEqual(['access', 'Split side by side', 'Split stacked', 'Close shell']);
  rerender(<PaneHeader {...props} observers={<button type="button">bell</button>} />);
  expect(names()).toEqual(['bell', 'access', 'Split side by side', 'Split stacked', 'Close shell']);
});
