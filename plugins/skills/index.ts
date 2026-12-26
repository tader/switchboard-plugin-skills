import { randomUUID } from 'node:crypto';
import type { LocalResult, LocalOperation, LocalOperationContext, PluginContext } from './types/api.d.ts';
import { Problem, links, missing } from './document.ts';
import { Library, hash, type Args, type Summary } from './store.ts';
import { makeView } from './view.ts';

const str = { type: 'string' },
  id = { ...str, minLength: 1, maxLength: 80 },
  integer = { type: 'integer' },
  baseVersion = { ...integer, minimum: 1 };
const closed = (properties: Args, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const page = { limit: { ...integer, minimum: 1, maximum: 50 }, cursor: id };
const write = { requestId: { ...id, minLength: 8 }, message: { ...str, maxLength: 200 } };
const mode = { ...str, enum: ['Read', 'Edit'] };
const summary = {
  id,
  folderId: id,
  name: str,
  description: str,
  version: integer,
  updatedAt: integer,
  path: str,
  mode,
};
const pageOf = (fields: Args) =>
  closed({ items: { type: 'array', items: closed(fields) }, nextCursor: str }, ['items']);
const receipt = closed({ id, folderId: id, version: integer });

function read(lib: Library, op: string, a: Args, actor: string) {
  function describe(s: Summary) {
    const { deleted, ...rest } = s;
    return { ...rest, mode: lib.require(actor, s.folderId), path: lib.path(s.folderId, actor) };
  }
  if (op === 'getSkill') {
    const s = lib.head(a.id, actor);
    if (s.deleted) missing();
    const markdown = lib.snapshot(s.id, s.version).markdown!;
    return { ...describe(s), markdown, links: links(markdown) };
  }
  const visible = new Set([...lib.folders.keys()].filter((f) => lib.access(actor, f).mode > 0));
  const { cursor, ...filters } = a;
  const items: Args[] = [];
  if (op === 'listFolders') {
    if (a.parentId) lib.require(actor, a.parentId);
    for (const folder of visible) {
      const { id, parent, name } = lib.folders.get(folder)!;
      if (a.parentId ? parent === a.parentId : !parent || !visible.has(parent))
        items.push({ id, name, mode: lib.require(actor, id) });
    }
  } else {
    if (a.folderId) lib.require(actor, a.folderId);
    const folders = [...visible].filter((f) => !a.folderId || lib.chain(f).some((x) => x.id === a.folderId));
    const query = a.query?.trim().toLowerCase() ?? '';
    for (const s of lib.rows<Summary>(
      'SELECT * FROM skills WHERE deleted=0 AND folderId IN (SELECT value FROM json_each(?)) ORDER BY name,id',
      JSON.stringify(folders),
    )) {
      if ((s.name + ' ' + s.description).toLowerCase().includes(query)) items.push(describe(s));
    }
  }
  const signature = hash([actor, op, Object.entries(filters).sort(), items]);
  const offset = cursor ? Number(cursor.split('.')[0]) : 0;
  if (
    cursor &&
    (!Number.isSafeInteger(offset) ||
      offset <= 0 ||
      offset >= items.length ||
      cursor !== offset + '.' + hash([signature, offset]))
  )
    throw new Problem(409, 'stale_cursor');
  const batch: Args[] = [];
  let bytes = 0;
  for (const item of items.slice(offset, offset + (a.limit ?? 25))) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > 90000) break;
    batch.push(item);
  }
  if (!batch.length && items.length > offset) throw new Problem(413, 'path_too_long');
  const next = offset + batch.length;
  return { items: batch, ...(next < items.length ? { nextCursor: next + '.' + hash([signature, next]) } : {}) };
}

export function readOperation(id: string) {
  const readOnly = ['listFolders', 'listSkills', 'getSkill'].includes(id);
  if (!readOnly && !['createSkill', 'updateSkill', 'deleteSkill'].includes(id)) throw Error('Unknown operation');
  return readOnly;
}

