import type { ViewField, ViewForm, ViewValues } from './types/api.d.ts';
import { missing, Problem } from './document.ts';
import { everyone, hash, Library, type Args } from './store.ts';

export const permissions = ['None', 'Read', 'Write'];
export const filters = ['roles', 'clients', 'both'];
const size = 30;
export const keys = Array.from({ length: size }, (_, i) => 'row' + i);

type Row = { key: string; label: string; description: string; current: number; status: string };
function subjects(lib: Library, folder: string, show: string) {
  if (!filters.includes(show)) missing();
  const rows: Row[] = [];
  function add(key: string, label: string, hint: string) {
    const current = lib.grants.get(key)?.get(folder) ?? 0;
    const { mode, source } = lib.access(key, folder);
    const via = mode > current ? 'Via ' + source : '';
    const description = via && hint.startsWith('Client') ? via : [hint, via].filter(Boolean).join(' · ');
    rows.push({
      key,
      label,
      description: description.length > 190 ? description.slice(0, 186) + '…' : description,
      current,
      status: permissions[mode],
    });
  }
  if (show !== 'clients') {
    const counts = new Map<string, number>();
    for (const client of lib.clients) {
      if (client.roleKey) counts.set(client.roleKey, (counts.get(client.roleKey) ?? 0) + 1);
    }
    for (const [key, name] of lib.roles) {
      const count = counts.get(key) ?? 0;
      add(key, name, 'Role · ' + count + (count === 1 ? ' client' : ' clients'));
    }
  }
  if (show !== 'roles') {
    add(everyone, 'All clients', 'Current and future clients of this connection');
    for (const c of lib.clients) {
      const role = c.roleKey && lib.roles.get(c.roleKey);
      add(c.key, c.label, role ? 'Client · ' + role : 'Client');
    }
  }
  return rows;
}

export function matrix(lib: Library, folder: string, show: string, offset: string, enhanced: boolean) {
  const all = subjects(lib, folder, show);
  const start = Number(offset);
  if (!Number.isSafeInteger(start) || start < 0 || start % size || (start && start >= all.length)) missing();
  const rows = all.slice(start, start + size);
  const options = permissions.map((label, i) => ({ label, value: String(i) }));
  // Include hidden clients and other pages so a changed membership invalidates the preview.
  const args = { folder, show, offset, revision: lib.revision, stamp: hash([show, offset, rows, lib.clients]) };
  const fields: ViewField[] = rows.map((r, i) => ({
    type: 'select',
    key: keys[i],
    label: enhanced ? r.label : (r.label + ' · Current ' + r.status).slice(0, 200),
    ...(enhanced && r.description ? { description: r.description } : {}),
    ...(enhanced && r.status ? { status: r.status } : {}),
    options,
    value: String(r.current),
  }));
  const form: ViewForm = {
    kind: 'form',
    key: 'access',
    title: 'Folder access',
    ...(enhanced ? { matrix: { subject: 'Grant to', status: 'Effective now' } } : {}),
    fields,
    actions: [{ kind: 'submit', command: 'review', label: 'Review changes', args, fields: fields.map((f) => f.key) }],
  };
  return {
    form,
    rows,
    args,
    previous: start ? String(start - size) : '',
    next: start + size < all.length ? String(start + size) : '',
  };
}

export const matrixArgs = 'folder show offset revision stamp';
export function selection(lib: Library, a: Args, values: Args) {
  lib.chain(a.folder);
  const { rows, args } = matrix(lib, a.folder, a.show, a.offset, true);
  if (args.stamp !== a.stamp || args.revision !== a.revision) throw new Problem(409, 'changed');
  const changes = rows.flatMap((row, i) => {
    const value = values[keys[i]];
    const mode = Number(value);
    if (typeof value !== 'string' || String(mode) !== value || !Number.isInteger(mode) || !permissions[mode]) missing();
    return mode === row.current ? [] : [{ row, mode }];
  });
  if (!changes.length) throw new Problem(422, 'no_changes');
  const input: ViewValues = { ...args, choices: JSON.stringify(rows.map((_, i) => values[keys[i]])) };
  return {
    input,
    summary: changes
      .map(
        ({ row, mode }) =>
          (lib.roles.has(row.key) ? 'Role · ' : '') +
          row.label +
          ' · ' +
          permissions[row.current] +
          ' → ' +
          permissions[mode],
      )
      .join('\n'),
    apply(preview: boolean) {
      for (const { row, mode } of changes) {
        if (preview) {
          const grants = new Map(lib.grants.get(row.key));
          if (mode) grants.set(a.folder, mode);
          else grants.delete(a.folder);
          lib.grants.set(row.key, grants);
        } else lib.changeGrant(row.key, a.folder, mode);
      }
    },
  };
}

export function proposed(lib: Library, a: Args) {
  let choices;
  try {
    choices = JSON.parse(a.choices);
  } catch {
    missing();
  }
  if (!Array.isArray(choices) || choices.length > size) missing();
  return selection(lib, a, Object.fromEntries(choices.map((v, i) => [keys[i], v])));
}
