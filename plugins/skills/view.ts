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
import { Library, hash, owner, modes, type Summary, type Snapshot, type Args } from './store.ts';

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
  return labels.length ? labels.map((c) => c.label + ' · ' + modes[c.mode]).join('\n') : 'Owner only';
}
function preview(lib: Library, ctx: ViewContext, folder: string, change: () => void) {
  const rows = pathRows(lib).filter((r) => lib.chain(r.id).some((f) => f.id === folder));
  const before = rows.map((r) => audience(lib, ctx, r.id));
  const savedFolders = new Map(lib.folders),
    savedGrants = structuredClone(lib.grants);
  try {
    change();
    const lines = rows.flatMap((r, i) => {
      const after = audience(lib, ctx, r.id);
      return after === before[i] ? [] : [r.title + '\nBefore\n' + before[i] + '\nAfter\n' + after];
    });
    return text(lines.join('\n\n') || 'Effective access stays the same.');
  } finally {
    lib.folders = savedFolders;
    lib.grants = savedGrants;
  }
}

function render(lib: Library, ctx: ViewContext, q: Args): ViewScreen {
  const { id, client, screen } = q,
    folder = q.folder || 'root',
    revision = lib.revision;
  if (!lib.folders.size)
    return stack(text('Create a private root folder to start your library.'), submit('Initialize library', 'init', {}));
  const current = lib.folders.get(folder) ?? missing();
  const home = go('Back to folder', { folder });
  const here = text(lib.path(folder));
  if (screen === 'clients') {
    return stack(
      back,
      text('Select a token or MCP authorization. New clients start without folder access.'),
      page(
        q,
        clients(ctx).map((c) => ({
          id: c.key,
          title: c.label,
          description: 'Direct grants · ' + (lib.grants.get(c.key)?.size ?? 0),
          query: { screen: 'grants', client: c.key },
        })),
      ),
    );
  }
  if (screen === 'grants' || screen === 'access') {
    const label = clients(ctx).find((c) => c.key === client)?.label ?? missing();
    const direct = lib.grants.get(client) ?? new Map<string, number>();
    const summary = (id: string) => {
      const { mode, source } = lib.access(client, id);
      return (
        'Direct grant · ' +
        (modes[direct.get(id) ?? 0] === 'Hidden' ? 'None' : modes[direct.get(id)!]) +
        '  /  Effective · ' +
        modes[mode] +
        (source ? ' via ' + source : '')
      );
    };
    if (screen === 'grants')
      return stack(
        go('Clients', { screen: 'clients' }),
        text(label),
        page(
          q,
          pathRows(lib).map((r) => ({
            ...r,
            description: summary(r.id),
            query: { screen: 'access', client, folder: r.id },
          })),
        ),
      );
    const base = { screen, folder, client };
    const actions = [0, 1, 2].map((n) =>
      go(['Remove direct grant', 'Grant read', 'Grant edit'][n], { ...base, mode: String(n) }),
    );
    const parts: ViewScreen[] = [
      go('All folders', { screen: 'grants', client }),
      text(label),
      here,
      text(summary(folder)),
      notice(
        'The strongest grant applies to this folder and every current and future subfolder. Removing a grant leaves inherited access and separate child grants in place.',
      ),
      ...actions,
    ];
    if (q.mode !== undefined) {
      if (!['0', '1', '2'].includes(q.mode)) missing();
      const effect = preview(lib, ctx, folder, () => {
        const copy = new Map(direct);
        copy.set(folder, Number(q.mode));
        lib.grants.set(client, copy);
      });
      parts.push(
        text('Proposed direct grant · ' + ['None', 'Read', 'Edit'][Number(q.mode)]),
        effect,
        submit('Save access', 'grant', { client, folder, mode: q.mode, revision }),
      );
    }
    return stack(...parts);
  }
  if (screen === 'folder') {
    const parts: ViewScreen[] = [home, here, text(audience(lib, ctx, folder))];
    if (current.parent)
      parts.push(
        form(
          'Rename folder',
          [field('name', 'Name', current.name)],
          submit('Rename', 'rename', { folder, revision }, ['name']),
        ),
        go('Move folder', { screen: 'move', folder }),
        submit('Delete empty folder', 'remove', { folder, revision }),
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
    const parts: ViewScreen[] = [
      go('Back to folder', { folder: f }),
      text(lib.path(f) + (s ? ' · v' + s.version : '')),
      text(audience(lib, ctx, f)),
      {
        kind: 'form',
        key: 'skill',
        title: s?.name ?? 'New skill',
        fields: [
          { type: 'markdown', label: 'SKILL.md', key: 'markdown', value: markdown, required: true },
          field('message', 'Change note', '', 200),
        ],
        tools: [
          { kind: 'preview', field: 'markdown' },
          { kind: 'diff', field: 'markdown' },
        ],
        actions: [
          submit(
            s ? 'Save new version' : 'Create skill',
            'save',
            { folder: f, id: id ?? '', revision: String(s?.version ?? 0), tree: revision },
            ['markdown', 'message'],
          ),
        ],
      },
    ];
    if (s) {
      parts.push(
        text('Markdown link\n[related instructions](skill:' + id + ')'),
        go('History', { screen: 'history', id }),
        go('Move skill', { screen: 'move', folder: f, id }),
        submit('Delete skill', 'delete', { id, revision: String(s.version), tree: revision }),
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
      status: 'Folder',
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
      status: 'v' + s.version,
      query: { id: s.id },
    }));
  return stack(here, ...(current.parent ? [go('Up one folder', { folder: current.parent })] : []), {
    kind: 'split',
    list: page(q, [...folders, ...rows], true),
    detail: stack(
      go('New skill', { screen: 'new', folder }),
      go('New folder', { screen: 'add', folder }),
      go('Folder settings', { screen: 'folder', folder }),
      go('Access', { screen: 'clients' }),
      go('Deleted', { screen: 'deleted' }),
      text(audience(lib, ctx, folder)),
    ),
  });
}
function purgeStamp(lib: Library) {
  return hash(lib.rows('SELECT id,version FROM skills ORDER BY id'));
}
const messages: Record<string, string> = {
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

export function makeView(open: (key: string) => Library): ConnectionViewDefinition {
  type Context = ViewContext & { intentId: string };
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
            if (latest.markdown && latest.folderId === a.folder)
              return {
                kind: 'conflict',
                latest: { revision: String(e.version), values: { markdown: latest.markdown, message: '' } },
              };
          }
          return {
            kind: 'invalid',
            errors: { form: messages[e.message] ?? 'This item is unavailable. Reload the library.' },
          };
        }
      },
    };
  }
  return {
    id: 'library',
    title: 'Skills',
    version: 1,
    querySchema: schema('id folder client mode screen offset search from to dest', false),
    async render(q, ctx) {
      ctx.checkAccess();
      const lib = open(ctx.binding.storageKey);
      try {
        return lib.transaction(ctx.checkAccess, () => render(lib, ctx, q));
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
      grant: command(
        'client folder mode revision',
        (lib, a, ctx) => {
          if (!ctx.clients!().some((c) => c.key === a.client)) missing();
          lib.changeGrant(a.client, a.folder, Number(a.mode));
          return saved({ screen: 'grants', client: a.client });
        },
        'Apply recursive access to this folder and its descendants?',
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
      save: command('id folder revision tree markdown message', (lib, a, ctx) => {
        if (a.id) {
          const current = lib.head(a.id);
          if (current.folderId !== a.folder) throw new Problem(409, 'changed');
        }
        const result = lib.write(owner, a.id ? 'updateSkill' : 'createSkill', {
          id: a.id,
          baseVersion: Number(a.revision),
          folderId: a.folder,
          markdown: a.markdown,
          message: a.message.slice(0, 200),
          requestId: ctx.intentId,
        });
        return saved({ id: result.id });
      }),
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
          lib.db.exec('DELETE FROM receipts;DELETE FROM skills;DELETE FROM changes;DELETE FROM folders;');
          return saved();
        },
        'Permanently delete all folders, skills, history and permissions?',
      ),
    },
  };
}
