import type { ViewContext, ViewField, ViewForm, ViewValues } from './types/api.d.ts';
import { missing, Problem } from './document.ts';
import { everyone, hash, Library, type Args } from './store.ts';

export const permissions = ['None', 'Read', 'Write'];
const membership = ['Excluded', 'Member'];
const size = 30;
export const keys = Array.from({ length: size }, (_, i) => 'row' + i);

type Row = { key: string; label: string; description: string; current: number; status: string };
function subjects(lib: Library, ctx: ViewContext, folder: string, role: string) {
  const clients = ctx.clients!();
  if (role) {
    const group = lib.roles.get(role) ?? missing();
    return clients.map((c) => ({ ...c, description: '', current: Number(group.members.has(c.key)), status: '' }));
  }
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
  add(everyone, 'All clients', 'Current and future clients of this connection');
  for (const [key, r] of lib.roles) {
    const count = clients.filter((c) => r.members.has(c.key)).length;
    add(key, r.name, 'Role · ' + count + (count === 1 ? ' member' : ' members'));
  }
  for (const c of clients) {
    const roles = [...lib.roles.values()].filter((r) => r.members.has(c.key)).map((r) => r.name);
    add(c.key, c.label, roles.length ? 'Client · ' + roles.join(', ') : 'Client');
  }
  return rows;
}

export function matrix(
  lib: Library,
  ctx: ViewContext,
  folder: string,
  role: string,
  offset: string,
  enhanced: boolean,
) {
  const all = subjects(lib, ctx, folder, role);
  const start = Number(offset);
  if (!Number.isSafeInteger(start) || start < 0 || start % size || (start && start >= all.length)) missing();
  const rows = all.slice(start, start + size);
  const labels = role ? membership : permissions;
  const options = labels.map((label, i) => ({ label, value: String(i) }));
  const args = { folder, role, offset, revision: lib.revision, stamp: hash(rows) };
  const fields: ViewField[] = rows.map((r, i) => ({
    type: 'select',
    key: keys[i],
    label: enhanced || role ? r.label : (r.label + ' · Current ' + r.status).slice(0, 200),
    ...(enhanced && r.description ? { description: r.description } : {}),
    ...(enhanced && r.status ? { status: r.status } : {}),
    options,
    value: String(r.current),
  }));
  const form: ViewForm = {
    kind: 'form',
    key: 'access',
    title: role ? 'Role members' : 'Folder access',
    ...(enhanced ? { matrix: role ? { subject: 'Client' } : { subject: 'Grant to', status: 'Effective now' } } : {}),
    fields,
    actions: [{ kind: 'submit', command: 'review', label: 'Review changes', args, fields: fields.map((f) => f.key) }],
  };
  return {
    form,
    rows,
    labels,
    args,
    previous: start ? String(start - size) : '',
    next: start + size < all.length ? String(start + size) : '',
  };
}

export const matrixArgs = 'folder role offset revision stamp';
export function selection(lib: Library, ctx: ViewContext, a: Args, values: Args) {
  lib.chain(a.folder);
  const { rows, labels, args } = matrix(lib, ctx, a.folder, a.role, a.offset, true);
  if (args.stamp !== a.stamp || args.revision !== a.revision) throw new Problem(409, 'changed');
  const changes = rows.flatMap((row, i) => {
    const value = values[keys[i]];
    const mode = Number(value);
    if (typeof value !== 'string' || String(mode) !== value || !Number.isInteger(mode) || !labels[mode]) missing();
    return mode === row.current ? [] : [{ row, mode }];
  });
  if (!changes.length) throw new Problem(422, 'no_changes');
  const input: ViewValues = { ...args, choices: JSON.stringify(rows.map((_, i) => values[keys[i]])) };
  return {
    input,
    summary: changes.map(({ row, mode }) => row.label + ' · ' + labels[row.current] + ' → ' + labels[mode]).join('\n'),
    apply(preview: boolean) {
      for (const { row, mode } of changes) {
        if (a.role) {
          if (preview) {
            const members = lib.roles.get(a.role)!.members;
            if (mode) members.add(row.key);
            else members.delete(row.key);
          } else lib.member(a.role, row.key, Boolean(mode));
        } else if (preview) {
          const grants = new Map(lib.grants.get(row.key));
          if (mode) grants.set(a.folder, mode);
          else grants.delete(a.folder);
          lib.grants.set(row.key, grants);
        } else lib.changeGrant(row.key, a.folder, mode);
      }
    },
  };
}

export function proposed(lib: Library, ctx: ViewContext, a: Args) {
  let choices;
  try {
    choices = JSON.parse(a.choices);
  } catch {
    missing();
  }
  if (!Array.isArray(choices) || choices.length > size) missing();
  return selection(lib, ctx, a, Object.fromEntries(choices.map((v, i) => [keys[i], v])));
}
