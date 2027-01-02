import { expect, test } from 'vitest';
import { fitting, shortcut, USUAL_SIZE } from '../src/keys';

const press = (code: string, key: string, held: { ctrl?: boolean; shift?: boolean; alt?: boolean }) =>
  shortcut({
    code,
    key,
    ctrlKey: !!held.ctrl,
    shiftKey: !!held.shift,
    altKey: !!held.alt,
    metaKey: false,
  });

test('the window takes only its own keys', () => {
  expect(press('Tab', 'Tab', { ctrl: true })).toBe('next-tab');
  expect(press('Tab', 'Tab', { ctrl: true, shift: true })).toBe('previous-tab');
  expect(press('KeyT', 'T', { ctrl: true, shift: true })).toBe('new-terminal');
  expect(press('KeyF', 'F', { ctrl: true, shift: true })).toBe('find');
  expect(press('KeyH', 'H', { ctrl: true, shift: true })).toBe('history');
  expect(press('Equal', '=', { ctrl: true })).toBe('larger');
  expect(press('Minus', '-', { ctrl: true })).toBe('smaller');
});

test('what a shell needs reaches the shell', () => {
  // Interrupt, end of input, search in the history, delete a word, suspend, undo of readline.
  for (const letter of ['c', 'd', 'r', 'w', 'z', 't', 'f', 'h']) {
    expect(press(`Key${letter.toUpperCase()}`, letter, { ctrl: true })).toBeNull();
  }
  expect(press('Minus', '_', { ctrl: true, shift: true })).toBeNull();
  expect(press('Tab', 'Tab', {})).toBeNull();
  // AltGr arrives as Ctrl+Alt and types characters on many layouts.
  expect(press('Digit0', '}', { ctrl: true, alt: true })).toBeNull();
});

test('a font size stays readable, whatever was stored', () => {
  expect(fitting(2)).toBe(9);
  expect(fitting(99)).toBe(28);
  expect(fitting(Number('nonsense'))).toBe(USUAL_SIZE);
});
