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
function fixture(t: any) {
  const dataDir = mkdtempSync(join(tmpdir(), 'instruction-test-'));
  const launch = () =>
    setup({ dataDir, manifest: { id: 'skills' }, capabilities: { localOperations: 1, connectionViews: 1 } } as any);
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
  const command = async (key: string, input: any) =>
    (await plugin.services[0].views[0].commands[key].run(input, { ...ctx, intentId: requestId() } as any)) as any;
  return {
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
  const { render, command, create, call, tx, store } = fixture(t);
  const grant = await render({ screen: 'access', folder: 'company', client: x, mode: '2' });
  assert.match(JSON.stringify(grant), /Engineering/);
  const args = grant.children.at(-1).args;
  tx(() => store.folder('f', 'company', 'More'));
  assert.equal((await command('grant', args)).kind, 'invalid');
  const again = await render({ screen: 'access', folder: 'company', client: x, mode: '2' });
  assert.equal((await command('grant', again.children.at(-1).args)).kind, 'saved');
  const { id } = await create('f', 'sample');
  const editor = await render({ id });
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
  const { render, command, store, tx, call, create } = fixture(t);
  const saved = await render({ screen: 'access', folder: 'root', client: x, mode: '2' });
  const old = saved.children.at(-1).args;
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
  assert.equal((await command('grant', old)).kind, 'invalid');
  assert.deepEqual((await call('listFolders', {})).data.items, []);
  assert.equal(store.rows('SELECT * FROM versions').length, 0);
});
