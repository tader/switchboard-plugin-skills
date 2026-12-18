import { randomUUID } from 'node:crypto';
import type {
  ConnectionViewDefinition,
  ViewContext,
  ViewValues,
  ViewSchema,
  ViewAction,
  ViewScreen,
  ViewCollection,
  ViewField,
  ViewCommand,
  ViewOutcome,
} from './types/api.d.ts';
import { Problem, links, missing, parseDocument } from './document.ts';
import { Library, hash, owner, everyone, type Summary, type Snapshot, type Args } from './store.ts';

import { keys, matrix, matrixArgs, permissions, proposed, selection } from './access.ts';
import { download, upload } from './copy.ts';

function schema(names: string, required = true): ViewSchema {
  const keys = names.split(' ').filter(Boolean);
  return {
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(keys.map((k) => [k, { type: 'string' }])),
    required: required ? keys : [],
  };
}
const go = (label: string, query: ViewValues = {}): ViewAction => ({ kind: 'navigate', label, query });
const submit = (label: string, command: string, args: ViewValues, fields: string[] = []): ViewAction => ({
  kind: 'submit',
  label,
  command,
  args,
  fields,
});
const stack = (...children: ViewScreen[]): ViewScreen => ({ kind: 'stack', children });
const text = (text: string): ViewScreen => ({ kind: 'text', text });
const notice = (text: string): ViewScreen => ({ kind: 'notice', tone: 'warning', text });
const field = (key: string, label: string, value = '', maxLength = 64): ViewField => ({
  type: 'text',
  key,
  label,
  value,
  maxLength,
});
const form = (title: string, fields: ViewField[], ...actions: ViewAction[]): ViewScreen => ({
  kind: 'form',
  title,
  key: 'editor',
  fields,
  actions,
});
const back = go('Library');
function page(q: Args, rows: ViewCollection['rows'], search = false): ViewCollection {
  const offset = Math.max(0, Number(q.offset) || 0),
    size = 30;
  return {
    kind: 'collection',
    rows: rows.slice(offset, offset + size),
    empty: 'No items',
    ...(search ? { search: { key: 'search', query: { ...q, offset: '0' } } } : {}),
    ...(offset ? { previous: { ...q, offset: String(offset - size) } } : {}),
    ...(offset + size < rows.length ? { next: { ...q, offset: String(offset + size) } } : {}),
  };
}
const clip = (s: string) => (s.length > 190 ? '…' + s.slice(-185) : s);
// One synchronous render can preview hundreds of affected descendants.
const clientLists = new WeakMap<ViewContext, ReturnType<NonNullable<ViewContext['clients']>>>();
function clients(ctx: ViewContext) {
  if (!clientLists.has(ctx)) clientLists.set(ctx, ctx.clients!());
  return clientLists.get(ctx)!;
}
const pathRows = (lib: Library) =>
  [...lib.folders.values()]
    .map((f) => ({ id: f.id, title: clip(lib.path(f.id)) }))
    .sort((a, b) => a.title.localeCompare(b.title));
function audience(lib: Library, ctx: ViewContext, id: string) {
  const labels = clients(ctx)
    .map((c) => ({ ...c, mode: lib.access(c.key, id).mode }))
    .filter((c) => c.mode);
  const shared = lib.access(everyone, id).mode;
  const lines = shared ? ['All clients · ' + permissions[shared]] : [];
  for (const c of labels) if (c.mode > shared) lines.push(c.label + ' · ' + permissions[c.mode]);
  return lines.length ? lines.join('\n') : 'Owner only';
}
function preview(lib: Library, ctx: ViewContext, folder: string, change: () => void) {
  const rows = pathRows(lib).filter((r) => lib.chain(r.id).some((f) => f.id === folder));
  const principals = [{ key: everyone, label: 'All clients' }, ...clients(ctx)];
  const modes = (id: string) => principals.map((c) => lib.access(c.key, id).mode);
  const before = rows.map((r) => modes(r.id));
  const savedFolders = new Map(lib.folders),
    savedRoles = structuredClone(lib.roles),
    savedGrants = structuredClone(lib.grants);
  try {
    change();
    const items: { label: string; value: string }[] = [];
    let affected = 0;
    for (const [i, r] of rows.entries()) {
      const after = modes(r.id);
      if (after.every((mode, j) => mode === before[i][j])) continue;
      affected++;
      if (items.length >= 50) continue;
      const changes = principals.flatMap((c, j) => {
        if (after[j] === before[i][j]) return [];
        if (j && after[j] === after[0] && before[i][j] === before[i][0]) return [];
        return [c.label + ' · ' + permissions[before[i][j]] + ' → ' + permissions[after[j]]];
      });
      const value =
        changes.slice(0, 20).join('\n') + (changes.length > 20 ? '\nAnd ' + (changes.length - 20) + ' more' : '');
      items.push({ label: r.title, value });
    }
    if (!affected) return text('Effective access stays the same.');
    return stack(
      { kind: 'properties', items },
      ...(affected > items.length
        ? [notice('Showing the first ' + items.length + ' of ' + affected + ' affected folders.')]
        : []),
    );
  } finally {
    lib.folders = savedFolders;
    lib.grants = savedGrants;
    lib.roles = savedRoles;
  }
}

