import { useEffect, useState } from 'react';
import {
  type Address,
  addServer,
  type Checked,
  checkServer,
  editServer,
  type Found,
  forgetServer,
  getChoices,
  hideWindow,
  inspectServer,
  installAgent,
  onProgress,
  quit,
  removeAgent,
  type Server,
  signIn,
  trustHost,
  updateAgent,
} from './bridge';
import { Actions, Button, Dialog, Field, message, Notice, sentence } from './ui';

/** Runs one thing at a time and keeps its error. */
function useWork() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (act: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await act();
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

const Failure = ({ error }: { error: string | null }) =>
  error && (
    <Notice tone="critical" title="This did not work">
      {error}
    </Notice>
  );

/** Adds a server, or changes one when `server` is given. */
export function ServerDialog({
  server,
  onDone,
  onClose,
}: {
  server?: Server;
  onDone: (id: string) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<Address>({
    address: server?.address ?? '',
    key: server?.key ?? null,
    name: server?.customName ?? null,
  });
  const [choices, setChoices] = useState<{ keys: string[]; hosts: string[] }>({ keys: [], hosts: [] });
  const [checked, setChecked] = useState<Checked | null>(null);
  const { busy, error, run } = useWork();
  useEffect(() => {
    getChoices().then(setChoices, () => {});
  }, []);

  const change = (part: Partial<Address>) => {
    setForm({ ...form, ...part });
    setChecked(null);
  };
  const save = async () => {
    if (server) await editServer(server.id, form);
    onDone(server ? server.id : await addServer(form));
  };
  const check = async () => {
    const answer = await checkServer(form.address, form.key);
    if (answer.result === 'ready') await save();
    else setChecked(answer);
  };
  const keys = form.key && !choices.keys.includes(form.key) ? [form.key, ...choices.keys] : choices.keys;
  // Only the name is different: there is nothing to try out.
  const renamed = server && form.address === server.address && form.key === server.key;

  return (
    <Dialog title={server ? `Edit ${server.name}` : 'Add a server'} locked={busy} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          run(renamed ? save : check);
        }}
      >
        <Field
          label="Address"
          hint="As you type it for SSH, for example root@203.0.113.7 or me@example.com:2222"
        >
          <input
            className="control font-mono"
            required
            list="ssh-hosts"
            spellCheck={false}
            autoComplete="off"
            value={form.address}
            onChange={(event) => change({ address: event.target.value })}
          />
        </Field>
        <datalist id="ssh-hosts">
          {choices.hosts.map((host) => (
            <option key={host} value={host} />
          ))}
        </datalist>
        <Field label="Name" hint="Optional. Without it the host name is shown.">
          <input
            className="control"
            maxLength={60}
            value={form.name ?? ''}
            onChange={(event) => setForm({ ...form, name: event.target.value || null })}
          />
        </Field>
        <Field label="SSH key">
          <select
            className="control"
            value={form.key ?? ''}
            onChange={(event) => change({ key: event.target.value || null })}
          >
            <option value="">Choose automatically</option>
            {keys.map((key) => (
              <option key={key} value={key}>
                {key.split(/[\\/]/).pop()}
              </option>
            ))}
          </select>
        </Field>

        {checked?.result === 'unknown' && (
          <Notice tone="warning" title="This computer does not know the server yet">
            <p>
              Compare the fingerprint with the one your provider shows. If it differs, somebody may be in
              between.
            </p>
            {checked.fingerprints.map((fingerprint) => (
              <p key={fingerprint} className="mt-1 font-mono text-xs break-all">
                {fingerprint}
              </p>
            ))}
          </Notice>
        )}
        {checked?.result === 'changed' && (
          <Notice tone="critical" title="The server shows another key than before">
            Either it was set up again, or somebody is in between. Find out first. If the change is expected,
            remove the old entry with ssh-keygen -R and try again.
          </Notice>
        )}
        {checked?.result === 'refused' && (
          <Notice tone="warning" title="The server does not accept your SSH key">
            You can add it anyway: the terminal will ask for the password. Monitoring needs a key.
          </Notice>
        )}
        {checked?.result === 'failed' && (
          <Notice tone="critical" title="The server cannot be reached">
            {sentence(checked.reason)}
          </Notice>
        )}
        <Failure error={error} />

        <Actions>
          <Button disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          {checked?.result === 'unknown' ? (
            <Button
              look="primary"
              busy={busy}
              onClick={() =>
                run(async () => {
                  await trustHost(form.address);
                  await check();
                })
              }
            >
              It matches, continue
            </Button>
          ) : checked?.result === 'refused' ? (
            <Button look="primary" busy={busy} onClick={() => run(save)}>
              {server ? 'Save anyway' : 'Add anyway'}
            </Button>
          ) : (
            <Button look="primary" type="submit" busy={busy}>
              {busy ? 'Connecting' : server ? 'Save' : 'Connect'}
            </Button>
          )}
        </Actions>
      </form>
    </Dialog>
  );
}

