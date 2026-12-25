'use client';

import { canManageRole, ROLES, type Role, type ServerSummary, type UserDto } from '@infrapilot/contracts';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import {
  Ago,
  Button,
  Card,
  Check,
  Dialog,
  Field,
  Form,
  PageHeader,
  Pending,
  Status,
  Tag,
} from '@/components/ui';
import { api, useApi, useMe, useSend } from '@/lib/api';

const ABOUT: Record<Role, string> = {
  viewer: 'Sees everything on their servers',
  operator: 'Also works on incidents, runs diagnostics and approves actions',
  admin: 'Also manages servers, rules and users, and reads the audit log',
  owner: 'Also manages admins',
};

export default function UsersPage() {
  const { data: users, error } = useApi<UserDto[]>('/users');
  const { data: servers } = useApi<ServerSummary[]>('/servers');
  const { data: me } = useMe();
  const [editing, setEditing] = useState<UserDto | 'new' | null>(null);
  const names = new Map(servers?.map((server) => [server.id, server.name]));
  return (
    <>
      <PageHeader title="Users">
        <Button look="primary" icon={Plus} onClick={() => setEditing('new')}>
          Add a user
        </Button>
      </PageHeader>
      <Card flush>
        {!users ? (
          <Pending error={error} />
        ) : (
          <table className="grid-table stack-table">
            <caption className="sr-only">Users</caption>
            <thead>
              <tr>
                <th scope="col">User</th>
                <th scope="col">Role</th>
                <th scope="col">Servers</th>
                <th scope="col">Last sign-in</th>
                <th scope="col">
                  <span className="sr-only">Edit</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {users.map((user) => (
                <tr key={user.id}>
                  <td>
                    <span className="font-medium break-words">{user.name}</span>{' '}
                    {user.id === me?.id && <Tag>you</Tag>}
                    <span className="block break-all text-muted">{user.email}</span>
                  </td>
                  <td data-label="Role">
                    <span className="capitalize">{user.role}</span>
                  </td>
                  <td data-label="Servers" className="max-w-72">
                    <span>
                      {user.allServers
                        ? 'All'
                        : user.serverIds.map((id) => names.get(id) ?? 'removed server').join(', ') || 'None'}
                    </span>
                  </td>
                  <td data-label="Last sign-in">
                    {user.disabled ? (
                      <Status tone="muted">Disabled</Status>
                    ) : user.lastLoginAt ? (
                      <Ago at={user.lastLoginAt} />
                    ) : (
                      'never'
                    )}
                  </td>
                  <td className="md:text-right">
                    {me && user.id !== me.id && canManageRole(me.role, user.role) && (
                      <Button look="quiet" onClick={() => setEditing(user)}>
                        Edit
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Dialog
        title={editing === 'new' ? 'Add a user' : 'Edit the user'}
        open={editing !== null}
        onClose={() => setEditing(null)}
      >
        {editing && me && (
          <UserForm
            user={editing === 'new' ? null : editing}
            roles={ROLES.filter((role) => canManageRole(me.role, role))}
            servers={servers ?? []}
            onClose={() => setEditing(null)}
          />
        )}
      </Dialog>
    </>
  );
}

function UserForm({
  user,
  roles,
  servers,
  onClose,
}: {
  user: UserDto | null;
  roles: Role[];
  servers: ServerSummary[];
  onClose: () => void;
}) {
  const [email, setEmail] = useState('');
  const [name, setName] = useState(user?.name ?? '');
  const [role, setRole] = useState<Role>(user?.role ?? 'viewer');
  const [password, setPassword] = useState('');
  const [allServers, setAll] = useState(user?.allServers ?? false);
  const [serverIds, setServers] = useState<string[]>(user?.serverIds ?? []);
  const [disabled, setDisabled] = useState(user?.disabled ?? false);
  const save = useSend(() => {
    const common = { name, role, allServers, serverIds: allServers ? [] : serverIds };
    return user
      ? api(`/users/${user.id}`, {
          method: 'PATCH',
          body: { ...common, disabled, ...(password ? { password } : {}) },
        })
      : api('/users', { method: 'POST', body: { ...common, email, password } });
  }, onClose);
  return (
    <Form
      submit="Save"
      busy={save.isPending}
      error={save.error}
      onSubmit={() => save.mutate()}
      onCancel={onClose}
    >
      {!user && (
        <Field label="Email">
          <input
            className="control"
            type="email"
            required
            autoComplete="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
      )}
      <Field label="Name">
        <input
          className="control"
          required
          maxLength={120}
          autoComplete="off"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field label="Role" hint={ABOUT[role]}>
        <select className="control capitalize" value={role} onChange={(e) => setRole(e.target.value as Role)}>
          {roles.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </Field>
      <fieldset>
        <legend className="mb-1 font-medium">Servers</legend>
        <Check
          label="All, also future ones"
          checked={allServers}
          onChange={(e) => setAll(e.target.checked)}
        />
        {!allServers &&
          servers.map(({ id, name: server }) => (
            <Check
              key={id}
              label={server}
              checked={serverIds.includes(id)}
              onChange={(e) =>
                setServers(e.target.checked ? [...serverIds, id] : serverIds.filter((other) => other !== id))
              }
            />
          ))}
      </fieldset>
      <Field
        label={user ? 'New password' : 'Password'}
        hint={
          user
            ? 'Leave empty to keep the current one. A new one signs the user out.'
            : 'At least 12 characters'
        }
      >
        <input
          className="control"
          type="password"
          autoComplete="new-password"
          minLength={12}
          required={!user}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      {user && (
        <Check
          label="Disabled: cannot sign in"
          checked={disabled}
          onChange={(e) => setDisabled(e.target.checked)}
        />
      )}
    </Form>
  );
}