function render(lib: Library, ctx: ViewContext, q: Args, enhanced: boolean): ViewScreen {
  const bar = (
    title: string | undefined,
    description: string | undefined,
    actions: ViewAction[],
    primary = false,
  ): ViewScreen =>
    enhanced
      ? { kind: 'toolbar', title, description, actions, primary }
      : stack(...(title ? [text(title)] : []), ...(description ? [text(description)] : []), ...actions);
  const { id, screen } = q,
    folder = q.folder || 'root',
    revision = lib.revision;
  if (!lib.folders.size)
    return bar(
      'Start a library',
      enhanced ? 'Create a private library or upload a library copy.' : 'Create a private library.',
      [submit('Initialize library', 'init', {}), ...(enhanced ? [submit('Upload copy', 'upload', { revision })] : [])],
      true,
    );
  const current = lib.folders.get(folder) ?? missing();
  const home = go('Back to folder', { folder });
  const here = text(lib.path(folder));
  const access = go('Access', { screen: 'access', folder });
  const roles = go('Manage roles', { screen: 'roles', folder });
  if (screen === 'transfer' && enhanced) {
    return stack(
      home,
      bar(
        'Library copy',
        'The JSON copy includes every folder and current skill, up to 16 MiB. History, deleted skills and access settings stay here.',
        [submit('Download copy', 'download', {}), submit('Upload copy', 'upload', { revision })],
      ),
      notice(
        'Uploading adds a new folder under the library root. Its contents inherit root access. Existing skills stay unchanged.',
      ),
      text('Root access\n' + audience(lib, ctx, 'root')),
    );
  }
  if (screen === 'roles') {
    const list = clients(ctx);
    const rows = [...lib.roles].map(([key, r]) => ({
      id: key,
      title: r.name,
      ...(enhanced ? { icon: 'group' as const } : {}),
      description:
        list
          .filter((c) => r.members.has(c.key))
          .map((c) => c.label)
          .join(', ') || 'No members',
      status: (lib.grants.get(key)?.size ?? 0) + (lib.grants.get(key)?.size === 1 ? ' folder grant' : ' folder grants'),
      query: { screen: 'members', folder, role: key },
    }));
    return stack(
      bar(
        'Roles',
        'A client can belong to several roles. Membership applies across this library.',
        [go('New role', { screen: 'role', folder }), access, home],
        true,
      ),
      { ...page(q, rows), empty: 'Create a role to give several clients the same access.' },
    );
  }
  const role = q.role || '';
  if (screen === 'role') {
    const group = role ? (lib.roles.get(role) ?? missing()) : undefined;
    return stack(
      roles,
      form(
        group ? 'Rename role' : 'New role',
        [field('name', 'Role name', group?.name)],
        submit(group ? 'Rename role' : 'Create role', 'role', { folder, role, revision }, ['name']),
      ),
    );
  }
  if (screen === 'access' || screen === 'members' || screen === 'review') {
    const group = role ? (lib.roles.get(role) ?? missing()) : undefined;
    const base = { screen: role ? 'members' : 'access', folder, role };
    const offset = q.offset || '0';
    if (screen === 'review') {
      const proposedChange = proposed(lib, ctx, q);
      const effect = preview(lib, ctx, role ? 'root' : folder, () => proposedChange.apply(true));
      return stack(
        bar(group ? 'Role · ' + group.name : clip(lib.path(folder)), 'Proposed changes', [
          go('Back to access', { ...base, offset }),
        ]),
        text(proposedChange.summary),
        bar('Effective access changes', undefined, []),
        effect,
        bar(undefined, undefined, [submit('Save access', 'apply', proposedChange.input)], true),
      );
    }
    const { form: editor, rows, previous, next } = matrix(lib, ctx, folder, role, offset, enhanced);
    const header = group
      ? bar(group.name, 'Membership affects every folder shared with this role.', [
          roles,
          access,
          go('Rename role', { screen: 'role', folder, role }),
          submit('Delete role', 'remove-role', { folder, role, revision }),
        ])
      : bar(
          clip(lib.path(folder)),
          'Grants cover this folder and all subfolders. The strongest grant wins. None removes only this row’s direct grant.',
          [home, roles],
        );
    const parts: ViewScreen[] = [header];
    if (group) {
      const grants = [...(lib.grants.get(role) ?? [])].map(([id, mode]) => lib.path(id) + ' · ' + permissions[mode]);
      parts.push(
        text(
          grants.length
            ? 'Shared folders\n' + grants.join('\n')
            : 'No folders shared yet. Assign this role in folder access.',
        ),
      );
    }
    parts.push(rows.length ? editor : text('Authorize an API token or MCP client for this connection to add members.'));
    if (previous || next)
      parts.push(
        bar(undefined, undefined, [
          ...(previous ? [go('Previous', { ...base, offset: previous })] : []),
          ...(next ? [go('Next', { ...base, offset: next })] : []),
        ]),
      );
    return stack(...parts);
  }
  if (screen === 'folder') {
    const parts: ViewScreen[] = [
      bar(clip(lib.path(folder)), undefined, [home, access]),
      text(audience(lib, ctx, folder)),
    ];
    if (current.parent)
      parts.push(
        form(
          'Rename folder',
          [field('name', 'Name', current.name)],
          submit('Rename', 'rename', { folder, revision }, ['name']),
        ),
        bar(undefined, undefined, [
          go('Move folder', { screen: 'move', folder }),
          submit('Delete empty folder', 'remove', { folder, revision }),
        ]),
      );
    else
      parts.push(
        notice('Purging removes all folders, grants and skill history. Type PURGE to continue.'),
        form(
          'Purge library',
          [field('phrase', 'Confirmation')],
          submit('Permanently purge', 'purge', { revision, stamp: purgeStamp(lib) }, ['phrase']),
        ),
      );
    return stack(...parts);
  }
  if (screen === 'add')
    return stack(
      home,
      here,
      text(audience(lib, ctx, folder)),
      form(
        'New folder',
        [field('name', 'Folder name')],
        submit('Create folder', 'add', { folder, revision }, ['name']),
      ),
    );
  if (screen === 'move') {
    const source = id ? lib.head(id).folderId : folder;
    const args = { folder: source, id: id || '' };
    if (!q.dest)
      return stack(
        back,
        text('Move ' + (id ? lib.head(id).name : lib.path(source)) + ' to'),
        page(
          q,
          pathRows(lib)
            .filter((r) => (id ? r.id !== source : !lib.chain(r.id).some((f) => f.id === source)))
            .map((r) => ({ ...r, query: { ...args, screen: 'move', dest: r.id } })),
        ),
      );
    const dest = q.dest;
    lib.chain(dest);
    const item = id ? lib.head(id) : undefined;
    const effect = item
      ? text('Before\n' + audience(lib, ctx, source) + '\nAfter\n' + audience(lib, ctx, dest))
      : preview(lib, ctx, source, () => lib.folders.set(source, { ...current, parent: dest }));
    return stack(
      home,
      notice('Move ' + (item?.name ?? lib.path(source)) + ' to ' + lib.path(dest) + '? Direct grants follow folders.'),
      effect,
      submit('Confirm move', 'move', { ...args, dest, revision, version: String(item?.version ?? 0) }),
    );
  }
  if (screen === 'deleted') {
    return stack(
      back,
      page(
        q,
        lib.rows<Summary>('SELECT * FROM skills WHERE deleted=1 ORDER BY updatedAt DESC').map((s) => ({
          id: s.id,
          title: s.name,
          description: lib.path(s.folderId),
          query: { screen: 'history', id: s.id },
        })),
      ),
    );
  }
  if (screen === 'history' || screen === 'compare') {
    const s = lib.head(id);
    const records = lib.rows<Omit<Snapshot, 'markdown'>>(
      'SELECT id,version,path,actor,time,action,message FROM versions WHERE id=? ORDER BY version DESC',
      id,
    );
    const labels = new Map(clients(ctx).map((c) => [c.key, c.label]));
    const vs = records.map((v) => ({
      id: String(v.version),
      title: 'v' + v.version + ' · ' + v.action,
      description:
        new Date(v.time).toISOString() +
        ' · ' +
        (v.actor === owner ? 'Owner' : (labels.get(v.actor) ?? 'Former client')) +
        ' · ' +
        v.message,
      query: { screen: 'compare', id, from: String(v.version), to: q.from ?? String(s.version) },
    }));
    const parts: ViewScreen[] = [
      s.deleted ? go('Deleted', { screen: 'deleted' }) : go('Back to skill', { id }),
      text(s.name + ' · v' + s.version),
    ];
    if (screen === 'history')
      return stack(...parts, text('Select a version to compare with the current one.'), page(q, vs));
    const past = lib.snapshot(id, Number(q.from)),
      other = lib.snapshot(id, Number(q.to));
    parts.push(text('v' + other.version + ' · ' + other.path + ' → v' + past.version + ' · ' + past.path), {
      kind: 'diff',
      before: other.markdown ?? '',
      after: past.markdown ?? '',
    });
    if (past.markdown && past.version !== s.version) {
      if (other.version !== s.version)
        parts.push(
          go('Review restore against current', { screen: 'compare', id, from: q.from, to: String(s.version) }),
        );
      else
        parts.push(
          text('Restore in ' + lib.path(s.folderId) + '\n' + audience(lib, ctx, s.folderId)),
          form(
            'Restore as v' + (s.version + 1),
            [field('name', 'Name', parseDocument(past.markdown).name)],
            submit('Restore version', 'restore', { id, from: q.from, revision: String(s.version), tree: revision }, [
              'name',
            ]),
          ),
        );
    }
    parts.push(text('Compare another version with v' + past.version), page(q, vs));
    return stack(...parts);
  }
  if (id || screen === 'new') {
    const s = id ? lib.head(id) : undefined;
    if (s?.deleted) missing();
    const f = s?.folderId ?? folder;
    const markdown = s
      ? lib.snapshot(id, s.version).markdown!
      : '---\nname: new-skill\ndescription: When to use this skill\n---\n\n';
    const raw = q.editor === 'raw';
    const fields: ViewField[] = [
      ...(raw
        ? []
        : [
            { ...field('name', 'Name (lowercase, use hyphens for spaces)', s?.name), required: true },
            { ...field('description', 'When to use this skill', s?.description, 1024), required: true },
          ]),
      {
        type: 'markdown',
        label: raw ? 'SKILL.md' : 'Instructions',
        key: 'markdown',
        value: raw ? markdown : s ? instructions(markdown) : '',
        required: true,
      },
      field('message', 'Change note', '', 200),
    ];
    const parts: ViewScreen[] = [
      bar(clip(lib.path(f) + (s ? ' · v' + s.version : '')), audience(lib, ctx, f), [
        go('Back to folder', { folder: f }),
        go('Access', { screen: 'access', folder: f }),
        go(raw ? 'Edit fields' : 'Edit SKILL.md', {
          folder: f,
          ...(id ? { id } : { screen: 'new' }),
          editor: raw ? 'fields' : 'raw',
        }),
      ]),
      {
        kind: 'form',
        key: 'skill',
        title: s?.name ?? 'New skill',
        fields,
        tools: [
          { kind: 'preview', field: 'markdown' },
          { kind: 'diff', field: 'markdown' },
        ],
        actions: [
          submit(
            s ? 'Save new version' : 'Create skill',
            raw ? 'save' : 'save-fields',
            { folder: f, id: id ?? '', revision: String(s?.version ?? 0), tree: revision },
            fields.map((field) => field.key),
          ),
        ],
      },
    ];
    if (s) {
      parts.push(
        text('Markdown link\n[related instructions](skill:' + id + ')'),
        bar(undefined, undefined, [
          go('History', { screen: 'history', id }),
          go('Move skill', { screen: 'move', folder: f, id }),
          submit('Delete skill', 'delete', { id, revision: String(s.version), tree: revision }),
        ]),
      );
      const refs = links(markdown);
      if (refs.length)
        parts.push(
          text('Linked skills'),
          page(
            q,
            refs.map((target) => {
              const item = lib.rows<Summary>('SELECT * FROM skills WHERE id=? AND deleted=0', target)[0];
              return {
                id: target,
                title: item?.name ?? 'Unavailable',
                description: item ? lib.path(item.folderId) : target,
                query: { id: item?.id ?? id },
              };
            }),
          ),
        );
    }
    return stack(...parts);
  }
  const search = q.search?.trim().toLowerCase();
  const folders = pathRows(lib)
    .filter((f) => (search ? f.title.toLowerCase().includes(search) : lib.folders.get(f.id)?.parent === folder))
    .map((f) => ({
      id: f.id,
      title: search ? f.title : lib.folders.get(f.id)!.name,
      ...(enhanced ? { icon: 'folder' as const } : {}),
      status: lib.access(everyone, f.id).mode ? 'All · ' + permissions[lib.access(everyone, f.id).mode] : 'Folder',
      query: { folder: f.id },
    }));
  const rows = lib
    .rows<Summary>('SELECT * FROM skills WHERE deleted=0 ORDER BY name,id')
    .filter((s) =>
      search ? (s.name + ' ' + s.description + ' ' + s.id).toLowerCase().includes(search) : s.folderId === folder,
    )
    .map((s) => ({
      id: s.id,
      title: s.name,
      description: (search ? lib.path(s.folderId) + ' · ' : '') + s.description,
      ...(enhanced ? { icon: 'file' as const } : {}),
      status: 'v' + s.version,
      query: { id: s.id },
    }));
  const shared = lib.access(everyone, folder).mode;
  const count = clients(ctx).filter((c) => lib.access(c.key, folder).mode > shared).length;
  const scope = shared
    ? 'All clients · ' + permissions[shared] + (count ? ' · ' + count + (count === 1 ? ' writer' : ' writers') : '')
    : count
      ? count + ' authorized ' + (count === 1 ? 'client' : 'clients')
      : 'Owner only';
  return stack(
    bar(
      clip(lib.path(folder)),
      scope,
      [
        go('New skill', { screen: 'new', folder }),
        go('New folder', { screen: 'add', folder }),
        access,
        go('Folder settings', { screen: 'folder', folder }),
        ...(current.parent ? [go('Up one folder', { folder: current.parent })] : []),
      ],
      true,
    ),
    { ...page(q, [...folders, ...rows], true), empty: 'This folder is empty. Add a skill or a folder to get started.' },
    bar('Library tools', undefined, [
      roles,
      go('Deleted', { screen: 'deleted' }),
      ...(enhanced ? [go('Import & export', { screen: 'transfer', folder })] : []),
    ]),
    ...(!enhanced ? [text('Update Switchboard for the access matrix and file transfers.')] : []),
  );
}
const instructions = (markdown: string) => markdown.split('\n').slice(4).join('\n');

