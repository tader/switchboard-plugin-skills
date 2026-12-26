import type { LocalClient, LocalOperationContext, ViewContext } from './types/api.d.ts';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { missing, Problem, links, parseDocument } from './document.ts';
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type Folder = { id: string; parent: string | null; name: string };
export type Summary = {
  id: string;
  folderId: string;
  version: number;
  name: string;
  description: string;
  updatedAt: number;
  deleted: number;
};
export type Snapshot = {
  id: string;
  version: number;
  folderId: string;
  path: string;
  markdown: string | null;
  actor: string;
  action: string;
  message: string;
  time: number;
};
export type Args = Record<string, any>;
export const modes = ['Hidden', 'Read', 'Edit'];
export const owner = 'owner';
// Caller keys are opaque SHA-256 digests. Reserved subjects cannot collide with them.
export const everyone = 'everyone';
const roleSubject = (key: string) => 'role:' + key;

export class Library {
  db: DatabaseSync;
  folders = new Map<string, Folder>();
  clients: LocalClient[] = [];
  roles = new Map<string, string>();
  private membership = new Map<string, string>();
  grants = new Map<string, Map<string, number>>();
  constructor(dir: string | null, binding: string) {
    if (!/^[0-9a-f]{64}$/.test(binding)) throw Error('Invalid binding');
    if (dir === null) {
      this.db = new DatabaseSync(':memory:');
    } else {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, binding + '.db');
      this.db = new DatabaseSync(file);
      chmodSync(file, 0o600);
    }
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;
   CREATE TABLE IF NOT EXISTS policy(singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision TEXT NOT NULL);
   INSERT OR IGNORE INTO policy VALUES(1,hex(randomblob(16)));
   CREATE TABLE IF NOT EXISTS folders(id TEXT PRIMARY KEY, parent TEXT REFERENCES folders(id),name TEXT NOT NULL, UNIQUE(parent,name COLLATE NOCASE));
   CREATE TABLE IF NOT EXISTS grants(client TEXT,folder TEXT REFERENCES folders(id) ON DELETE CASCADE,mode INTEGER NOT NULL CHECK(mode IN(1,2)),PRIMARY KEY(client,folder));
   CREATE TABLE IF NOT EXISTS changes(client TEXT,folder TEXT,previous INTEGER,mode INTEGER,time INTEGER);
   CREATE TABLE IF NOT EXISTS skills(id TEXT PRIMARY KEY, folderId TEXT NOT NULL REFERENCES folders(id),version INTEGER NOT NULL,name TEXT NOT NULL,description TEXT NOT NULL,updatedAt INTEGER,deleted INTEGER NOT NULL);
   CREATE UNIQUE INDEX IF NOT EXISTS live_names ON skills(folderId,name) WHERE deleted=0;
   CREATE TABLE IF NOT EXISTS versions(id TEXT REFERENCES skills(id) ON DELETE CASCADE,version INTEGER,folderId TEXT,path TEXT,markdown TEXT,actor TEXT,action TEXT,message TEXT,time INTEGER,PRIMARY KEY(id,version));
   CREATE TABLE IF NOT EXISTS receipts(actor TEXT,op TEXT,key TEXT,digest TEXT,source TEXT,result TEXT,expires INTEGER,PRIMARY KEY(actor,op,key));
   CREATE INDEX IF NOT EXISTS receipts_expiry ON receipts(expires);`);
    // Preserve each former member's strongest direct grant, never match roles by name.
    if (this.rows("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='roles'").length) {
      try {
        this.db.exec(`BEGIN IMMEDIATE;
          INSERT INTO grants(client,folder,mode)
            SELECT m.client,g.folder,MAX(g.mode) FROM members m JOIN grants g ON g.client=m.role
            GROUP BY m.client,g.folder
            ON CONFLICT(client,folder) DO UPDATE SET mode=MAX(grants.mode,excluded.mode);
          DELETE FROM grants WHERE client IN (SELECT id FROM roles);
          DROP TABLE members;
          DROP TABLE roles;
          UPDATE policy SET revision=hex(randomblob(16));
          COMMIT;`);
      } catch (error) {
        this.db.close();
        throw error;
      }
    }
  }
  rows<T = Args>(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).all(...args) as T[];
  }
  transaction<T>(check: () => void, fn: () => T, ctx?: ViewContext | LocalOperationContext): T {
    check();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.folders = new Map(
        this.rows<Folder>('SELECT * FROM folders ORDER BY name COLLATE NOCASE,id').map((f) => [f.id, f]),
      );
      this.membership.clear();
      this.roles.clear();
      this.clients = [];
      if (ctx && 'callerKey' in ctx) {
        if (ctx.callerRoleKey) this.membership.set(ctx.callerKey, roleSubject(ctx.callerRoleKey));
      } else if (ctx) {
        for (const role of ctx.clientRoles?.() ?? []) this.roles.set(roleSubject(role.key), role.label);
        this.clients = ctx.clients!().map((client) => {
          if (!client.roleKey) return client;
          const roleKey = roleSubject(client.roleKey);
          this.membership.set(client.key, roleKey);
          return { ...client, roleKey };
        });
      }
      this.grants.clear();
      for (const g of this.rows('SELECT * FROM grants ORDER BY client,folder')) {
        if (!this.grants.has(g.client)) this.grants.set(g.client, new Map());
        this.grants.get(g.client)!.set(g.folder, g.mode);
      }
      const result = fn();
      check();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  get revision() {
    // Owner previews depend on live role assignments as well as local folder grants.
    const revision = this.rows<{ revision: string }>('SELECT revision FROM policy')[0].revision;
    return hash([revision, [...this.roles], [...this.membership]]);
  }
  // An old preview must stay stale even if grants are changed and then changed back.
  touchPolicy() {
    this.db.exec('UPDATE policy SET revision=hex(randomblob(16))');
  }
  chain(id: string) {
    const path: Folder[] = [];
    const seen = new Set<string>();
    let current: string | null = id;
    while (current !== null) {
      const f: Folder = this.folders.get(current) ?? missing();
      if (seen.has(f.id)) missing();
      seen.add(f.id);
      path.push(f);
      current = f.parent;
    }
    path.reverse();
    if (path[0]?.id !== 'root') missing();
    return path;
  }
  subjects(actor: string) {
    if (actor === everyone) return [everyone];
    const role = this.membership.get(actor);
    return role ? [everyone, role, actor] : [everyone, actor];
  }
  access(actor: string, id: string, subjects = this.subjects(actor)) {
    let mode = actor === owner ? 2 : 0,
      source = '';
    for (const f of this.chain(id)) {
      for (const subject of subjects) {
        const direct = this.grants.get(subject)?.get(f.id) ?? 0;
        if (direct > mode) {
          mode = direct;
          const via = subject === everyone ? 'All clients' : this.roles.get(subject);
          source = via ? via + ' · ' + f.name : f.name;
        }
      }
    }
    return { mode, source };
  }
  require(actor: string, id: string, edit = false) {
    const { mode } = this.access(actor, id);
    if (!mode) missing();
    if (edit && mode !== 2) throw new Problem(403, 'edits_disabled');
    return modes[mode];
  }
  path(id: string, actor = owner) {
    const chain = this.chain(id);
    const subjects = this.subjects(actor);
    const first = actor === owner ? 0 : chain.findIndex((f) => subjects.some((k) => this.grants.get(k)?.has(f.id)));
    if (first < 0) missing();
    return chain
      .slice(first)
      .map((f) => f.name)
      .join(' / ');
  }
  audience(id: string) {
    // Compare each grant independently. A move must be safe even for future role members.
    return [...new Set([everyone, ...this.grants.keys()])]
      .sort()
      .map((key) => [key, this.access(key, id, [everyone, key]).mode])
      .filter(([, mode]) => mode);
  }
  changeGrant(client: string, id: string, mode: number) {
    this.chain(id);
    if (![0, 1, 2].includes(mode)) throw new Problem(400, 'invalid_mode');
    this.touchPolicy();
    this.db
      .prepare('INSERT INTO changes VALUES(?,?,?,?,?)')
      .run(client, id, this.grants.get(client)?.get(id) ?? 0, mode, Date.now());
    if (mode) this.db.prepare('INSERT OR REPLACE INTO grants VALUES(?,?,?)').run(client, id, mode);
    else this.db.prepare('DELETE FROM grants WHERE client=? AND folder=?').run(client, id);
  }
  folder(id: string, parent: string | null, name: string) {
    this.touchPolicy();
    name = name.trim();
    if (!name.isWellFormed() || !name || name.length > 64 || /[\/\x00-\x1f]/.test(name) || ['.', '..'].includes(name))
      throw new Problem(422, 'invalid_folder');
    if (parent === null) {
      if (id !== 'root' || this.folders.size) missing();
    } else if (id === 'root' || this.chain(parent).some((f) => f.id === id)) throw new Problem(409, 'invalid_move');
    if (this.rows('SELECT 1 FROM folders WHERE parent=? AND name=? COLLATE NOCASE AND id<>?', parent, name, id).length)
      throw new Problem(409, 'name_taken');
    this.db
      .prepare(
        'INSERT INTO folders VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET parent=excluded.parent,name=excluded.name',
      )
      .run(id, parent, name);
    this.folders.set(id, { id, parent, name });
  }
  removeFolder(id: string) {
    this.chain(id);
    if (
      id === 'root' ||
      this.rows('SELECT 1 FROM folders WHERE parent=? UNION SELECT 1 FROM skills WHERE folderId=?', id, id).length
    )
      throw new Problem(409, 'folder_not_empty');
    this.touchPolicy();
    this.db.prepare('DELETE FROM folders WHERE id=?').run(id);
  }
  head(id: string, actor = owner) {
    const row = this.rows<Summary>('SELECT * FROM skills WHERE id=?', id)[0] ?? missing();
    this.require(actor, row.folderId);
    return row;
  }
  snapshot(id: string, v: number) {
    return this.rows<Snapshot>('SELECT * FROM versions WHERE id=? AND version=?', id, v)[0] ?? missing();
  }
  write(actor: string, op: string, a: Args, newId?: string) {
    const now = Date.now();
    this.db.prepare('DELETE FROM receipts WHERE expires<=?').run(now);
    const digest = hash(Object.entries(a).sort());
    const previous = this.rows('SELECT * FROM receipts WHERE actor=? AND op=? AND key=?', actor, op, a.requestId)[0];
    if (previous) {
      const result = JSON.parse(previous.result);
      for (const folder of [previous.source, result.folderId, this.head(result.id, actor).folderId])
        this.require(actor, folder, true);
      if (digest !== previous.digest) throw new Problem(409, 'request_reused');
      return result;
    }
    const old = op === 'createSkill' ? undefined : this.head(a.id, actor);
    if (old?.deleted && op !== 'restore') missing();
    const id = old?.id ?? newId ?? randomUUID(),
      dest = a.folderId ?? old?.folderId ?? missing();
    if (old) this.require(actor, old.folderId, true);
    this.require(actor, dest, true);
    if (
      actor !== owner &&
      old &&
      old.folderId !== dest &&
      hash(this.audience(old.folderId)) !== hash(this.audience(dest))
    )
      throw new Problem(403, 'owner_required');
    if (old && old.version !== a.baseVersion) throw new Problem(409, 'version_conflict', old.version);
    const deleting = op === 'deleteSkill';
    const doc = deleting ? null : parseDocument(a.markdown);
    if (doc) links(doc.markdown);
    const name = doc?.name ?? old!.name,
      description = doc?.description ?? old!.description;
    if (
      !deleting &&
      this.rows('SELECT 1 FROM skills WHERE folderId=? AND name=? AND id<>? AND deleted=0', dest, name, id).length
    )
      throw new Problem(409, 'name_taken');
    const unchanged =
      old && op === 'updateSkill' && old.folderId === dest && this.snapshot(id, old.version).markdown === doc?.markdown;
    const version = (old?.version ?? 0) + (unchanged ? 0 : 1);
    if (!unchanged) {
      this.db
        .prepare(
          `INSERT INTO skills VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
       folderId=excluded.folderId,version=excluded.version,name=excluded.name,description=excluded.description,updatedAt=excluded.updatedAt,deleted=excluded.deleted`,
        )
        .run(id, dest, version, name, description, now, Number(deleting));
      this.db
        .prepare('INSERT INTO versions VALUES(?,?,?,?,?,?,?,?,?)')
        .run(
          id,
          version,
          dest,
          this.path(dest),
          doc?.markdown ?? null,
          actor,
          op === 'restore' ? 'Restored v' + a.from : op,
          a.message ?? '',
          now,
        );
    }
    const result = { id, folderId: dest, version };
    this.db
      .prepare('INSERT INTO receipts VALUES(?,?,?,?,?,?,?)')
      .run(actor, op, a.requestId, digest, old?.folderId ?? dest, JSON.stringify(result), now + 86400000);
    return result;
  }
}
