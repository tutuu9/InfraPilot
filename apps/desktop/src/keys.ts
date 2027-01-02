export type Shortcut =
  | 'next-tab'
  | 'previous-tab'
  | 'new-terminal'
  | 'close-tab'
  | 'find'
  | 'history'
  | 'larger'
  | 'smaller'
  | 'usual-size';

const WITH_SHIFT: Record<string, Shortcut> = {
  KeyT: 'new-terminal',
  KeyW: 'close-tab',
  KeyF: 'find',
  KeyH: 'history',
};

type Keys = Pick<KeyboardEvent, 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'code' | 'key'>;

/** The keys that belong to the window. Everything else is for the shell, so none of them is a plain Ctrl+letter. */
export function shortcut({ ctrlKey, shiftKey, altKey, metaKey, code, key }: Keys): Shortcut | null {
  if (!ctrlKey || altKey || metaKey) return null;
  if (code === 'Tab') return shiftKey ? 'previous-tab' : 'next-tab';
  // On some layouts the plus needs Shift.
  if (key === '+' || key === '=' || code === 'NumpadAdd') return 'larger';
  if (shiftKey) return WITH_SHIFT[code] ?? null;
  if (key === '-' || code === 'NumpadSubtract') return 'smaller';
  if (code === 'Digit0' || code === 'Numpad0') return 'usual-size';
  return null;
}

export const USUAL_SIZE = 14;
const SIZES = { smallest: 9, largest: 28 };
const STORED = 'terminal-font-size';

export const fitting = (size: number) =>
  Number.isFinite(size) ? Math.min(SIZES.largest, Math.max(SIZES.smallest, Math.round(size))) : USUAL_SIZE;

export const storedSize = () => fitting(Number(localStorage.getItem(STORED) ?? USUAL_SIZE));
export const storeSize = (size: number) => localStorage.setItem(STORED, String(size));
