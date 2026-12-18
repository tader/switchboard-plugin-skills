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

import { filters, keys, matrix, matrixArgs, permissions, proposed, selection } from './access.ts';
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
function principals(lib: Library) {
  return [...[...lib.roles].map(([key, name]) => ({ key, label: 'Role · ' + name })), ...lib.clients];
}
const pathRows = (lib: Library) =>
  [...lib.folders.values()]
    .map((f) => ({ id: f.id, title: clip(lib.path(f.id)) }))
    .sort((a, b) => a.title.localeCompare(b.title));
function audience(lib: Library, id: string) {
  const labels = principals(lib)
    .map((c) => ({ ...c, mode: lib.access(c.key, id).mode }))
    .filter((c) => c.mode);
  const shared = lib.access(everyone, id).mode;
  const lines = shared ? ['All clients · ' + permissions[shared]] : [];
  for (const c of labels) if (c.mode > shared) lines.push(c.label + ' · ' + permissions[c.mode]);
  return lines.length ? lines.join('\n') : 'Owner only';
}
function preview(lib: Library, folder: string, change: () => void) {
  const rows = pathRows(lib).filter((r) => lib.chain(r.id).some((f) => f.id === folder));
  const subjects = [{ key: everyone, label: 'All clients' }, ...principals(lib)];
  const modes = (id: string) => subjects.map((c) => lib.access(c.key, id).mode);
  const before = rows.map((r) => modes(r.id));
  const savedFolders = new Map(lib.folders),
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
      const changes = subjects.flatMap((c, j) => {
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
  }
}

function render(lib: Library, ctx: ViewContext, q: Args, enhanced: boolean, selectors: boolean): ViewScreen {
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
      text('Root access\n' + audience(lib, 'root')),
    );
  }
  if (screen === 'access' || screen === 'review') {
    const show = q.show ?? 'both';
    const base = { screen: 'access', folder, show };
    const offset = q.offset || '0';
    if (screen === 'review') {
      const proposedChange = proposed(lib, q);
      const effect = preview(lib, folder, () => proposedChange.apply(true));
      return stack(
        bar(clip(lib.path(folder)), 'Proposed changes', [go('Back to access', { ...base, offset })]),
        text(proposedChange.summary),
        bar('Effective access changes', undefined, []),
        effect,
        bar(undefined, undefined, [submit('Save access', 'apply', proposedChange.input)], true),
      );
    }
    const { form: editor, rows, previous, next } = matrix(lib, folder, show, offset, enhanced);
    const header = bar(
      clip(lib.path(folder)),
      'Grants cover this folder and all subfolders. The strongest grant wins. None removes only this row’s direct grant.',
      [home],
    );
    const parts: ViewScreen[] = [header];
    if (ctx.clientRoles) {
      const options = filters.map((value) => ({
        label: value[0].toUpperCase() + value.slice(1),
        query: { ...base, show: value },
      }));
      if (selectors && header.kind === 'toolbar') {
        header.selector = { label: 'Show', selected: filters.indexOf(show), options };
      } else {
        parts.push(
          bar(
            'Showing ' + show,
            undefined,
            options.map((o) => go(o.label, o.query)),
          ),
        );
      }
    } else {
      parts.push(notice('Update Switchboard to use client roles. Individual grants are still available.'));
    }
    parts.push(
      rows.length ? editor : text('No roles include this connection. Add it to a role in API tokens → Client roles.'),
    );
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
    const parts: ViewScreen[] = [bar(clip(lib.path(folder)), undefined, [home, access]), text(audience(lib, folder))];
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
      text(audience(lib, folder)),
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
      ? text('Before\n' + audience(lib, source) + '\nAfter\n' + audience(lib, dest))
      : preview(lib, source, () => lib.folders.set(source, { ...current, parent: dest }));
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
    const labels = new Map(lib.clients.map((c) => [c.key, c.label]));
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
          text('Restore in ' + lib.path(s.folderId) + '\n' + audience(lib, s.folderId)),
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
      bar(clip(lib.path(f) + (s ? ' · v' + s.version : '')), audience(lib, f), [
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
  const roleCount = [...lib.roles.keys()].filter((key) => lib.access(key, folder).mode > shared).length;
  const count = lib.clients.filter((c) => lib.access(c.key, folder).mode > shared).length;
  const scope = shared
    ? 'All clients · ' + permissions[shared] + (count ? ' · ' + count + (count === 1 ? ' writer' : ' writers') : '')
    : count
      ? count + ' authorized ' + (count === 1 ? 'client' : 'clients')
      : roleCount
        ? roleCount + (roleCount === 1 ? ' authorized role' : ' authorized roles')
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

export function makeView(
  open: (key: string) => Library,
  enhanced: boolean,
  selectors: boolean,
): ConnectionViewDefinition {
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
          return lib.transaction(
            ctx.checkAccess,
            () => {
              if ((a.tree ?? a.revision) !== undefined && (a.tree ?? a.revision) !== lib.revision)
                throw new Problem(409, 'changed');
              return fn(lib, a, ctx);
            },
            ctx,
          );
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
  const review = command(matrixArgs + ' ' + keys.join(' '), (lib, a) => {
    const { input } = selection(lib, a, a);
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
    querySchema: schema('id folder show screen offset search from to dest choices stamp revision editor', false),
    async render(q, ctx) {
      ctx.checkAccess();
      const lib = open(ctx.binding.storageKey);
      try {
        return lib.transaction(ctx.checkAccess, () => render(lib, ctx, q, enhanced, selectors), ctx);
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
        (lib, a) => {
          proposed(lib, a).apply(false);
          return saved({ screen: 'access', folder: a.folder, show: a.show, offset: a.offset });
        },
        'Apply these permissions to all affected folders?',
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
          lib.db.exec('DELETE FROM receipts;DELETE FROM skills;DELETE FROM changes;DELETE FROM folders;');
          return saved();
        },
        'Permanently delete all folders, skills, history and permissions?',
      ),
    },
  };
}
