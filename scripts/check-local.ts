// Exercise the installed manifest in a temporary instance without changing installed libraries.
import { mkdirSync, mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { releasedLibrary } from './released.ts';
import { withLibrary } from '../plugins/skills/persistent.ts';
import { spawnSync } from 'node:child_process';

if (!process.argv[2]) throw Error('Supply the Switchboard checkout directory');
const core = (name: string) => import(pathToFileURL(resolve(process.argv[2], 'server', name + '.ts')).href);
const root = mkdtempSync(join(tmpdir(), 'local-library-'));
process.env.SWITCHBOARD_DATA_DIR = root;
process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
try {
  const version = process.argv[3] ?? '1.2.0';
  const Library = await releasedLibrary(root, version);
  const dir = join(root, 'plugins', 'skills');
  cpSync(new URL('../plugins/skills/', import.meta.url), dir, { recursive: true });
  const file = join(dir, 'plugin.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(manifest.permissions, { version: 1, required: [{ type: 'storage' }] });
  const { initKey, encrypt } = await core('crypto');
  const { initDb, one, run } = await core('db');
  initKey();
  initDb();
  const { plugins } = await core('plugins/manager');
  const { createUser, createToken, createSession, updateToken } = await core('users');
  const { startConnect, deleteConnection } = await core('connections');
  const { isolatedPackage, approve, saveDecision } = await core('plugins/sandbox/approval');
  const { storageFor } = await core('plugins/sandbox/storage');
  const { bindingStorageKey, localClients } = await core('local-clients');
  const { api } = await core('routes/connections');
  const { config } = await core('config');
  const user = createUser('owner', 'admin');
  const pkg = isolatedPackage(dir, manifest);
  saveDecision('skills', approve(pkg, user.id, []));
  await plugins.start();
  try {
    const result = await startConnect(user, { service: 'skills', name: 'test' });
    assert.equal(result.status, 'connected');
    const fresh = result.connection.id;
    const session = createSession(user.id);
    const owner = (path: string, input: object) =>
      api.request('/connections/' + fresh + '/views/library/' + path, {
        method: 'POST',
        headers: {
          cookie: 'switchboard_session=' + session,
          origin: config.publicUrl,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ version: 1, ...input }),
      });
    const first = await (await owner('render', { query: {} })).json();
    assert.match(JSON.stringify(first.screen), /Initialize library/);
    const initialized = await owner('commands/init', {
      stamp: first.stamp,
      input: {},
      intentId: 'initialize-example-01',
    });
    assert.equal((await initialized.json()).kind, 'saved');
    assert.equal((await startConnect(user, { service: 'skills', connection: fresh })).status, 'connected');
    assert.match(JSON.stringify((await (await owner('render', { query: {} })).json()).screen), /Library/);
    await assert.rejects(deleteConnection(user.id, fresh), /Empty the local data/);

    // A pre-existing binding awaiting data conversion must never be auto-initialized.
    const id = 'c_existing';
    const account = 'legacy-account';
    run(
      `INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,created_at,updated_at,policy_identity_enc)
          VALUES (?,?,'skills','library','existing',?,'Local library',?,?,?,?,?)`,
      id,
      user.id,
      account,
      encrypt({}),
      encrypt({}),
      Date.now(),
      Date.now(),
      encrypt(JSON.stringify(['skills', 'library', account, account])),
    );
    const token = createToken(user.id, 'writer', [id]);
    const { saveClientRole } = await core('client-roles');
    const role = saveClientRole(user.id, { name: 'Editors', connectionIds: [id] });
    const other = createToken(user.id, 'other', [], undefined, { roleId: role.id });
    const reader = createToken(user.id, 'reader', [id]);
    const binding = bindingStorageKey('skills', one('SELECT * FROM connections WHERE id=?', id));
    const key = localClients(user.id, id, binding, token.token.id)[0].key;
    const legacy = join(root, 'plugin-data', 'skills');
    mkdirSync(legacy, { recursive: true });
    const roleKey = localClients(user.id, id, binding, other.token.id)[0].roleKey;
    assert.match(roleKey, /^[a-f0-9]{64}$/);
    const readerKey = localClients(user.id, id, binding, reader.token.id)[0].key;
    const lib = new Library(legacy, binding);
    const seed = { folderId: 'nested', requestId: 'seed-request-01',
      markdown: '---\nname: original\ndescription: Check a draft.\n---\nOriginal draft.' };
    let originalId: string;
    let deletedId: string;
    try {
      const tx = (fn: () => unknown) => lib.transaction(() => {}, fn);
      tx(() => lib.folder('root', null, 'Library'));
      tx(() => lib.folder('nested', 'root', 'Nested'));
      if (version === '1.1.0') {
        const editors = tx(() => lib.saveRole('', 'Editors'));
        const readers = tx(() => lib.saveRole('', 'Readers'));
        tx(() => {
          lib.changeGrant(key, 'root', 1);
          lib.member(editors, key, true);
          lib.member(readers, key, true);
          lib.member(readers, readerKey, true);
          lib.changeGrant(editors, 'root', 2);
          lib.changeGrant(readers, 'root', 1);
        });
      } else {
        tx(() => lib.changeGrant(key, 'root', 2));
        tx(() => lib.changeGrant(readerKey, 'root', 1));
      }
      if (version === '1.2.0') tx(() => lib.changeGrant('role:' + roleKey, 'nested', 1));
      originalId = tx(() => lib.write(key, 'createSkill', seed)).id;
      tx(() => lib.write(key, 'updateSkill', { id: originalId, baseVersion: 1,
        requestId: 'seed-request-02', markdown: seed.markdown.replace('Original', 'Revised') }));
      deletedId = tx(() => lib.write(key, 'createSkill', { ...seed, requestId: 'seed-request-03',
        markdown: seed.markdown.replace('original', 'removed') })).id;
      tx(() => lib.write(key, 'deleteSkill', { id: deletedId, baseVersion: 1, requestId: 'seed-request-04' }));
    } finally {
      lib.db.close();
    }
    const store = storageFor(root, pkg.identity, user.id, id);
    const scope = { type: 'storage', area: 'persistent' };
    const invoke = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [resolve(process.argv[2], 'server/plugins/migrate-local.ts'), 'skills', id, ...args],
        { encoding: 'utf8' },
      );
    const { lockInstance } = await core('updates/instance-lock');
    const unlock = lockInstance(root);
    try {
      assert.equal(invoke().status, 1);
    } finally {
      unlock();
    }
    const preview = invoke();
    assert.equal(preview.status, 0, preview.stderr);
    const { review, digest } = JSON.parse(preview.stdout);
    assert.equal(digest, pkg.digest);
    assert.match(review, /^[0-9a-f]{64}$/);
    assert.equal(invoke('--apply', '0'.repeat(64)).status, 1);
    const worker = join(dir, 'isolated.ts');
    const original = readFileSync(worker);
    writeFileSync(worker, Buffer.concat([original, Buffer.from('\n')]));
    assert.equal(invoke('--apply', review).status, 1);
    writeFileSync(worker, original);
    const changed = new Library(legacy, binding);
    try {
      changed.touchPolicy();
    } finally {
      changed.db.close();
    }
    assert.equal(invoke('--apply', review).status, 1);
    const sourceFile = join(legacy, binding + '.db');
    const sourceBytes = readFileSync(sourceFile);
    const next = JSON.parse(invoke().stdout).review;
    assert.notEqual(next, review);
    assert.equal(store({ ...scope, op: 'get', key: 'library.v1' }), null);
    run(`CREATE TRIGGER interrupt_migration BEFORE UPDATE OF method_id ON connections
      WHEN OLD.method_id='library' BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
    assert.equal(invoke('--apply', next).status, 1);
    assert.equal(one('SELECT method_id FROM connections WHERE id=?', id).method_id, 'library');
    assert.ok(store({ ...scope, op: 'get', key: 'library.v1' }));
    run('DROP TRIGGER interrupt_migration');
    const applied = invoke('--apply', next);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(invoke('--apply', next).status, 1);
    assert.equal((await startConnect(user, { service: 'skills', connection: id })).status, 'connected');
    assert.equal(bindingStorageKey('skills', one('SELECT * FROM connections WHERE id=?', id)), binding);
    const post = (path: string, body: object, secret?: string) =>
      api.request('/connections/' + id + '/' + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: config.publicUrl,
          ...(secret ? { authorization: 'Bearer ' + secret } : { cookie: 'switchboard_session=' + session }),
        },
        body: JSON.stringify(body),
      });
    assert.deepEqual(readFileSync(sourceFile), sourceBytes);
    const readOriginal = (secret: string) => post('local-operations/getSkill', { id: originalId }, secret);
    if (version === '1.2.0') {
      assert.equal((await readOriginal(other.secret)).status, 200);
      updateToken(user.id, other.token.id, { connectionIds: [id], roleId: null });
    }
    assert.equal((await readOriginal(other.secret)).status, 404);
    assert.match((await (await readOriginal(reader.secret)).json()).markdown, /Revised draft/);
    const denied = await post('local-operations/deleteSkill',
      { id: originalId, baseVersion: 2, requestId: 'denied-delete' }, reader.secret);
    assert.equal(denied.status, 403);
    const replay = await post('local-operations/createSkill', seed, token.secret);
    assert.equal((await replay.json()).id, originalId);
    // Reopen a copy of persistent storage in a fresh directory without any
    // approval markers or the legacy database. No live writer during the copy.
    const restored = join(root, 'restored');
    cpSync(join(root, 'isolated-persistent'), join(restored, 'isolated-persistent'), { recursive: true });
    const copy = storageFor(restored, pkg.identity, user.id, id);
    await withLibrary({
      get: async key => copy({ ...scope, op: 'get', key }),
      getMany: async keys => copy({ ...scope, op: 'getMany', keys }),
      batch: async () => assert.fail('Unexpected write during recovery'),
    }, binding, false, library => {
      assert.equal(library.snapshot(originalId, 1).markdown, seed.markdown);
      assert.match(library.snapshot(originalId, 2).markdown!, /Revised draft/);
      assert.equal(library.snapshot(deletedId, 2).markdown, null);
      assert.equal(library.access(key, 'nested').mode, 2);
      assert.equal(library.access(readerKey, 'nested').mode, 1);
    });
    const created = await post(
      'local-operations/createSkill',
      {
        folderId: 'root',
        requestId: 'request-01',
        markdown: '---\nname: example\ndescription: Check a draft.\n---\nRead the draft.',
      },
      token.secret,
    );
    assert.equal(created.status, 201);
    const query = { id: (await created.json()).id };
    assert.equal((await post('local-operations/getSkill', query, other.secret)).status, 404);
    assert.equal((await post('local-operations/getSkill', query, token.secret)).status, 200);
    const { mcp } = await core('mcp');
    const mcpCall = async (secret: string) => {
      const response = await mcp.request('/', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'call_operation', arguments: { connection: id, operationId: 'getSkill', body: query } },
        }),
      });
      return (await response.json()).result;
    };
    assert.equal((await mcpCall(other.secret)).isError, true);
    assert.match((await mcpCall(token.secret)).structuredContent.markdown, /Read the draft/);
    const page = await post('views/library/render', { version: 1, query: {} });
    assert.equal(page.status, 200);
    const rendered = await page.json();
    assert.match(JSON.stringify(rendered.screen), /example/);
    const access = await post('views/library/render', {
      version: 1,
      stamp: rendered.stamp,
      query: { screen: 'access', folder: 'root' },
    });
    assert.equal(access.status, 200);
    assert.match(JSON.stringify((await access.json()).screen), /writer · Client/);
    await assert.rejects(deleteConnection(user.id, id), /Empty the local data/);
    assert.equal((await post('local-operations/getSkill', query, token.secret)).status, 200);
    console.log('Upgrade, recovery, local operations and owner rendering passed for', version);
  } finally {
    await plugins.stop();
    (await core('db')).db.close();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
