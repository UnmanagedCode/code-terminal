import { useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Popup } from './Popup';

const VIEW = { width: 400, height: 600 };
const MENU = { width: 150, height: 120 };
// Where each opener is now, by its accessible name.
let at: Record<string, { left: number; top: number }>;

beforeEach(() => {
  at = { one: { left: 200, top: 50 }, two: { left: 200, top: 300 } };
  vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(VIEW.width);
  vi.spyOn(document.documentElement, 'clientHeight', 'get').mockImplementation(() => VIEW.height);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => MENU.height);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const o = at[this.textContent ?? ''];
    const box = o ? { ...o, width: 100, height: 30 } : { left: 0, top: 0, ...MENU };
    return { ...box, x: box.left, y: box.top, right: box.left + box.width, bottom: box.top + box.height, toJSON() {} } as DOMRect;
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); VIEW.height = 600; MENU.height = 120; });

function Opener({ name, checked }: { name: string; checked?: boolean }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  return (
    <>
      <button type="button" onClick={(e) => setEl(el ? null : e.currentTarget)}>{name}</button>
      {el && (
        <Popup label={`menu ${name}`} opener={el} onClose={() => setEl(null)}>
          <div role="menuitemradio" tabIndex={-1} aria-checked={false}>first</div>
          <div role="menuitemradio" tabIndex={-1} aria-checked={checked}>second</div>
        </Popup>
      )}
    </>
  );
}
const press = (name: string) => {
  const b = screen.getByRole('button', { name });
  fireEvent.pointerDown(b);
  fireEvent.click(b);
};
const menu = (name = 'one') => screen.getByRole('menu', { name: `menu ${name}` });
const box = () => ({ left: Number.parseFloat(menu().style.left), top: Number.parseFloat(menu().style.top) });

// Invariant: a page that resizes or scrolls under an open menu moves it with its opener and leaves it open.
test.each([
  ['a resize', () => window.dispatchEvent(new Event('resize'))],
  ['a scroll of any box', () => document.body.dispatchEvent(new Event('scroll'))],
])('after %s the menu is still open, under its opener', (_n, happen) => {
  render(<Opener name="one" />);
  press('one');
  expect(box()).toEqual({ left: 150, top: 80 });
  at.one = { left: 220, top: 20 };
  act(() => { happen(); });
  expect(box()).toEqual({ left: 170, top: 50 });
});

// Invariant: the page's own re-render, which fires no event, never leaves an open menu behind or outside the viewport.
test.each([
  ['moves the opener', () => { at.one = { left: 260, top: 90 }; }, { left: 210, top: 120 }],
  ['moves the opener to the corner', () => { at.one = { left: 380, top: 560 }; }, { left: 242, top: 440 }],
  ['makes the menu too tall for the room below', () => { MENU.height = 200; }, { left: 150, top: 200 }],
])('a re-render that %s moves the menu with it, inside the viewport', (_n, change, place) => {
  at.one = { left: 200, top: 400 };
  const { rerender } = render(<Opener name="one" />);
  press('one');
  expect(box()).toEqual({ left: 150, top: 430 });
  change();
  rerender(<Opener name="one" checked />);
  expect(box()).toEqual(place);
  expect(box().left + MENU.width).toBeLessThanOrEqual(VIEW.width);
  expect(box().top + MENU.height).toBeLessThanOrEqual(VIEW.height);
});

// Invariant: a menu with no room below its opener opens above it.
test('a menu that does not fit below its opener goes above it', () => {
  at.one.top = 500;
  render(<Opener name="one" />);
  press('one');
  expect(box().top).toBe(500 - MENU.height);
});

// Invariant: a menu that fits on neither side still lies inside the viewport, and scrolls when it is taller.
test('with no room on either side the menu stays inside the viewport', () => {
  VIEW.height = 150;
  at.one.top = 60;
  render(<Opener name="one" />);
  press('one');
  expect(box().top).toBeGreaterThanOrEqual(0);
  expect(box().top + MENU.height).toBeLessThanOrEqual(VIEW.height);
  VIEW.height = 100;
  act(() => { window.dispatchEvent(new Event('resize')); });
  expect(box().top + Number.parseFloat(menu().style.maxHeight)).toBeLessThanOrEqual(VIEW.height);
});

// Invariant: one menu at a time: only a press on a menu's own opener is not an outside press.
test('pressing another opener closes the first menu; pressing the own opener toggles', () => {
  render(<><Opener name="one" /><Opener name="two" /></>);
  press('one');
  press('two');
  expect(screen.getAllByRole('menu')).toEqual([menu('two')]);
  press('two');
  expect(screen.queryByRole('menu')).toBeNull();
});

// Invariant: focus starts on the current choice, else on the first item.
test('the checked item has focus on open, else the first', () => {
  render(<><Opener name="one" checked /><Opener name="two" /></>);
  press('one');
  expect(document.activeElement?.textContent).toBe('second');
  press('two');
  expect(document.activeElement?.textContent).toBe('first');
});
