import { operations } from './index.ts';
import { execute, initialize, migrate, withLibrary, persistentView, type Persistent } from './persistent.ts';
import type { LocalClient, LocalClientRole, ViewValues } from './types/api.d.ts';

type Invocation =
  | { action: 'describe' }
  | { action: 'migrate'; storageKey: string; method: string }
  | { action: 'initialize'; storageKey: string }
  | { action: 'canDisconnect'; storageKey: string }
  | {
      action: 'local';
      operation: string;
      input: ViewValues;
      storageKey: string;
      callerKey: string;
      callerRoleKey?: string;
    }
  | ({ view: string; storageKey: string; clients: LocalClient[]; clientRoles: LocalClientRole[] } & (
      | { action: 'render'; query: ViewValues }
      | { action: 'command'; command: string; input: ViewValues; intentId: string }
    ));

export default async function isolated(ctx: { storage: { persistent: Persistent } }, args: Invocation) {
  const storage = ctx.storage.persistent;
  const view = persistentView(storage, false, false);
  if (args.action === 'describe') {
    const localOperations = operations(() => {
      throw Error('Unbound operation');
    });
    return { name: 'Skills', initializeStorage: true, protectDisconnect: true, localOperations, views: [view] };
  }
  if (args.action === 'migrate') {
    if (args.method !== 'library') throw Error('Unsupported source');
    await migrate(storage, './legacy', args.storageKey);
    return true;
  }
  if (args.action === 'initialize') {
    await initialize(storage, args.storageKey);
    return true;
  }
  if (args.action === 'canDisconnect') {
    return withLibrary(storage, args.storageKey, false, (lib) => !lib.rows('SELECT 1 FROM folders LIMIT 1').length);
  }
  // The host checks access on each storage call and terminates revoked workers.
  const signal = new AbortController().signal;
  const checkAccess = () => signal.throwIfAborted();
  if (args.action === 'local') {
    const { storageKey, callerKey, callerRoleKey } = args;
    return execute(storage, args.operation, args.input, { storageKey, callerKey, callerRoleKey, signal, checkAccess });
  }
  if (args.view !== view.id || !Array.isArray(args.clients) || !Array.isArray(args.clientRoles))
    throw Error('Missing owner context');
  const owner = {
    binding: { id: args.storageKey, storageKey: args.storageKey, methodId: 'library', serviceId: 'skills' },
    clients: () => args.clients,
    clientRoles: () => args.clientRoles,
    signal,
    checkAccess,
    async request(): Promise<Response> {
      throw Error('No network');
    },
  };
  if (args.action === 'render') return view.render(args.query, owner);
  if (args.action !== 'command' || !Object.hasOwn(view.commands, args.command)) throw Error('Unknown command');
  return view.commands[args.command].run(args.input, { ...owner, intentId: args.intentId });
}
