import { Buffer } from 'node:buffer';
import { join } from 'node:path';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync, gunzipSync } from 'node:zlib';
import { Library, hash, type Args } from './store.ts';
import { readOperation, runOperation } from './index.ts';
import { makeView } from './view.ts';
import type {
  ConnectionViewDefinition,
  ViewCommand,
  ViewContext,
  ViewOutcome,
  LocalOperationContext,
} from './types/api.d.ts';

type Command =
  | { op: 'check'; key: string; value: string | null }
  | { op: 'set'; key: string; value: string }
  | { op: 'delete'; key: string };
export interface Persistent {
  get(key: string): Promise<string | null>;
  getMany(keys: string[]): Promise<(string | null)[]>;
  batch(commands: Command[]): Promise<boolean>;
}

// Keep every write, including the revision check and removal of old chunks,
// in one host transaction. Twelve reads and twelve write fragments fit the worker budget.
const head = 'library.v1';
const chunk = (i: number) => head + '.' + i;
const width = 48 * 1024;
const count = 60;
const maxBytes = 8 * 1024 * 1024;
const tables = {
  policy: 'singleton,revision',
  folders: 'id,parent,name',
  grants: 'client,folder,mode',
  changes: 'client,folder,previous,mode,time',
  skills: 'id,folderId,version,name,description,updatedAt,deleted',
  versions: 'id,version,folderId,path,markdown,actor,action,message,time',
  receipts: 'actor,op,key,digest,source,result,expires',
};
const invalid = () => Error('Invalid library snapshot');
const tooLarge = () => Error('Library exceeds isolated snapshot limit');

function checkColumns(db: DatabaseSync, table: string, columns: string) {
  const names = db.prepare('PRAGMA table_info(' + table + ')').all().map(row => row.name);
  if (names.join() !== columns) throw invalid();
}

// Version 1.1 stored membership locally. Flatten only verified opaque client
// keys. Never interpret a former role name or ID as a current host role.
function* individualGrants(db: DatabaseSync) {
  checkColumns(db, 'roles', 'id,name');
  checkColumns(db, 'members', 'role,client');
  const members = new Map<string, Set<string>>();
  const clientKey = /^[a-f0-9]{64}$/;
  for (const { id } of db.prepare('SELECT id FROM roles ORDER BY rowid').iterate()) {
    if (typeof id !== 'string' || !/^role-[a-f0-9-]{36}$/.test(id) || members.has(id)) throw invalid();
    members.set(id, new Set());
  }
  for (const { role, client } of db.prepare('SELECT role,client FROM members ORDER BY rowid').iterate()) {
    const group = typeof role === 'string' && members.get(role);
    if (!group || typeof client !== 'string' || !clientKey.test(client)) throw invalid();
    group.add(client);
  }
  const grants = new Map<string, Map<string, number>>();
  let budget = maxBytes;
  for (const { client, folder, mode } of db.prepare('SELECT client,folder,mode FROM grants ORDER BY rowid').iterate()) {
    if (typeof client !== 'string' || typeof folder !== 'string' || (mode !== 1 && mode !== 2)) throw invalid();
    const group = members.get(client);
    if (!group && client !== 'everyone' && !clientKey.test(client)) throw invalid();
    const cost = Buffer.byteLength(folder) + 72;
    for (const key of group ?? [client]) {
      // Bound the expansion even for a large number of overlapping roles.
      budget -= cost;
      if (budget < 0) throw tooLarge();
      const folders = grants.get(key) ?? new Map<string, number>();
      folders.set(folder, Math.max(mode, folders.get(folder) ?? 0));
      grants.set(key, folders);
    }
  }
  for (const [client, folders] of grants)
    for (const [folder, mode] of folders) yield { client, folder, mode };
}

function encode(db: DatabaseSync, binding: string) {
  const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  const legacy = names.some(row => row.name === 'roles');
  const expected = [...Object.keys(tables), ...(legacy ? ['members', 'roles'] : [])].sort();
  if (names.length !== expected.length || names.some((row, i) => row.name !== expected[i])) throw invalid();
  let bytes = 0;
  const data = Object.entries(tables).map(([table, columns]) => {
    checkColumns(db, table, columns);
    const rows = [];
    const source = legacy && table === 'grants' ? individualGrants(db)
      : db.prepare('SELECT ' + columns + ' FROM ' + table + ' ORDER BY rowid').iterate();
    for (const row of source) {
      const values = Object.values(row);
      bytes += Buffer.byteLength(JSON.stringify(values)) + 1;
      if (bytes > maxBytes) throw tooLarge();
      rows.push(values);
    }
    return rows;
  });
  const json = Buffer.from(JSON.stringify([binding, data]));
  if (json.length > maxBytes) throw tooLarge();
  const encoded = gzipSync(json).toString('base64');
  if (encoded.length > count * width) throw tooLarge();
  return encoded;
}

