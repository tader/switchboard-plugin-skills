// Run with Node 24 and a local Switchboard source checkout as the first argument.
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Library, hash } from '../plugins/skills/store.ts';
import { migrate, withLibrary } from '../plugins/skills/persistent.ts';

if (!process.argv[2]) throw Error('Supply the Switchboard checkout directory');
const core = (name: string) =>
  import(pathToFileURL(resolve(process.argv[2], 'server/plugins/sandbox', name + '.ts')).href);
const { runIsolated } = await core('run');
const { storageFor } = await core('storage');
const root = mkdtempSync(join(tmpdir(), 'isolated-library-'));
try {
  const storageKey = hash('test-library');
  const callerKey = hash('writer');
  const lib = new Library(root, storageKey);
  try {
    lib.transaction(
      () => {},
      () => {
        lib.folder('root', null, 'Library');
        lib.changeGrant(callerKey, 'root', 2);
      },
    );
    for (let i = 0; i < 124; i++) {
      lib.transaction(
        () => {},
        () =>
          lib.write(callerKey, 'createSkill', {
            folderId: 'root',
            requestId: 'seed-data-' + i,
            markdown:
              '---\nname: seed-' + i + '\ndescription: Check a draft.\n---\n' + randomBytes(17500).toString('base64'),
          }),
      );
    }
  } finally {
    lib.db.close();
  }
  const storage = storageFor(root, 'test', 'user', 'connection');
  const scope = { type: 'storage', area: 'persistent' };
  const persistent = {
    get: async (key: string) => storage({ ...scope, op: 'get', key }),
    getMany: async (keys: string[]) => storage({ ...scope, op: 'getMany', keys }),
    batch: async (commands: unknown[]) => storage({ ...scope, op: 'batch', commands }),
  };
  await migrate(persistent, root, storageKey);
  assert.ok(await persistent.get('library.v1.59'));
  const files = new Map<string, Buffer>();
  for (const name of ['index', 'store', 'persistent', 'document', 'access', 'copy', 'view']) {
    files.set(name + '.ts', readFileSync(new URL('../plugins/skills/' + name + '.ts', import.meta.url)));
  }
  files.set(
    'test.ts',
    Buffer.from(`
    import { execute } from './persistent.ts'
    export default (ctx, {id,input,callerKey,storageKey}) => execute(ctx.storage.persistent,id,input,{
      callerKey,storageKey,signal:new AbortController().signal,checkAccess(){}
    })
  `),
  );
  const call = (id: string, input: object, actor = callerKey) =>
    runIsolated({
      source: '',
      bundle: { entry: 'test.ts', files },
      args: { id, input, callerKey: actor, storageKey },
      storage(message: { area: string; op: string }) {
        assert.equal(message.area, 'persistent');
        if (id === 'getSkill') assert.ok(['get', 'getMany'].includes(message.op));
        return storage(message);
      },
    });
  const input = {
    requestId: 'test-create',
    folderId: 'root',
    markdown: '---\nname: example\ndescription: Check a draft.\n---\nRead the draft.',
  };
  const created = await call('createSkill', input);
  assert.equal(created.status, 201);
  assert.deepEqual(await call('createSkill', input), created);
  const query = { id: created.data.id };
  assert.equal((await call('getSkill', query, hash('other'))).status, 404);
  assert.equal((await call('getSkill', query)).status, 200);
  await withLibrary(persistent, storageKey, false, (copy) => assert.equal(copy.snapshot(query.id, 1).actor, callerKey));
  console.log('Isolated migration, replay, access and reopening passed.');
} finally {
  rmSync(root, { recursive: true, force: true });
}
