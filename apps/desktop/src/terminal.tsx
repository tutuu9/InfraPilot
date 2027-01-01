import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { Terminal as Screen } from '@xterm/xterm';
import { ChevronDown, ChevronUp, RotateCw, X } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import {
  ackTerminal,
  closeTerminal,
  openTerminal,
  type Purpose,
  resizeTerminal,
  writeTerminal,
} from './bridge';
import { ending } from './status';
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

interface Shown {
  tab: TerminalTab;
  active: boolean;
  fontSize: number;
  finding: boolean;
  onFound: () => void;
}

export function TerminalView(shown: Shown) {
  // Every connection gets a fresh screen and a fresh id.
  const [attempt, setAttempt] = useState(0);
  return (
    <div className={cx('absolute inset-0 bg-[#0d0e11]', !shown.active && 'invisible')}>
      <Connection key={attempt} {...shown} again={() => setAttempt((n) => n + 1)} />
    </div>
  );
}

function Connection({ tab, active, fontSize, finding, onFound, again }: Shown & { again: () => void }) {
  const place = useRef<HTMLDivElement>(null);
  const screen = useRef<Screen>(null);
  const fitting = useRef<FitAddon>(null);
  const search = useRef<SearchAddon>(null);
  const over = useRef(false);
  const [ended, setEnded] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new size must not open a new connection
  useEffect(() => {
    if (!place.current) return;
    const id = crypto.randomUUID();
    const view = new Screen({
      theme: THEME,
      fontFamily: '"Geist Mono", Consolas, monospace',
      fontSize,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 10_000,
    });
    const fit = new FitAddon();
    view.loadAddon(fit);
    view.open(place.current);
    fit.fit();
    const finder = new SearchAddon();
    view.loadAddon(finder);
    screen.current = view;
    fitting.current = fit;
    search.current = finder;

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
    view.onData((text) => {
      if (!over.current) void writeTerminal(id, text);
      else if (text === '\r') again();
    });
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
          if (gone) return;
          over.current = true;
          setEnded(ending(code));
        },
      },
    )
      // Closed before ssh had even started.
      .then(() => {
        if (gone) void closeTerminal(id);
      })
      .catch((error) => {
        if (gone) return;
        over.current = true;
        setEnded(message(error));
      });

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
    if (active && !finding) screen.current?.focus();
  }, [active, finding]);

  useEffect(() => {
    if (!screen.current) return;
    screen.current.options.fontSize = fontSize;
    fitting.current?.fit();
  }, [fontSize]);

  /** Like in the terminals of Windows: copies what is selected, otherwise pastes. */
  const rightClick = async () => {
    const view = screen.current;
    if (!view) return;
    if (view.hasSelection()) {
      await navigator.clipboard.writeText(view.getSelection());
      view.clearSelection();
    } else {
      view.paste(await navigator.clipboard.readText());
    }
  };

  return (
    <div className="relative flex h-full flex-col">
      {finding && <Find search={search} onClose={onFound} />}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the keyboard has Ctrl+C and Ctrl+V */}
      <div
        ref={place}
        className="min-h-0 flex-1 overflow-hidden py-2 pl-3"
        onContextMenu={(event) => {
          event.preventDefault();
          rightClick().catch(() => {});
        }}
      />
      {ended && (
        <div
          role="status"
          className="flex items-center justify-between gap-4 border-t border-line bg-surface px-4 py-2"
        >
          <span className="copy">{ended}</span>
          <Button look="primary" icon={RotateCw} onClick={again}>
            Connect again (Enter)
          </Button>
        </div>
      )}
    </div>
  );
}

function Find({ search, onClose }: { search: RefObject<SearchAddon | null>; onClose: () => void }) {
  const [text, setText] = useState('');
  const [missing, setMissing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  // Upwards first: what people look for has usually just scrolled by.
  const go = (term: string, down = false) => {
    const found = down ? search.current?.findNext(term) : search.current?.findPrevious(term);
    setMissing(term !== '' && !found);
  };
  return (
    <search className="absolute top-2 right-5 z-10 flex items-center gap-1 rounded-lg border border-line bg-surface p-1 shadow-lg">
      <input
        ref={input}
        aria-label="Find in the terminal"
        aria-invalid={missing || undefined}
        placeholder="Find"
        spellCheck={false}
        className="w-52 bg-transparent px-2 py-1 outline-none"
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          go(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') go(text, event.shiftKey);
          if (event.key === 'Escape') onClose();
        }}
      />
      <span role="status" className="text-critical-ink">
        {missing && 'Not found'}
      </span>
      <Button
        look="quiet"
        icon={ChevronUp}
        aria-label="Previous match"
        title="Enter"
        onClick={() => go(text)}
      />
      <Button
        look="quiet"
        icon={ChevronDown}
        aria-label="Next match"
        title="Shift+Enter"
        onClick={() => go(text, true)}
      />
      <Button look="quiet" icon={X} aria-label="Close the search" title="Esc" onClick={onClose} />
    </search>
  );
}