function restore(lib: Library, binding: string, encoded: string) {
  const [key, data] = JSON.parse(gunzipSync(Buffer.from(encoded, 'base64'), { maxOutputLength: maxBytes }).toString());
  if (key !== binding || !Array.isArray(data) || data.length !== Object.keys(tables).length) throw invalid();
  const db = lib.db;
  db.exec('BEGIN; PRAGMA defer_foreign_keys=ON; DELETE FROM policy');
  try {
    Object.entries(tables).forEach(([table, columns], i) => {
      const fields = columns.split(',');
      const insert = db.prepare('INSERT INTO ' + table + ' VALUES(' + fields.map(() => '?').join() + ')');
      for (const row of data[i]) {
        if (
          !Array.isArray(row) ||
          row.length !== fields.length ||
          !row.every((v) => v === null || typeof v === 'string' || Number.isSafeInteger(v))
        )
          throw invalid();
        insert.run(...row);
      }
    });
    if (
      data[0].length !== 1 ||
      db.prepare('PRAGMA foreign_key_check').get() ||
      db
        .prepare('SELECT 1 FROM skills s LEFT JOIN versions v ON s.id=v.id AND s.version=v.version WHERE v.id IS NULL')
        .get()
    )
      throw invalid();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  lib.transaction(
    () => {},
    () => {
      for (const id of lib.folders.keys()) lib.chain(id);
    },
  );
}

async function commit(storage: Persistent, previous: string | null, encoded: string) {
  const commands: Command[] = [{ op: 'check', key: head, value: previous }];
  for (let i = 0; i < count; i++) {
    const value = encoded.slice(i * width, (i + 1) * width);
    commands.push(value ? { op: 'set', key: chunk(i), value } : { op: 'delete', key: chunk(i) });
  }
  commands.push({ op: 'set', key: head, value: hash(encoded) });
  if (!(await storage.batch(commands))) throw Error('Library changed concurrently');
}

// Resolve the original binding only inside an offline, trusted source directory.
// No SQL from the source database is executed in the destination.
export async function migrate(storage: Persistent, directory: string, binding: string) {
  const lib = new Library(null, binding);
  try {
    const file = join(directory, binding + '.db');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw invalid();
    const source = new DatabaseSync(file, { readOnly: true });
    let encoded;
    try {
      source.exec('PRAGMA trusted_schema=OFF; BEGIN');
      encoded = encode(source, binding);
    } finally {
      source.close();
    }
    restore(lib, binding, encoded);
    await commit(storage, null, encoded);
  } finally {
    lib.db.close();
  }
}

export async function withLibrary<T>(
  storage: Persistent,
  binding: string,
  write: boolean | ((result: Awaited<T>) => boolean),
  fn: (lib: Library) => T,
  check: () => void = () => {},
) {
  const lib = new Library(null, binding);
  try {
    const revision = await storage.get(head);
    if (!revision) throw Error('Library has not been migrated');
    let encoded = '';
    chunks: for (let i = 0; i < count; i += 5) {
      check();
      const values = await storage.getMany(Array.from({ length: 5 }, (_, j) => chunk(i + j)));
      for (const value of values) {
        if (value === null) break chunks;
        encoded += value;
        if (value.length < width) break chunks;
      }
    }
    check();
    if (hash(encoded) !== revision) throw invalid();
    restore(lib, binding, encoded);
    const result = await fn(lib);
    if (typeof write === 'function' ? write(result) : write) {
      const updated = encode(lib.db, binding);
      check();
      await commit(storage, revision, updated);
    } else if ((await storage.get(head)) !== revision) throw Error('Library changed concurrently');
    check();
    return result;
  } finally {
    lib.db.close();
  }
}

// Only the authenticated host may supply the binding and caller identity.
export function execute(storage: Persistent, id: string, input: Args, context: LocalOperationContext) {
  const { storageKey, callerKey, callerRoleKey } = context;
  if (
    ![storageKey, callerKey, ...(callerRoleKey === undefined ? [] : [callerRoleKey])].every(
      (key) => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key),
    )
  )
    throw Error('Invalid caller binding');
  const check = () => {
    context.signal.throwIfAborted();
    context.checkAccess();
  };
  check();
  const write = !readOperation(id);
  return withLibrary<ReturnType<typeof runOperation>>(
    storage,
    storageKey,
    (result) => write && result.status < 300,
    (lib) => runOperation(lib, id, input, context),
    check,
  );
}

// Called only for a newly allocated binding. An absent snapshot on an existing
// connection must never silently turn into a fresh library.
export async function initialize(storage: Persistent, binding: string) {
  const lib = new Library(null, binding);
  try {
    await commit(storage, null, encode(lib.db, binding));
  } finally {
    lib.db.close();
  }
}

export function persistentView(storage: Persistent, enhanced: boolean, selectors: boolean): ConnectionViewDefinition {
  function check(ctx: ViewContext) {
    ctx.signal.throwIfAborted();
    ctx.checkAccess();
    if (!ctx.clients) throw Error('Missing client directory');
  }
  function view(lib: Library) {
    return makeView(() => lib, enhanced, selectors);
  }
  const definition = makeView(
    () => {
      throw Error('Unbound view');
    },
    enhanced,
    selectors,
  );
  const commands: Record<string, ViewCommand> = {};
  for (const [name, command] of Object.entries(definition.commands)) {
    commands[name] = {
      ...command,
      async run(input, ctx) {
        check(ctx);
        return withLibrary<Promise<ViewOutcome>>(
          storage,
          ctx.binding.storageKey,
          (outcome) => outcome.kind === 'saved',
          (lib) => view(lib).commands[name].run(input, ctx),
          () => check(ctx),
        );
      },
    };
  }
  return {
    ...definition,
    commands,
    async render(query, ctx) {
      check(ctx);
      return withLibrary(
        storage,
        ctx.binding.storageKey,
        false,
        (lib) => view(lib).render(query, ctx),
        () => check(ctx),
      );
    },
  };
}
