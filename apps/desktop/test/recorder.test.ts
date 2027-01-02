import headless from '@xterm/headless';
import type { Terminal as Shown } from '@xterm/xterm';
import { beforeEach, expect, test } from 'vitest';
import { Recorder } from '../src/recorder';

let screen: InstanceType<typeof headless.Terminal>;
let recorder: Recorder;
let kept: string[];

beforeEach(() => {
  screen = new headless.Terminal({ cols: 40, rows: 6, allowProposedApi: true });
  kept = [];
  recorder = new Recorder(screen as unknown as Shown, (command) => kept.push(command));
});

/** What the server sends. */
const draw = async (text: string) => {
  await new Promise<void>((done) => screen.write(text, done));
  recorder.drawn();
};
/** Keys with their echo. */
const type = async (text: string) => {
  for (const key of text) {
    recorder.typed(key);
    await draw(key);
  }
};
const enter = async (output = '') => {
  recorder.typed('\r');
  await draw(`\r\n${output}`);
};

test('a command is kept as it stood on the screen', async () => {
  await draw('me@vps:~$ ');
  await type('docker ps');
  await enter('CONTAINER ID\r\nme@vps:~$ ');
  await type('ls');
  await enter();
  expect(kept).toEqual(['docker ps', 'ls']);
});

test('what Tab, the arrows and the search filled in is part of it', async () => {
  await draw('root@vps:/# ');
  await type('cat /etc/ho');
  recorder.typed('\t');
  await draw('stname');
  await enter('vps\r\nroot@vps:/# ');
  recorder.typed('\x1b[A');
  await draw('uptime');
  await enter('root@vps:/# ');
  recorder.typed('\x12');
  await draw("\r\x1b[K(reverse-i-search)`df': df -h");
  recorder.typed('\r');
  await draw('\r\x1b[Kroot@vps:/# df -h\r\n');
  expect(kept).toEqual(['cat /etc/hostname', 'uptime', 'df -h']);
});

test('letters that arrive after Enter are not lost', async () => {
  await draw('$ ');
  for (const key of 'uptime\r') recorder.typed(key);
  await draw('upt');
  await draw('ime');
  await draw('\r\n');
  expect(kept).toEqual(['uptime']);
});

test('a long command is put together again', async () => {
  const long = `echo ${'0123456789'.repeat(9)}`;
  await draw('me@vps:~$ ');
  await type(long);
  await enter(`${'x\r\n'.repeat(20)}me@vps:~$ `);
  expect(kept).toEqual([long]);
});

test('the console of Windows does not say that a line goes on at the bottom of the screen', async () => {
  const long = `echo ${'abcdefghi-'.repeat(9)}end`;
  await draw(`${'x\r\n'.repeat(9)}me@vps:~$ `);
  let column = 'me@vps:~$ '.length;
  for (const key of long) {
    recorder.typed(key);
    await draw(key);
    column += 1;
    if (column % 40 === 0) await draw('\r\n');
  }
  await enter(`${'y'.repeat(40)}\r\nme@vps:~$ `);
  await type('ls');
  await enter();
  expect(kept).toEqual([long, 'ls']);
});

test('the output below a command that fills its row does not become part of it', async () => {
  const full = `echo ${'z'.repeat(40 - '$ echo '.length)}`;
  await draw('$ ');
  await type(full);
  // Bash moves on to the next row itself, and the output starts right there.
  await draw(' \r');
  recorder.typed('\r');
  await draw('zzz\r\n$ ');
  expect(kept).toEqual([full]);
});

test('letters that are still on their way at the edge of the screen are not lost', async () => {
  const shown = `echo ${'a '.repeat(17)}`.slice(0, 38);
  await draw('$ ');
  await type(shown);
  for (const key of 'bc\r') recorder.typed(key);
  await draw('bc\r\nout\r\n$ ');
  expect(kept).toEqual([`${shown}bc`]);
});

test('the last letter may even come after the cursor has moved on to the next row', async () => {
  await draw('$ ');
  await type('a'.repeat(37));
  for (const key of 'bc\r') recorder.typed(key);
  await draw('b\r\n');
  await draw('c\r\nout\r\n$ ');
  expect(kept).toEqual([`${'a'.repeat(37)}bc`]);
});

test('a hidden password is not put together from the keys at the edge either', async () => {
  await draw(`${'k'.repeat(38)}# `);
  for (const key of 'hunter2\r') recorder.typed(key);
  await draw('\r\n$ ');
  expect(kept).toEqual([]);
});

test('clear wipes its own line and is kept all the same', async () => {
  await draw('one\r\ntwo\r\n$ ');
  await type('clear');
  recorder.typed('\r');
  await draw('\r\n\x1b[H\x1b[2J\x1b[3J$ ');
  expect(kept).toEqual(['clear']);
});

test('a password is never seen', async () => {
  await draw('$ ');
  await type('sudo ls');
  await enter('[sudo] password for me: ');
  for (const key of 'hunter2') recorder.typed(key);
  await enter('$ ');
  // Not even where the question looks like a shell.
  await draw('\r\nkey # ');
  for (const key of 'hunter2') recorder.typed(key);
  await enter('$ ');
  expect(kept).toEqual(['sudo ls']);
});

test('answers, databases and full-screen programs are no commands', async () => {
  for (const prompt of ['Continue? [Y/n] ', 'mysql> ', 'shop=# ', '>>> ', 'Username: ', '> ', '']) {
    await draw(`\r\n${prompt}`);
    await type('y');
    await enter();
  }
  await draw('\x1b[?1049h$ ');
  await type('dd');
  await enter();
  await draw('\x1b[?1049l$ ');
  await type('exit');
  await enter();
  expect(kept).toEqual(['exit']);
});

test('an interrupted line and one that starts with a space are not kept', async () => {
  await draw('$ ');
  await type('rm -rf x');
  recorder.typed('\x03');
  await draw('^C\r\n$ ');
  await type(' private');
  await enter('$ ');
  await enter('$ ');
  expect(kept).toEqual([]);
});

test('answers of the terminal itself are not taken for keys', async () => {
  for (const report of ['\x1b[?1;2c', '\x1b[3;1R', '\x1b[I']) recorder.typed(report);
  await draw('~/site> ');
  await type('ls');
  await enter();
  expect(kept).toEqual(['ls']);
});