function purgeStamp(lib: Library) {
  return hash(lib.rows('SELECT id,version FROM skills ORDER BY id'));
}
const messages: Record<string, string> = {
  invalid_copy: 'Choose a valid Skills library JSON file. No changes were made.',
  copy_depth: 'Imports support up to 256 folder levels.',
  copy_size: 'This library exceeds the 16 MiB file limit.',
  no_changes: 'Change at least one selection to review access.',
  invalid_role: 'Choose a unique role name of up to 64 characters. All clients is reserved.',
  invalid_document:
    'Use name and description in the front matter and include Markdown instructions. Names use lowercase letters, digits and single hyphens.',
  document_too_large: 'Keep SKILL.md within 32 KiB.',
  invalid_link: 'Use a skill link with a valid lowercase UUID.',
  name_taken: 'Choose another name. This folder already contains that name.',
  invalid_folder: 'Use a folder name of up to 64 characters without slashes.',
  folder_not_empty: 'Move the contents first, including any deleted skills.',
  invalid_move: 'Choose a destination outside this folder.',
  changed: 'The library changed. Reload and review your changes.',
  version_conflict: 'The skill changed. Reload and review the current version.',
  confirmation: 'Type PURGE to permanently delete the library.',
};

export function makeView(open: (key: string) => Library, enhanced: boolean): ConnectionViewDefinition {
  type Context = ViewContext & { intentId: string; file?: Uint8Array };
  const saved = (next: ViewValues = {}): ViewOutcome => ({ kind: 'saved', next });
  function command(
    keys: string,
    fn: (lib: Library, a: Args, ctx: Context) => ViewOutcome,
    confirm?: string,
  ): ViewCommand {
    return {
      inputSchema: schema(keys),
      ...(confirm ? { confirm: { title: confirm, accept: 'Confirm' } } : {}),
      async run(a, ctx) {
        ctx.checkAccess();
        const lib = open(ctx.binding.storageKey);
        try {
          return lib.transaction(ctx.checkAccess, () => {
            if ((a.tree ?? a.revision) !== undefined && (a.tree ?? a.revision) !== lib.revision)
              throw new Problem(409, 'changed');
            return fn(lib, a, ctx);
          });
        } catch (e) {
          if (!(e instanceof Problem)) throw e;
          if (e.message === 'version_conflict' && a.markdown && a.id && e.version) {
            const latest = lib.snapshot(String(a.id), e.version);
            if (latest.markdown && latest.folderId === a.folder) {
              const { name, description } = parseDocument(latest.markdown);
              return {
                kind: 'conflict',
                latest: {
                  revision: String(e.version),
                  values: Object.hasOwn(a, 'description')
                    ? {
                        name,
                        description,
                        markdown: instructions(latest.markdown),
                        message: '',
                      }
                    : { markdown: latest.markdown, message: '' },
                },
              };
            }
          }
          return {
            kind: 'invalid',
            errors: { form: messages[e.message] ?? 'This item is unavailable. Reload the library.' },
          };
        }
      },
    };
  }
  function save(lib: Library, a: Args, ctx: Context) {
    let header: string | undefined;
    if (a.id) {
      const current = lib.head(a.id);
      if (current.folderId !== a.folder) throw new Problem(409, 'changed');
      if (current.name === a.name && current.description === a.description && !current.deleted)
        header = lib.snapshot(a.id, current.version).markdown!.split('\n').slice(0, 4).join('\n');
    }
    if (Object.hasOwn(a, 'description')) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(a.name)) throw new Problem(422, 'invalid_document');
      header ??= '---\nname: ' + a.name + '\ndescription: ' + JSON.stringify(a.description.trim()) + '\n---';
    }
    const result = lib.write(owner, a.id ? 'updateSkill' : 'createSkill', {
      id: a.id,
      baseVersion: Number(a.revision),
      folderId: a.folder,
      markdown: header === undefined ? a.markdown : header + '\n' + a.markdown,
      message: a.message.slice(0, 200),
      requestId: ctx.intentId,
    });
    return saved({ id: result.id });
  }
  const review = command(matrixArgs + ' ' + keys.join(' '), (lib, a, ctx) => {
    const { input } = selection(lib, ctx, a, a);
    return { kind: enhanced ? 'review' : 'saved', next: { screen: 'review', ...input } };
  });
  review.inputSchema.required = matrixArgs.split(' ');
  const transfers: Record<string, ViewCommand> = enhanced
    ? {
        download: command('', (lib) => download(lib)),
        upload: {
          ...command(
            'revision',
            (lib, _a, ctx) => saved({ folder: upload(lib, ctx.file) }),
            'Import a copy with inherited root access?',
          ),
          upload: true,
        },
      }
    : {};
  return {
    id: 'library',
    title: 'Skills',
    version: 1,
    querySchema: schema('id folder role screen offset search from to dest choices stamp revision editor', false),
    async render(q, ctx) {
      ctx.checkAccess();
      const lib = open(ctx.binding.storageKey);
      try {
        return lib.transaction(ctx.checkAccess, () => render(lib, ctx, q, enhanced));
      } catch (e) {
        if (e instanceof Problem) return stack(notice('This item is no longer available.'), back);
        throw e;
      }
    },
    commands: {
      init: command('', (lib) => {
        lib.folder('root', null, 'Library');
        return saved();
      }),
      add: command('folder name revision', (lib, a) => {
        const folder = randomUUID();
        lib.folder(folder, a.folder, a.name);
        return saved({ folder });
      }),
      rename: command('folder name revision', (lib, a) => {
        const f = lib.folders.get(a.folder) ?? missing();
        lib.folder(f.id, f.parent, a.name);
        return saved({ folder: f.id });
      }),
      remove: command(
        'folder revision',
        (lib, a) => {
          const folder = lib.folders.get(a.folder)?.parent ?? missing();
          lib.removeFolder(a.folder);
          return saved({ folder });
        },
        'Delete this empty folder and its grants?',
      ),
      ...transfers,
      review,
      apply: command(
        matrixArgs + ' choices',
        (lib, a, ctx) => {
          proposed(lib, ctx, a).apply(false);
          return saved({ screen: a.role ? 'members' : 'access', folder: a.folder, role: a.role, offset: a.offset });
        },
        'Apply these permissions to all affected folders?',
      ),
      role: command('folder role name revision', (lib, a) => {
        lib.chain(a.folder);
        const role = lib.saveRole(a.role, a.name);
        return saved({ screen: 'members', folder: a.folder, role });
      }),
      'remove-role': command(
        'folder role revision',
        (lib, a) => {
          lib.chain(a.folder);
          lib.removeRole(a.role);
          return saved({ screen: 'roles', folder: a.folder });
        },
        'Delete this role and all its folder grants?',
      ),
      move: command(
        'folder id version dest revision',
        (lib, a, ctx) => {
          if (a.id) {
            const s = lib.head(a.id);
            if (s.folderId !== a.folder || s.deleted) missing();
            lib.write(owner, 'updateSkill', {
              id: a.id,
              baseVersion: Number(a.version),
              folderId: a.dest,
              markdown: lib.snapshot(a.id, s.version).markdown,
              message: 'Moved',
              requestId: ctx.intentId,
            });
            return saved({ id: a.id });
          }
          const f = lib.folders.get(a.folder) ?? missing();
          lib.folder(f.id, a.dest, f.name);
          return saved({ folder: f.id });
        },
        'Move and apply the destination permissions?',
      ),
      save: command('id folder revision tree markdown message', save),
      'save-fields': command('id folder revision tree markdown message name description', save),
      delete: command(
        'id revision tree',
        (lib, a, ctx) => {
          const result = lib.write(owner, 'deleteSkill', {
            id: a.id,
            baseVersion: Number(a.revision),
            requestId: ctx.intentId,
          });
          return saved({ folder: result.folderId });
        },
        'Delete this skill? Links will stop resolving until it is restored.',
      ),
      restore: command(
        'id from revision tree name',
        (lib, a, ctx) => {
          const source = lib.snapshot(a.id, Number(a.from)).markdown ?? missing();
          if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(a.name)) throw new Problem(422, 'invalid_document');
          const markdown =
            parseDocument(source).name === a.name ? source : source.replace(/^name: .+$/m, 'name: ' + a.name);
          lib.write(owner, 'restore', {
            id: a.id,
            from: a.from,
            markdown,
            baseVersion: Number(a.revision),
            requestId: ctx.intentId,
          });
          return saved({ id: a.id });
        },
        'Publish this version as a new revision?',
      ),
      purge: command(
        'revision stamp phrase',
        (lib, a) => {
          if (a.phrase !== 'PURGE') throw new Problem(422, 'confirmation');
          if (a.stamp !== purgeStamp(lib)) throw new Problem(409, 'changed');
          lib.touchPolicy();
          lib.db.exec(
            'DELETE FROM receipts;DELETE FROM skills;DELETE FROM changes;DELETE FROM roles;DELETE FROM folders;',
          );
          return saved();
        },
        'Permanently delete all folders, skills, history and permissions?',
      ),
    },
  };
}
