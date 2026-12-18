import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import setup from '../plugins/skills/index.ts';
import { hash, Library } from '../plugins/skills/store.ts';
import { links, parseDocument } from '../plugins/skills/document.ts';

const body = (name: string, text = 'A short instruction.') =>
  '---\nname: ' + name + '\ndescription: When preparing a review.\n---\n' + text;
const requestId = () => crypto.randomUUID();
const x = hash('x'),
  y = hash('y'),
  binding = hash('library');
const clients = () => [
  { key: x, label: 'Client X' },
  { key: y, label: 'Client Y' },
];
const checkAccess = () => {};
function fixture(t: any, enhanced = true) {
  const dataDir = mkdtempSync(join(tmpdir(), 'instruction-test-'));
  const launch = () =>
    setup({
      dataDir,
      manifest: { id: 'skills' },
      capabilities: { localOperations: 1, connectionViews: 1, viewControls: enhanced ? 1 : undefined },
    } as any);
  let plugin = launch();
  const store = new Library(dataDir, binding);
  t.after(() => {
    store.db.close();
    plugin.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const tx = (fn: () => void) => store.transaction(checkAccess, fn);
  tx(() => store.folder('root', null, 'Library'));
  tx(() => {
    store.folder('customers', 'root', 'Customers');
    store.folder('company', 'root', 'Company');
  });
  tx(() => {
    store.folder('x', 'customers', 'X');
    store.folder('y', 'customers', 'Y');
    store.folder('eng', 'company', 'Engineering');
  });
  tx(() => {
    store.folder('nested', 'x', 'Operations');
    store.changeGrant(x, 'company', 1);
    store.changeGrant(y, 'company', 1);
    store.changeGrant(x, 'x', 2);
    store.changeGrant(y, 'y', 2);
  });
  const call = async (op: string, a: any, actor = x, key = binding) => {
    const impl = plugin.services[0].localOperations.find((o) => o.id === op)!;
    return (await impl.run(a, {
      storageKey: key,
      callerKey: actor,
      signal: AbortSignal.timeout(10000),
      checkAccess,
    })) as any;
  };
  const create = async (folderId: string, name: string, actor = x) =>
    (await call('createSkill', { folderId, markdown: body(name), requestId: requestId() }, actor)).data;
  const ctx = { binding: { storageKey: binding }, clients, checkAccess, signal: AbortSignal.timeout(30000) };
  const render = async (q: any) => (await plugin.services[0].views[0].render(q, ctx as any)) as any;
  const command = async (key: string, input: any, file?: Uint8Array) =>
    (await plugin.services[0].views[0].commands[key].run(input, { ...ctx, intentId: requestId(), file } as any)) as any;
  async function review(folder: string, edits: Record<string, number>, role = '') {
    const screen = await render({ screen: role ? 'members' : 'access', folder, role });
    const editor = screen.children.find((c: any) => c.kind === 'form');
    const input = { ...editor.actions[0].args };
    for (const f of editor.fields) input[f.key] = String(edits[f.label] ?? f.value);
    const result = await command('review', input);
    assert.equal(result.kind, 'review');
    const preview = await render(result.next);
    return { preview, args: preview.children.at(-1).actions[0].args };
  }
  return {
    review,
    tx,
    store,
    call,
    create,
    render,
    command,
    restart: () => {
      plugin.dispose();
      plugin = launch();
    },
  };
}

test('entry points omit ancestors and siblings, independent clients and libraries', async (t) => {
  const { call, create, tx, store } = fixture(t);
  const secret = await create('y', 'private', y);
  const local = await create('nested', 'public');
  assert.deepEqual(
    (await call('listFolders', {})).data.items.map((f: any) => f.name),
    ['Company', 'X'],
  );
  assert.deepEqual((await call('listFolders', { parentId: 'x' })).data.items, [
    { id: 'nested', name: 'Operations', mode: 'Edit' },
  ]);
  assert.equal((await call('listFolders', { parentId: 'customers' })).status, 404);
  assert.equal((await call('listSkills', { folderId: 'customers' })).status, 404);
  assert.deepEqual((await call('listSkills', {}, x, hash('other'))).data.items, []);
  assert.deepEqual((await call('listSkills', {}, hash('unknown'))).data.items, []);
  assert.deepEqual((await call('listSkills', { query: 'private' })).data.items, []);
  assert.equal((await call('getSkill', { id: local.id })).data.path, 'X / Operations');
  for (const op of ['getSkill', 'updateSkill', 'deleteSkill'])
    assert.equal((await call(op, { id: secret.id, baseVersion: 1, requestId: requestId() })).status, 404);
  for (const [folderId, status] of [
    ['company', 403],
    ['y', 404],
  ]) {
    assert.equal((await call('createSkill', { folderId, markdown: body('x'), requestId: requestId() })).status, status);
    assert.equal(
      (
        await call('updateSkill', {
          id: local.id,
          baseVersion: 1,
          folderId,
          markdown: body('x'),
          requestId: requestId(),
        })
      ).status,
      status,
    );
  }
  tx(() => {
    store.changeGrant(x, 'eng', 2);
    store.folder('child', 'eng', 'Future');
  });
  const child = await create('child', 'shared');
  assert.equal((await call('getSkill', { id: child.id }, y)).data.mode, 'Read');
  assert.equal(
    (
      await call('updateSkill', {
        id: child.id,
        folderId: 'x',
        baseVersion: 1,
        markdown: body('moved'),
        requestId: requestId(),
      })
    ).status,
    403,
  );
  tx(() => store.changeGrant(x, 'company', 0));
  assert.equal((await call('getSkill', { id: child.id })).data.path, 'Engineering / Future');
  tx(() => store.changeGrant(x, 'root', 2));
  assert.deepEqual((await call('listFolders', {})).data.items, [{ id: 'root', name: 'Library', mode: 'Edit' }]);
  assert.equal((await call('listSkills', {})).data.items.length, 3);
});

test('idempotent receipts, stale writes, moves and revocation', async (t) => {
  const { call, tx, store, restart } = fixture(t);
  const input = { folderId: 'nested', markdown: body('one'), requestId: requestId() };
  const r = await call('createSkill', input);
  assert.equal(r.status, 201);
  restart();
  assert.deepEqual(await call('createSkill', input), r);
  assert.equal((await call('createSkill', { ...input, markdown: body('two') })).code, 'request_reused');
  const id = r.data.id;
  const edit = { id, baseVersion: 1, markdown: body('two'), requestId: requestId() };
  const results = await Promise.all([
    call('updateSkill', edit),
    call('deleteSkill', { id, baseVersion: 1, requestId: requestId() }),
  ]);
  assert.equal(results[0].data.version, 2);
  assert.equal(results[1].version, 2);
  assert.equal(results[1].code, 'version_conflict');
  assert.deepEqual(await call('updateSkill', edit), results[0]);
  assert.equal((await call('updateSkill', { ...edit, baseVersion: 2, requestId: requestId() })).data.version, 2);
  tx(() => store.changeGrant(x, 'x', 1));
  assert.equal((await call('updateSkill', edit)).status, 403);
  tx(() => store.folder('nested', 'y', 'Operations'));
  assert.equal((await call('getSkill', { id })).status, 404);
  assert.equal((await call('createSkill', input)).status, 404);
  assert.equal((await call('getSkill', { id }, y)).data.version, 2);
  assert.throws(() => tx(() => store.folder('y', 'nested', 'Y')), /invalid_move/);
});

test('deletion, name reuse, diff and recovery preserve link identity', async (t) => {
  const { call, create, render, command, restart } = fixture(t);
  const { id } = await create('x', 'example');
  const source = await call('createSkill', {
    folderId: 'x',
    markdown: body('source', '[related](skill:' + id + ')'),
    requestId: requestId(),
  });
  assert.deepEqual((await call('getSkill', { id: source.data.id })).data.links, [id]);
  const del = { id, baseVersion: 1, requestId: requestId() };
  assert.equal((await call('deleteSkill', del)).data.version, 2);
  assert.equal((await call('deleteSkill', del)).data.version, 2);
  assert.equal((await call('getSkill', { id })).status, 404);
  assert.notEqual((await create('x', 'example')).id, id);
  const compare = await render({ id, screen: 'compare', from: '1', to: '2' });
  assert.equal(compare.children.find((c: any) => c.kind === 'diff').after, body('example'));
  const args = compare.children.find((c: any) => c.kind === 'form').actions[0].args;
  assert.equal((await command('restore', { ...args, name: 'example' })).kind, 'invalid');
  assert.equal((await command('restore', { ...args, name: 'restored' })).kind, 'saved');
  restart();
  const item = (await call('getSkill', { id })).data;
  assert.equal(item.version, 3);
  assert.equal(item.name, 'restored');
  const history = await render({ screen: 'history', id });
  assert.equal(history.children.at(-1).rows.length, 3);
});

test('owner grant previews, stale commands and conflict reconciliation', async (t) => {
  const { render, command, create, call, tx, store, review } = fixture(t);
  const { preview, args } = await review('company', { 'Client X': 2 });
  assert.match(JSON.stringify(preview), /Engineering/);
  tx(() => store.folder('f', 'company', 'More'));
  assert.equal((await command('apply', args)).kind, 'invalid');
  const again = await review('company', { 'Client X': 2 });
  assert.equal((await command('apply', again.args)).kind, 'saved');
  const { id } = await create('f', 'sample');
  const editor = await render({ id, editor: 'raw' });
  const save = editor.children.find((n: any) => n.kind === 'form').actions[0].args;
  await call('updateSkill', { id, baseVersion: 1, markdown: body('changed'), requestId: requestId() });
  const conflict = await command('save', { ...save, markdown: body('draft'), message: '' });
  assert.equal(conflict.kind, 'conflict');
  assert.equal(conflict.latest.values.markdown, body('changed'));
});

test('pagination is scoped and checks the current visible set', async (t) => {
  const { call, create, store, tx } = fixture(t);
  await create('x', 'a');
  await create('x', 'b');
  const { nextCursor } = (await call('listSkills', { limit: 1 })).data;
  const next = { limit: 1, cursor: nextCursor };
  assert.equal((await call('listSkills', next)).data.items[0].name, 'b');
  assert.equal((await call('listSkills', next, y)).code, 'stale_cursor');
  tx(() => store.changeGrant(x, 'x', 0));
  assert.equal((await call('listSkills', next)).code, 'stale_cursor');
});

test('single-file front matter and non-executing links', () => {
  const target = requestId(),
    link = '[reference](skill:' + target + ')';
  const source = body(
    'ok',
    link + ' ' + link + '\n`[code](skill:bad)`\n![image](skill:bad)\n~~~\n[code](skill:bad)\n~~~',
  );
  assert.deepEqual(links(source), [target]);
  assert.throws(() => links(body('ok', '[test](skill:bad)')));
  assert.equal(parseDocument(body('ok').replaceAll('\n', '\r\n')).markdown, body('ok'));
  for (const bad of [
    body('bad--name'),
    body('ok', ''),
    body('ok', 'x'.repeat(32768)),
    body('ok').replace('description:', 'name:'),
    body('ok').replace('When', '!tag'),
    body('ok').replace('---\nA', 'assets: []\n---\nA'),
  ])
    assert.throws(() => parseDocument(bad));
});

test('removing folders and purging cannot silently transfer permissions or replay old grants', async (t) => {
  const { render, command, store, tx, call, create, review } = fixture(t);
  const old = (await review('root', { 'Client X': 2 })).args;
  tx(() => store.changeGrant(x, 'eng', 2));
  tx(() => store.removeFolder('eng'));
  tx(() => store.folder('replacement', 'company', 'Engineering'));
  assert.equal((await call('listFolders', { parentId: 'company' })).data.items[0].mode, 'Read');
  const root = await render({ screen: 'folder', folder: 'root' });
  const purge = root.children.at(-1).actions[0].args;
  await create('x', 'fresh');
  assert.equal((await command('purge', { ...purge, phrase: 'PURGE' })).kind, 'invalid');
  const fresh = (await render({ screen: 'folder', folder: 'root' })).children.at(-1).actions[0].args;
  assert.equal((await command('purge', { ...fresh, phrase: 'PURGE' })).kind, 'saved');
  assert.equal((await command('init', {})).kind, 'saved');
  assert.equal((await command('apply', old)).kind, 'invalid');
  assert.deepEqual((await call('listFolders', {})).data.items, []);
  assert.equal(store.rows('SELECT * FROM versions').length, 0);
});

test('all clients, including future callers, inherit only the shared subtree', async (t) => {
  const { review, command, call, create, tx, store, restart } = fixture(t);
  const future = hash('new');
  const skill = await create('nested', 'guide');
  const apply = async (mode: number) => {
    const { args } = await review('x', { 'All clients': mode });
    assert.equal((await command('apply', args)).kind, 'saved');
  };
  await apply(1);
  restart();
  assert.deepEqual((await call('listFolders', {}, future)).data.items, [{ id: 'x', name: 'X', mode: 'Read' }]);
  assert.equal((await call('getSkill', { id: skill.id }, future)).data.path, 'X / Operations');
  assert.equal(
    (await call('createSkill', { folderId: 'nested', markdown: body('new'), requestId: requestId() }, future)).status,
    403,
  );
  assert.equal((await call('getSkill', { id: skill.id }, x)).data.mode, 'Edit');
  await apply(2);
  tx(() => store.folder('later', 'x', 'Later'));
  const added = await create('later', 'shared', future);
  assert.equal((await call('getSkill', { id: added.id }, y)).data.mode, 'Edit');
  assert.equal((await call('listFolders', {}, future, hash('other'))).data.items.length, 0);
  await apply(0);
  assert.equal((await call('getSkill', { id: added.id }, future)).status, 404);
  assert.equal((await call('getSkill', { id: added.id }, x)).data.mode, 'Edit');
});

test('roles support multiple members and overlapping grants, removal and stale previews', async (t) => {
  const { review, command, call, store, restart, render } = fixture(t);
  const role = async (name: string) =>
    (await command('role', { name, role: '', folder: 'eng', revision: store.revision })).next.role;
  const first = await role('Support'),
    second = await role('Leads');
  const apply = async (edits: Record<string, number>, role = '') => {
    const { args } = await review('eng', edits, role);
    assert.equal((await command('apply', args)).kind, 'saved');
  };
  await apply({ 'Client X': 1, 'Client Y': 1 }, first);
  await apply({ 'Client X': 1 }, second);
  const grant = await review('eng', { Support: 2, Leads: 2, 'Client X': 1 });
  assert.equal((await command('apply', { ...grant.args, choices: '["3"]' })).kind, 'invalid');
  assert.equal((await command('apply', grant.args)).kind, 'saved');
  restart();
  const input = { folderId: 'eng', markdown: body('a'), requestId: requestId() };
  assert.equal((await call('createSkill', input, y)).status, 201);
  assert.equal((await call('createSkill', { ...input, markdown: body('b') }, x)).status, 201);
  const access = await render({ screen: 'access', folder: 'eng' });
  const row = access.children.find((c: any) => c.kind === 'form').fields.find((f: any) => f.label === 'Client X');
  assert.equal(row.value, '1');
  assert.equal(row.status, 'Write');
  const old = await review('eng', { Support: 1 });
  await apply({ 'Client Y': 0 }, first);
  assert.equal((await call('createSkill', input, y)).status, 403);
  assert.equal((await command('apply', old.args)).kind, 'invalid');
  for (const role of [first, second]) {
    assert.equal((await command('remove-role', { folder: 'eng', role, revision: store.revision })).kind, 'saved');
    assert.equal((await call('createSkill', { ...input, markdown: body('b') }, x)).status, role === first ? 201 : 403);
  }
  assert.equal(store.rows('SELECT * FROM members').length, 0);
});

test('role-only and all-client audiences prevent moves to differently shared folders', async (t) => {
  const { tx, store, create, call } = fixture(t);
  let group = '';
  tx(() => {
    group = store.saveRole('', 'Group');
  });
  tx(() => {
    store.changeGrant(x, 'eng', 2);
    store.changeGrant(x, 'customers', 2);
    store.changeGrant(group, 'customers', 1);
    store.member(group, y, true);
  });
  const item = await create('x', 'move');
  const move = () =>
    call('updateSkill', {
      id: item.id,
      baseVersion: 1,
      folderId: 'eng',
      markdown: body('move'),
      requestId: requestId(),
    });
  tx(() => store.changeGrant(y, 'company', 0));
  assert.equal((await move()).code, 'owner_required');
  tx(() => {
    store.changeGrant(y, 'eng', 1);
    store.changeGrant('everyone', 'eng', 1);
  });
  assert.equal((await move()).code, 'owner_required');
});

test('copy round trip preserves empty folders, current documents and links without sharing or overwriting', async (t) => {
  const { store, call, command, create, render } = fixture(t);
  const target = await create('nested', 'target');
  const link = '[guide](skill:' + target.id + ')';
  const source = await create('x', 'source');
  await call('updateSkill', {
    id: source.id,
    markdown: body('source', link + ' and `' + link + '`'),
    baseVersion: 1,
    requestId: requestId(),
  });
  const deleted = await create('x', 'removed');
  await call('deleteSkill', { id: deleted.id, baseVersion: 1, requestId: requestId() });
  const result = await command('download', {});
  assert.equal(result.kind, 'download');
  const file = Buffer.from(result.base64, 'base64');
  const copy = JSON.parse(file.toString());
  assert.equal(copy.folders.length, 7);
  assert.equal(copy.skills.length, 2);
  assert.deepEqual(Object.keys(copy).sort(), ['folders', 'format', 'skills']);
  assert.ok(!file.toString().includes(x));
  const revision = store.revision;
  const importCopy = (file: Buffer) => command('upload', { revision: store.revision }, file);
  for (const bad of [
    Buffer.from('bad'),
    Buffer.from(JSON.stringify({ ...copy, folders: [...copy.folders, copy.folders[1]] })),
    Buffer.from(
      JSON.stringify({ ...copy, skills: [...copy.skills, { id: requestId(), folderId: 'x', markdown: 'bad' }] }),
    ),
  ]) {
    assert.equal((await importCopy(bad)).kind, 'invalid');
    assert.equal(store.revision, revision);
    assert.equal(store.rows('SELECT * FROM skills').length, 3);
  }
  const added = await importCopy(file);
  assert.equal(added.kind, 'saved');
  assert.equal((await command('upload', { revision }, file)).kind, 'invalid');
  assert.equal(store.rows('SELECT * FROM folders').length, 14);
  assert.equal((await call('listSkills', {})).data.items.length, 2);
  const purge = (await render({ screen: 'folder' })).children.at(-1).actions[0].args;
  await command('purge', { ...purge, phrase: 'PURGE' });
  assert.equal((await importCopy(file)).next.folder, 'root');
  const docs = store.rows('SELECT * FROM skills');
  assert.equal(docs.length, 2);
  assert.equal(store.rows('SELECT * FROM folders').length, 7);
  const imported = docs.find((d) => d.name === 'target')!;
  assert.notEqual(imported.id, target.id);
  const md = store.snapshot(docs.find((d) => d.name === 'source')!.id, 1).markdown!;
  assert.deepEqual(links(md), [imported.id]);
  assert.ok(md.includes('`' + link + '`'));
  assert.deepEqual((await call('listSkills', {})).data.items, []);
});

test('older hosts retain select fields and no file commands', async (t) => {
  const { render } = fixture(t, false);
  const screen = await render({ screen: 'access', folder: 'root' });
  assert.ok(!JSON.stringify(screen).includes('matrix'));
  assert.match(JSON.stringify(screen), /All clients/);
  assert.ok(!JSON.stringify(await render({})).includes('toolbar'));
});

test('structured editing escapes punctuation, preserves unchanged source and reconciles conflicts', async (t) => {
  const { render, command, call } = fixture(t);
  const draft = async (q: any) => {
    const editor = (await render(q)).children.find((c: any) => c.kind === 'form');
    assert.equal(editor.actions[0].command, 'save-fields');
    return { ...editor.actions[0].args, ...Object.fromEntries(editor.fields.map((f: any) => [f.key, f.value])) };
  };
  const description = 'Review: "examples" #1';
  const create = await command('save-fields', {
    ...(await draft({ screen: 'new', folder: 'x' })),
    name: 'guide',
    description,
    markdown: 'Read me.',
  });
  const id = create.next.id;
  const input = await draft({ id });
  assert.equal(input.markdown, 'Read me.');
  assert.equal(input.description, description);
  await command('save-fields', input);
  assert.equal((await call('getSkill', { id })).data.version, 1);
  await command('save-fields', { ...input, name: 'new-guide', markdown: 'Updated.' });
  const conflict = await command('save-fields', { ...input, markdown: 'My draft.' });
  assert.deepEqual(conflict.latest.values, { name: 'new-guide', description, markdown: 'Updated.', message: '' });
});
