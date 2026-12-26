import { FitAddon } from '@xterm/addon-fit';
import { Terminal as Screen } from '@xterm/xterm';
import { RotateCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  ackTerminal,
  closeTerminal,
  openTerminal,
  type Purpose,
  resizeTerminal,
  writeTerminal,
} from './bridge';
import { Button, cx, message } from './ui';

export interface TerminalTab {
  id: string;
  server: string;
  title: string;
  purpose: Purpose;
}

/** Dark in both themes, like the terminals people know. */
const THEME = {
  background: '#0d0e11',
  foreground: '#eceef1',
  cursor: '#6aabf1',
  selectionBackground: '#2f5f94',
  black: '#20232a',
  brightBlack: '#737b87',
  red: '#f58586',
  brightRed: '#ff9d9d',
  green: '#53c556',
  brightGreen: '#7bdc7d',
  yellow: '#fbb315',
  brightYellow: '#ffcb57',
  blue: '#6aabf1',
  brightBlue: '#93c4fa',
  magenta: '#b3a5ff',
  brightMagenta: '#cbc1ff',
  cyan: '#3fc9ad',
  brightCyan: '#74e0ca',
  white: '#d5d9df',
  brightWhite: '#ffffff',
};

export function TerminalView({ tab, active }: { tab: TerminalTab; active: boolean }) {
  // Every connection gets a fresh screen and a fresh id.
  const [attempt, setAttempt] = useState(0);
  return (
    <div className={cx('absolute inset-0 bg-[#0d0e11]', !active && 'invisible')}>
      <Connection key={attempt} tab={tab} active={active} again={() => setAttempt((n) => n + 1)} />
    </div>
  );
}

function Connection({ tab, active, again }: { tab: TerminalTab; active: boolean; again: () => void }) {
  const place = useRef<HTMLDivElement>(null);
  const screen = useRef<Screen>(null);
  const [ended, setEnded] = useState<string | null>(null);

  useEffect(() => {
    if (!place.current) return;
    const id = crypto.randomUUID();
    const view = new Screen({
      theme: THEME,
      fontFamily: '"Geist Mono", Consolas, monospace',
      fontSize: 14,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 10_000,
    });
    const fit = new FitAddon();
    view.loadAddon(fit);
    view.open(place.current);
    fit.fit();
    screen.current = view;

    // Ctrl+C copies a selection and otherwise stays what it is in a terminal; Ctrl+V pastes.
    view.attachCustomKeyEventHandler((event) => {
      if (!event.ctrlKey || event.altKey) return true;
      const key = event.code;
      if (key === 'KeyV') return false;
      if (key === 'KeyC' && (event.shiftKey || view.hasSelection())) {
        if (event.type === 'keydown') {
          event.preventDefault();
          navigator.clipboard.writeText(view.getSelection()).catch(() => {});
          view.clearSelection();
        }
        return false;
      }
      return true;
    });
    view.onData((text) => void writeTerminal(id, text));
    view.onResize(({ cols, rows }) => void resizeTerminal(id, cols, rows));

    let gone = false;
    openTerminal(
      id,
      tab.server,
      tab.purpose,
      { cols: view.cols, rows: view.rows },
      {
        output: (bytes) => view.write(bytes, () => void ackTerminal(id, bytes.length)),
        ended: (code) => {
          if (!gone) setEnded(code === 0 ? 'The connection is closed.' : `The connection ended (${code}).`);
        },
      },
    )
      // Closed before ssh had even started.
      .then(() => {
        if (gone) void closeTerminal(id);
      })
      .catch((error) => !gone && setEnded(message(error)));

    const watcher = new ResizeObserver(() => fit.fit());
    watcher.observe(place.current);
    return () => {
      gone = true;
      watcher.disconnect();
      void closeTerminal(id);
      view.dispose();
    };
  }, [tab.server, tab.purpose]);

  useEffect(() => {
    if (active) screen.current?.focus();
  }, [active]);

  return (
    <div className="flex h-full flex-col">
      <div ref={place} className="min-h-0 flex-1 overflow-hidden py-2 pl-3" />
      {ended && (
        <div
          role="status"
          className="flex items-center justify-between gap-4 border-t border-line bg-surface px-4 py-2"
        >
          <span className="copy">{ended}</span>
          <Button look="primary" icon={RotateCw} onClick={again}>
            Connect again
          </Button>
        </div>
      )}
    </div>
  );
}
