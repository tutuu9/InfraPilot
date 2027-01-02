/** Everything the window can ask the program for. The counterpart is crates/desktop/src/app.rs. */
import type { AlertDto, ServerDetail, ServerSummary, ServiceDto } from '@infrapilot/contracts';
import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export type Phase = 'off' | 'starting' | 'on' | 'stopping' | 'failed';

export interface Server {
  id: string;
  name: string;
  customName: string | null;
  address: string;
  key: string | null;
  monitored: boolean;
  busy: boolean;
  link: string | null;
  live: ServerSummary | null;
}

export interface Overview {
  version: string;
  phase: Phase;
  detail: string;
  needsPassword: boolean;
  servers: Server[];
}

export interface Details {
  server: ServerDetail;
  services: { services: ServiceDto[] };
  alerts: AlertDto[];
}

export type Checked =
  | { result: 'ready' | 'changed' | 'refused' }
  | { result: 'unknown'; fingerprints: string[] }
  | { result: 'failed'; reason: string };

export interface Found {
  arch: string;
  host: string;
  existing: boolean;
  containers: [name: string, project: string][];
}

export type Purpose = { kind: 'shell' } | { kind: 'logs' | 'inside'; container: string };

export interface Command {
  text: string;
  /** Seconds since 1970. */
  at?: number;
  container?: string;
}

export interface Address {
  address: string;
  key: string | null;
  name: string | null;
}

export const getOverview = () => invoke<Overview>('overview');
export const getDetails = (id: string) => invoke<Details>('details', { id });
export const getChoices = () => invoke<{ keys: string[]; hosts: string[] }>('ssh_choices');
export const checkServer = (address: string, key: string | null) =>
  invoke<Checked>('check_server', { address, key });
export const trustHost = (address: string) => invoke<void>('trust_host', { address });
export const addServer = (server: Address) => invoke<string>('add_server', { ...server });
export const editServer = (id: string, server: Address) => invoke<void>('edit_server', { id, ...server });
export const forgetServer = (id: string) => invoke<void>('forget_server', { id });
export const inspectServer = (id: string) => invoke<Found>('inspect_server', { id });
export const installAgent = (id: string, plan: { logs: boolean; websites: string; replace: boolean }) =>
  invoke<void>('install_agent', { id, ...plan });
export const updateAgent = (id: string) => invoke<void>('update_agent', { id });
export const removeAgent = (id: string) => invoke<void>('remove_agent', { id });
export const startMonitoring = () => invoke<void>('start_monitoring');
export const stopMonitoring = () => invoke<void>('stop_monitoring');
export const signIn = (password: string) => invoke<boolean>('sign_in', { password });
export const openDashboard = (id?: string) => invoke<void>('open_dashboard', { id: id ?? null });
export const getHistory = (id: string) => invoke<Command[]>('history', { id });
/** False when the command was not kept, because there is a secret in it. */
export const rememberCommand = (id: string, text: string, container: string | null) =>
  invoke<boolean>('remember_command', { id, text, container });
/** Without a command it forgets all of this server. */
export const forgetCommands = (id: string, text: string | null) =>
  invoke<void>('forget_commands', { id, text });
/** What the shell on the server remembers. `hidden` counts the lines with secrets. */
export const getServerHistory = (id: string) =>
  invoke<{ entries: Command[]; hidden: number }>('server_history', { id });
export const hideWindow = () => invoke<void>('hide_window');
export const quit = () => invoke<void>('quit');

export const onProgress = (id: string, show: (text: string) => void) =>
  listen<{ id: string; text: string }>('progress', ({ payload }) => {
    if (payload.id === id) show(payload.text);
  });
export const onClosing = (act: () => void) => listen('closing', act);
/** A notification was clicked. The server is missing when it was about several. */
export const onShow = (act: (id: string | null) => void) =>
  listen<string | null>('show', ({ payload }) => act(payload));
export const onLeaving = (act: () => void) => listen('leaving', act);

export interface TerminalEnds {
  output: (bytes: Uint8Array) => void;
  ended: (code: number) => void;
}

export function openTerminal(
  id: string,
  server: string,
  purpose: Purpose,
  size: { cols: number; rows: number },
  { output, ended }: TerminalEnds,
): Promise<void> {
  const channel = new Channel<ArrayBuffer | number[] | { code: number }>((message) => {
    if (message instanceof ArrayBuffer) output(new Uint8Array(message));
    else if (Array.isArray(message)) output(Uint8Array.from(message));
    else ended(message.code);
  });
  return invoke('open_terminal', { id, server, purpose, ...size, output: channel });
}
export const writeTerminal = (id: string, text: string) => invoke<void>('write_terminal', { id, text });
/** Tells how much output is on the screen, so that the program sends more. */
export const ackTerminal = (id: string, bytes: number) => invoke<void>('ack_terminal', { id, bytes });
export const resizeTerminal = (id: string, cols: number, rows: number) =>
  invoke<void>('resize_terminal', { id, cols, rows });
export const closeTerminal = (id: string) => invoke<void>('close_terminal', { id });
