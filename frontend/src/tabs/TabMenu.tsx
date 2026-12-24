import { Popup } from '../popup/Popup';

export type MenuItem = { label: string; run(): void };

// A tab's actions, under its ⋮ button.
export function TabMenu({ label, items, opener, onClose }: { label: string; items: MenuItem[]; opener: HTMLElement; onClose(refocus: boolean): void }) {
  return (
    <Popup label={label} opener={opener} onClose={onClose}>
      {items.map((it) => (
        <button key={it.label} type="button" role="menuitem" className="menu-item" onClick={() => { onClose(true); it.run(); }}>{it.label}</button>
      ))}
    </Popup>
  );
}
