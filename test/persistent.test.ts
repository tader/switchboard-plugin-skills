import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash, Library } from '../plugins/skills/store.ts';
import {
  initialize,
  persistentView,
  migrate,
  execute,
  withLibrary,
  type Persistent,
} from '../plugins/skills/persistent.ts';

const binding = hash('library'),
  client = hash('client'),
  role = hash('role');
const ctx = { storageKey: binding, callerKey: client, signal: new AbortController().signal, checkAccess() {} };
const create = {
  folderId: 'nested',
  requestId: 'request-1',
  markdown: '---\nname: review\ndescription: Review a draft.\n---\nRead the draft.',
};
function fixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'library-'));
  const lib = new Library(dir, binding);
  t.after(() => {
    lib.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  lib.transaction(ctx.checkAccess, () => {
    lib.folder('root', null, 'Library');
    lib.folder('group', 'root', 'Group');
    lib.folder('nested', 'group', 'Nested');
    lib.changeGrant(client, 'group', 2);
    lib.changeGrant('role:' + role, 'group', 1);
  });
  const result = lib.transaction(ctx.checkAccess, () => {
    return lib.write(client, 'createSkill', create);
  });
  const values = new Map<string, string>();
  const storage: Persistent = {
    async get(k) {
      return values.get(k) ?? null;
    },
    async getMany(keys) {
      return keys.map(k => values.get(k) ?? null);
    },
    async batch(commands) {
      for (const c of commands) {
        if (c.op === 'check' && (values.get(c.key) ?? null) !== c.value) return false;
        if (c.op === 'set') values.set(c.key, c.value);
        if (c.op === 'delete') values.delete(c.key);
      }
      return true;
    },
  };
  return { dir, lib, storage, values, result };
}

test('migration preserves binding, inherited grants, roles, receipts, history and soft deletes', async (t) => {
  const { dir, storage, result, lib } = fixture(t);
  const file = join(dir, binding + '.db');
  const before = readFileSync(file);
  await migrate(storage, dir, binding);
  await assert.rejects(migrate(storage, dir, binding), /concurrently/);
  await assert.rejects(
    withLibrary(storage, hash('other'), false, () => {}),
    /Invalid/,
  );
  assert.throws(() => execute(storage, 'getSkill', result, { ...ctx, callerKey: 'owner' }), /Invalid/);
  assert.deepEqual(await execute(storage, 'createSkill', create, ctx), { status: 201, data: result });
  const other = { ...ctx, callerKey: hash('other') };
  assert.equal((await execute(storage, 'getSkill', result, other)).status, 404);
  const reader = { ...other, callerRoleKey: role };
  assert.equal((await execute(storage, 'getSkill', result, reader)).status, 200);
  const remove = { id: result.id, baseVersion: 1, requestId: 'request-2' };
  assert.equal((await execute(storage, 'deleteSkill', remove, reader)).status, 403);
  assert.equal((await execute(storage, 'deleteSkill', remove, ctx)).status, 200);
  await withLibrary(storage, binding, false, (copy) => {
    assert.deepEqual(copy.rows('SELECT * FROM changes'), lib.rows('SELECT * FROM changes'));
    assert.equal(copy.snapshot(result.id, 2).markdown, null);
    assert.deepEqual(copy.snapshot(result.id, 1), lib.snapshot(result.id, 1));
  });
  assert.deepEqual(readFileSync(file), before);
});

test('rejects concurrent edits, partial snapshots, unsupported schemas and oversized migrations', async (t) => {
  const { dir, storage, values, lib } = fixture(t);
  await migrate(storage, dir, binding);
  await assert.rejects(
    withLibrary(storage, binding, true, async () => {
      await withLibrary(storage, binding, true, (copy) => copy.touchPolicy());
    }),
    /concurrently/,
  );
  values.delete('library.v1.0');
  await assert.rejects(
    withLibrary(storage, binding, false, () => {}),
    /Invalid/,
  );
  values.clear();
  lib.db.exec('CREATE TABLE extra(id TEXT)');
  await assert.rejects(migrate(storage, dir, binding), /Invalid/);
  lib.db.exec('DROP TABLE extra');
  lib.db.prepare('UPDATE versions SET markdown=?').run(randomBytes(2300000).toString('base64'));
  await assert.rejects(migrate(storage, dir, binding), /limit/);
  assert.equal(values.size, 0);
});

test('multi-chunk updates remain atomic and denied or revoked edits never issue a batch', async (t) => {
  const { dir, storage, values, lib, result } = fixture(t);
  for (let i = 1; i <= 6; i++) {
    lib.transaction(ctx.checkAccess, () =>
      lib.write(client, 'updateSkill', {
        id: result.id,
        baseVersion: i,
        requestId: 'update-' + i,
        markdown: create.markdown + randomBytes(16000).toString('base64'),
      }),
    );
  }
  await migrate(storage, dir, binding);
  assert.ok(values.size > 3);
  const old = new Map(values);
  const guarded = {
    ...storage,
    async batch(): Promise<boolean> {
      throw Error('Unexpected write');
    },
  };
  const remove = { id: result.id, baseVersion: 7, requestId: 'delete-7' };
  const reader = { ...ctx, callerKey: hash('other'), callerRoleKey: role };
  assert.equal((await execute(guarded, 'deleteSkill', remove, reader)).status, 403);
  const controller = new AbortController();
  await assert.rejects(
    execute(
      {
        ...guarded,
        async get(key) {
          const value = await storage.get(key);
          controller.abort();
          return value;
        },
      },
      'deleteSkill',
      remove,
      { ...ctx, signal: controller.signal },
    ),
    /aborted/,
  );
  assert.deepEqual(values, old);
  assert.equal((await execute(storage, 'deleteSkill', remove, ctx)).status, 200);
  await withLibrary(storage, binding, false, (copy) => {
    assert.equal(copy.snapshot(result.id, 8).markdown, null);
    assert.deepEqual(copy.snapshot(result.id, 7), lib.snapshot(result.id, 7));
  });
});

test('owner commands persist on success only and a missing library cannot be silently recreated', async (t) => {
  const { storage, values } = fixture(t);
  const view = persistentView(storage, false, false);
  const owner = {
    binding: { id: 'test', serviceId: 'skills', methodId: 'library', storageKey: binding },
    signal: ctx.signal,
    checkAccess() {},
    clients: () => [{ key: client, label: 'Client' }],
    async request(): Promise<Response> {
      throw Error('Network disabled');
    },
    intentId: 'init-001',
  };
  await assert.rejects(view.render({}, owner), /not been migrated/);
  await initialize(storage, binding);
  await assert.rejects(initialize(storage, binding), /concurrently/);
  const empty = new Map(values);
  assert.match(JSON.stringify(await view.render({}, owner)), /Start a library/);
  assert.deepEqual(values, empty);
  assert.equal((await view.commands.init.run({}, owner)).kind, 'saved');
  const revision = await withLibrary(storage, binding, false, (lib) => lib.revision);
  const input = { folder: 'root', name: 'Instructions', revision };
  assert.equal((await view.commands.add.run(input, { ...owner, intentId: 'add-001' })).kind, 'saved');
  const saved = new Map(values);
  assert.equal((await view.commands.add.run(input, { ...owner, intentId: 'add-002' })).kind, 'invalid');
  assert.match(JSON.stringify(await view.render({}, owner)), /Instructions/);
  assert.deepEqual(values, saved);
  assert.equal((await execute(storage, 'listFolders', {}, ctx)).status, 200);
  assert.deepEqual(await execute(storage, 'listFolders', {}, ctx), { status: 200, data: { items: [] } });
});

test('legacy roles never turn into broader subjects or survive as live role grants', async t => {
  const { dir, lib, storage, values } = fixture(t);
  const old = 'role-00000000-0000-4000-8000-000000000001';
  lib.db.exec(`CREATE TABLE roles(id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE members(role TEXT, client TEXT);
    DELETE FROM grants;`);
  lib.db.prepare('INSERT INTO roles VALUES(?,?)').run(old, 'Readers');
  lib.db.prepare('INSERT INTO grants VALUES(?,?,?)').run(old, 'group', 1);
  const add = lib.db.prepare('INSERT INTO members VALUES(?,?)');
  for (const bad of ['everyone', 'owner', 'role:' + role, old, '']) {
    add.run(old, bad);
    await assert.rejects(migrate(storage, dir, binding), /Invalid/);
    assert.equal(values.size, 0);
    lib.db.exec('DELETE FROM members');
  }
  add.run('missing', client);
  await assert.rejects(migrate(storage, dir, binding), /Invalid/);
  lib.db.exec('DELETE FROM members');
  add.run(old, client);
  lib.db.prepare('INSERT INTO grants VALUES(?,?,?)').run(client, 'group', 2);
  await migrate(storage, dir, binding);
  await withLibrary(storage, binding, false, copy => {
    assert.equal(copy.access(client, 'nested').mode, 2);
    assert.equal(copy.access(old, 'nested').mode, 0);
    assert.equal(copy.access(hash('other'), 'nested').mode, 0);
    assert.equal(copy.rows('SELECT * FROM grants').length, 1);
  });
});

test('rejects excessive role expansion and uncompressed history before writing', async t => {
  const { dir, lib, storage, values } = fixture(t);
  lib.db.exec(`CREATE TABLE roles(id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE members(role TEXT, client TEXT);
    DELETE FROM grants;
    INSERT INTO roles VALUES('role-00000000-0000-4000-8000-000000000001','Test');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<400)
      INSERT INTO members SELECT id,printf('%064x', i) FROM roles,n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<300)
      INSERT INTO folders SELECT 'group-'||i,'root','Group '||i FROM n;
    INSERT INTO grants SELECT roles.id,folders.id,1 FROM roles,folders;`);
  await assert.rejects(migrate(storage, dir, binding), /limit/);
  assert.equal(values.size, 0);
  lib.db.exec('DELETE FROM grants; DROP TABLE members; DROP TABLE roles');
  lib.db.prepare('UPDATE versions SET markdown=?').run('a'.repeat(8 * 1024 * 1024));
  await assert.rejects(migrate(storage, dir, binding), /limit/);
  assert.equal(values.size, 0);
});