/** Looks at the server, shows the plan and installs the agent only after a yes. */
export function InstallDialog({ server, onClose }: { server: Server; onClose: () => void }) {
  const [found, setFound] = useState<Found | null>(null);
  const [logs, setLogs] = useState(true);
  const [websites, setWebsites] = useState('');
  const [step, setStep] = useState('');
  const { busy, error, run } = useWork();
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the dialog opens
  useEffect(() => {
    run(async () => setFound(await inspectServer(server.id)));
    const listening = onProgress(server.id, setStep);
    return () => void listening.then((stop) => stop());
  }, []);

  return (
    <Dialog title={`Monitor ${server.name}`} locked={busy && found !== null} onClose={onClose}>
      {!found && !error && <p className="text-muted">Looking at the server. Nothing is changed yet.</p>}
      {found && (
        <>
          <p>
            {found.containers.length === 0
              ? 'No containers were found.'
              : `Found ${found.containers.length} containers.`}{' '}
            Processor, memory, disks and containers are watched. InfraPilot cannot change them.
          </p>
          <label className="flex items-start gap-2.5">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-accent"
              checked={logs}
              disabled={busy}
              onChange={(event) => setLogs(event.target.checked)}
            />
            <span>
              Collect warnings and errors from container logs. Secrets, e-mail and IP addresses are removed on
              the server.
            </span>
          </label>
          <Field
            label="Websites to check"
            hint="Optional, separated by commas. The certificate is checked as well."
          >
            <input
              className="control"
              placeholder="example.com, example.com/health"
              disabled={busy}
              value={websites}
              onChange={(event) => setWebsites(event.target.value)}
            />
          </Field>
          <div className="rounded-lg bg-raised px-3 py-2.5">
            <p className="font-medium">This will happen on {server.address}</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted">
              <li>Two images are loaded and three files are written to ~/infrapilot-agent</li>
              <li>Two containers start: the agent, which only reads, and its guard for Docker</li>
              <li>Port 18470 opens on 127.0.0.1 of the server, not to the internet</li>
              {found.existing && <li>The agent that is already there loses its key and its stored data</li>}
            </ul>
          </div>
        </>
      )}
      <Failure error={error} />
      <Actions>
        <Button disabled={busy && found !== null} onClick={onClose}>
          Cancel
        </Button>
        <Button
          look="primary"
          busy={busy}
          disabled={!found}
          onClick={() =>
            run(async () => {
              await installAgent(server.id, { logs, websites, replace: found?.existing ?? false });
              onClose();
            })
          }
        >
          {busy ? step || 'Looking' : 'Install the agent'}
        </Button>
      </Actions>
    </Dialog>
  );
}

export type Change = 'update' | 'unmonitor' | 'forget';

const CHANGES = {
  update: {
    title: (name: string) => `Update the agent on ${name}`,
    text: 'The current version is sent to the server and the agent restarts. Its settings and its key stay.',
    button: 'Update',
    look: 'primary',
    act: updateAgent,
  },
  unmonitor: {
    title: (name: string) => `Stop monitoring ${name}`,
    text: 'The agent is deleted from the server with its key, settings, stored data and images. What the dashboard has collected stays, and so does the server in this list.',
    button: 'Remove the agent',
    look: 'danger',
    act: removeAgent,
  },
  forget: {
    title: (name: string) => `Remove ${name} from the list`,
    text: 'Nothing changes on the server itself. The commands recorded for it here are forgotten.',
    button: 'Remove from the list',
    look: 'danger',
    act: forgetServer,
  },
} as const;

export function ChangeDialog({
  server,
  change,
  onDone,
  onClose,
}: {
  server: Server;
  change: Change;
  onDone: () => void;
  onClose: () => void;
}) {
  const { title, text, button, look, act } = CHANGES[change];
  const { busy, error, run } = useWork();
  return (
    <Dialog title={title(server.name)} locked={busy} onClose={onClose}>
      <p>{text}</p>
      {change === 'forget' && server.monitored && (
        <Notice tone="warning" title="The agent keeps running there">
          It can no longer send anything. To delete it as well, cancel and choose “Stop monitoring” first.
        </Notice>
      )}
      <Failure error={error} />
      <Actions>
        <Button disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button
          look={look}
          busy={busy}
          onClick={() =>
            run(async () => {
              await act(server.id);
              onDone();
            })
          }
        >
          {button}
        </Button>
      </Actions>
    </Dialog>
  );
}

export function PasswordDialog({ onClose }: { onClose: () => void }) {
  const [password, setPassword] = useState('');
  const { busy, error, run } = useWork();
  return (
    <Dialog title="Sign in to the monitoring" locked={busy} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          run(async () => {
            if (!(await signIn(password))) throw new Error('The password was not accepted.');
            onClose();
          });
        }}
      >
        <Field label="Password" hint="You changed it in the dashboard. It is not stored here.">
          <input
            type="password"
            className="control"
            required
            autoComplete="off"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Field>
        <Failure error={error} />
        <Actions>
          <Button look="primary" type="submit" busy={busy}>
            Sign in
          </Button>
        </Actions>
      </form>
    </Dialog>
  );
}

/** The cross of the window was clicked while something still runs. */
export function ClosingDialog({
  monitoring,
  terminals,
  onClose,
}: {
  monitoring: boolean;
  terminals: number;
  onClose: () => void;
}) {
  return (
    <Dialog title="Close InfraPilot?" onClose={onClose}>
      {monitoring && (
        <p>
          Your servers are only watched while InfraPilot runs. In the background it stays in the notification
          area next to the clock.
        </p>
      )}
      {terminals > 0 && (
        <p>
          {terminals === 1 ? 'One terminal is open.' : `${terminals} terminals are open.`} Quitting closes
          them.
        </p>
      )}
      <Actions>
        <Button look="danger" onClick={() => void quit()}>
          Stop and quit
        </Button>
        <Button
          look="primary"
          onClick={() => {
            onClose();
            void hideWindow();
          }}
        >
          Keep running in the background
        </Button>
      </Actions>
    </Dialog>
  );
}