export function runOperation(lib: Library, id: string, input: Args, context: LocalOperationContext): LocalResult {
  const readOnly = readOperation(id);
  const { callerKey, checkAccess } = context;
  checkAccess();
  try {
    const data = lib.transaction(
      checkAccess,
      () => (readOnly ? read(lib, id, input, callerKey) : lib.write(callerKey, id, input)),
      context,
    );
    return { status: id === 'createSkill' ? 201 : 200, data };
  } catch (e) {
    if (e instanceof Problem) return { status: e.status, code: e.message, version: e.version };
    throw e;
  }
}

export default function setup(ctx: PluginContext) {
  if (ctx.capabilities?.localOperations !== 1 || ctx.capabilities.connectionViews !== 1)
    throw Error('Update Switchboard to enable local operations and connection views.');
  const stores = new Map<string, Library>();
  function open(key: string) {
    if (!stores.has(key)) stores.set(key, new Library(ctx.dataDir, key));
    return stores.get(key)!;
  }
  const localOperations = operations(open);
  return {
    services: [
      {
        id: 'skills',
        name: 'Skills',
        icon: 'icon.svg',
        views: [makeView(open, ctx.capabilities.viewControls === 1, ctx.capabilities.viewSelectors === 1)],
        localOperations,
        authMethods: [
          {
            id: 'library',
            name: 'Local library',
            connect({ connection }) {
              return {
                credentials: {},
                account: { id: connection?.account?.id ?? randomUUID(), label: 'Local library' },
              };
            },
            connectionPolicyTarget(c) {
              return c.account?.id;
            },
            beforeDelete(_connection, binding) {
              if (!binding) throw Error('Missing library binding');
              const lib = open(binding.storageKey);
              if (lib.rows('SELECT 1 FROM folders LIMIT 1').length)
                throw Error('Purge the library in Skills before disconnecting.');
            },
            authorize() {
              throw Error('Use local operations');
            },
          },
        ],
      },
    ],
    dispose() {
      for (const lib of stores.values()) lib.db.close();
      stores.clear();
    },
  } satisfies import('./types/api.d.ts').PluginInstance;
}

export function operations(open: (key: string) => Library) {
  function operation(
    id: string,
    summary: string,
    inputSchema: Args,
    outputSchema: Args,
    readOnly = true,
  ): LocalOperation {
    return {
      id,
      summary,
      inputSchema,
      outputSchema,
      readOnly,
      run(input, context: LocalOperationContext) {
        context.checkAccess();
        return runOperation(open(context.storageKey), id, input, context);
      },
    };
  }
  const localOperations = [
    operation(
      'listFolders',
      'List visible entry folders or immediate children of parentId. Continue with nextCursor.',
      closed({ ...page, parentId: id }, []),
      pageOf({ id, name: str, mode }),
    ),
    operation(
      'listSkills',
      'Find current instructions by name or description recursively. Omit folderId for all shared folders. Pass nextCursor as cursor.',
      closed({ ...page, folderId: id, query: { ...str, maxLength: 256 } }, []),
      pageOf(summary),
    ),
    operation(
      'getSkill',
      'Read one SKILL.md and its linked IDs. Resolve each permitted link with getSkill.',
      closed({ id }),
      closed({ ...summary, markdown: str, links: { type: 'array', items: id } }),
    ),
    operation(
      'createSkill',
      'Create one SKILL.md in a writable folder. Supply a unique requestId and name and description front matter.',
      closed({ ...write, folderId: id, markdown: str }, ['requestId', 'folderId', 'markdown']),
      receipt,
      false,
    ),
    operation(
      'updateSkill',
      'Replace the complete document at baseVersion. Optional folderId moves it. Use a fresh requestId per edit.',
      closed({ ...write, id, baseVersion, markdown: str, folderId: id }, [
        'requestId',
        'id',
        'baseVersion',
        'markdown',
      ]),
      receipt,
      false,
    ),
    operation(
      'deleteSkill',
      'Soft-delete at baseVersion using a unique requestId. Only the owner can restore.',
      closed({ ...write, id, baseVersion }, ['requestId', 'id', 'baseVersion']),
      receipt,
      false,
    ),
  ];
  return localOperations;
}
