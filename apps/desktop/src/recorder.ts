import type { IMarker, Terminal } from '@xterm/xterm';

type Screen = Pick<Terminal, 'buffer' | 'cols' | 'registerMarker'>;

/**
 * What the line has to end with for a shell to be waiting there. Questions of programs, password prompts and the
 * prompts of databases (`mysql>`, `shop=#`) do not count.
 */
const PROMPT = /(?:(?<!=)#|[$%❯➜»]|[~/][^\s]*>|^➜\s.*)\s*$/u;
/** Answers of the terminal itself, which arrive like keys: its position, its kind, its focus. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: they start with Escape
const REPORT = /^\x1b(?:\[[?>]?[\d;]*[cnRIO]|[P\]])/;
const INTERRUPTS = ['\x03', '\x1a'];

/** What was typed but is not on the screen yet. Null when none of it is there: then it may be a password. */
function missing(shown: string, letters: string): string | null {
  for (let count = letters.length; count > 0; count -= 1) {
    if (shown.endsWith(letters.slice(0, count))) return letters.slice(count);
  }
  return null;
}

/**
 * Finds out which commands a person runs. It reads them from the screen after Enter, not from the keys: so what Tab
 * and the arrows filled in is right, and a password, which no shell shows, is never seen.
 */
export class Recorder {
  /** What stood left of the cursor at the first key, or null when that was no shell. */
  private prompt: string | null | undefined;
  /** Typed without a break by any other key. Only tells what is still on its way. */
  private letters = '';
  private entered: { prompt: string; seen: string; line: IMarker } | null = null;

  constructor(
    private readonly screen: Screen,
    private readonly keep: (command: string) => void,
  ) {}

  /** Before the keys are sent. */
  typed(keys: string) {
    // Ctrl+D deletes a letter, or ends a shell on an empty line. Neither begins a command.
    if (REPORT.test(keys) || keys === '\x04') return;
    const { active } = this.screen.buffer;
    if (active.type === 'alternate' || INTERRUPTS.includes(keys)) {
      this.prompt = undefined;
      this.letters = '';
      return;
    }
    const { letters } = this;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that is what is looked for
    this.letters = /[\x00-\x1f\x7f]/.test(keys) ? '' : letters + keys;
    if (keys !== '\r') {
      if (this.prompt === undefined) {
        const left = this.line(active.baseY + active.cursorY, active.cursorX);
        this.prompt = PROMPT.test(left) ? left : null;
      }
      return;
    }
    this.finish();
    const { prompt } = this;
    this.prompt = undefined;
    if (prompt) {
      const seen = this.command(active.baseY + active.cursorY, prompt);
      const left = this.line(active.baseY + active.cursorY, active.cursorX).slice(prompt.length);
      const rest = left.trimEnd() === seen ? missing(left, letters) : null;
      // Output follows a command that ends at the edge without a break and would look like more of it.
      const atEdge = active.cursorX === 0 || active.cursorX >= this.screen.cols;
      if (rest !== null) this.take((left + rest).trimEnd());
      else if (atEdge && left.trimEnd() === seen) this.take(seen);
      else this.entered = { prompt, seen, line: this.screen.registerMarker(0) };
    }
  }

  /** After output was drawn. What Tab or an arrow fills in may come after Enter: the line is read once it is left. */
  drawn() {
    const { active } = this.screen.buffer;
    if (!this.entered) return;
    const { line } = this.entered;
    if (active.type === 'alternate' || line.isDisposed || active.baseY + active.cursorY !== line.line) {
      this.finish();
    }
  }

  private finish() {
    if (!this.entered) return;
    const { prompt, seen, line } = this.entered;
    this.entered = null;
    // `clear` has wiped the line by now; then what stood there at Enter counts.
    const command = (line.isDisposed ? '' : this.command(line.line, prompt)) || seen;
    line.dispose();
    this.take(command);
  }

  private take(command: string) {
    if (command && !command.startsWith(' ')) this.keep(command);
  }

  private command(row: number, prompt: string) {
    const line = this.line(row);
    return line.startsWith(prompt) ? line.slice(prompt.length).trimEnd() : '';
  }

  /** Whether this row continues the one above. The console of Windows does not always say so; a full row does. */
  private goesOn(row: number) {
    const { normal } = this.screen.buffer;
    if (row === 0 || !normal.getLine(row)) return false;
    if (normal.getLine(row)?.isWrapped) return true;
    // Empty only where nothing was written; a space that was typed counts.
    const above = normal.getLine(row - 1);
    return !!above?.getCell(above.length - 1)?.getChars();
  }

  /** The whole line that runs through this row, however often it is wrapped. With `until`, only up to that column. */
  private line(row: number, until?: number) {
    const { normal } = this.screen.buffer;
    let first = row;
    while (this.goesOn(first)) first -= 1;
    let text = '';
    for (let at = first; at < row; at += 1) text += normal.getLine(at)?.translateToString(false) ?? '';
    if (until !== undefined) return text + (normal.getLine(row)?.translateToString(false, 0, until) ?? '');
    for (let at = row; at === row || this.goesOn(at); at += 1) {
      text += normal.getLine(at)?.translateToString(false) ?? '';
    }
    return text;
  }
}
