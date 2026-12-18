import { randomUUID } from 'node:crypto';
import { links, Problem, parseDocument } from './document.ts';
import { Library, owner, type Folder } from './store.ts';

const format = 'skills-library-v1';
const maxBytes = 16 * 1024 * 1024;
type Entry = { id: string; folderId: string; markdown: string };
function invalid(): never {
  throw new Problem(422, 'invalid_copy');
}

export function download(lib: Library) {
  // Emit parents before children so imports can reject cycles and unknown parents in one pass.
  const folders = [...lib.folders.values()]
    .map((f) => ({ folder: f, depth: lib.chain(f.id).length }))
    .sort((a, b) => a.depth - b.depth)
    .map((row) => row.folder);
  const skills = lib.db.prepare(`SELECT s.id,s.folderId,v.markdown FROM skills s
    JOIN versions v ON s.id=v.id AND s.version=v.version WHERE s.deleted=0 ORDER BY s.id`);
  let size = Buffer.byteLength(JSON.stringify({ format, folders, skills: [] }));
  const entries = [];
  for (const entry of skills.iterate()) {
    size += Buffer.byteLength(JSON.stringify(entry)) + Number(entries.length > 0);
    if (size > maxBytes) throw new Problem(413, 'copy_size');
    entries.push(entry);
  }
  const bytes = Buffer.from(JSON.stringify({ format, folders, skills: entries }));
  if (bytes.length > maxBytes) throw new Problem(413, 'copy_size');
  return { kind: 'download' as const, filename: 'skills-library.json', base64: bytes.toString('base64') };
}

// Only rewrite real skill links. UUIDs in code samples and unrelated text are literal.
function remap(markdown: string, ids: Map<string, string>) {
  const lines = markdown.split('\n');
  links(markdown, (id, index, start) => {
    const target = ids.get(id);
    if (target) lines[index] = lines[index].slice(0, start) + target + lines[index].slice(start + id.length);
  });
  return lines.join('\n');
}

export function upload(lib: Library, file?: Uint8Array) {
  if (!file || file.length > maxBytes) invalid();
  let copy: { format: string; folders: Folder[]; skills: Entry[] };
  try {
    copy = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file));
  } catch {
    invalid();
  }
  if (
    copy?.format !== format ||
    !Array.isArray(copy.folders) ||
    !Array.isArray(copy.skills) ||
    copy.folders[0]?.id !== 'root' ||
    copy.folders[0]?.parent !== null
  )
    invalid();

  // A tiny file can encode an extremely deep tree. Bound traversal work before writing it.
  const depths = new Map<string, number>();
  const existing = lib.folders.size > 0;
  const folders = new Map<string, string>();
  for (const f of copy.folders) {
    if (typeof f?.id !== 'string' || !f.id || f.id.length > 80 || folders.has(f.id) || typeof f.name !== 'string')
      invalid();
    const root = f.id === 'root';
    const depth = root ? 1 : (depths.get(f.parent ?? '') ?? invalid()) + 1;
    if (depth > 256) throw new Problem(422, 'copy_depth');
    depths.set(f.id, depth);
    const id = root && !existing ? 'root' : randomUUID();
    const parent = root ? (existing ? 'root' : null) : (folders.get(f.parent ?? '') ?? invalid());
    let name = f.name;
    if (root && existing) {
      let n = 1;
      do {
        name = 'Imported library' + (n === 1 ? '' : ' ' + n);
        n++;
      } while (lib.rows("SELECT 1 FROM folders WHERE parent='root' AND name=? COLLATE NOCASE", name).length);
    }
    lib.folder(id, parent, name);
    folders.set(f.id, id);
  }
  const ids = new Map<string, string>();
  for (const s of copy.skills) {
    if (
      typeof s?.id !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s.id) ||
      ids.has(s.id) ||
      !folders.has(s.folderId) ||
      typeof s.markdown !== 'string'
    )
      invalid();
    ids.set(s.id, randomUUID());
  }
  for (const s of copy.skills) {
    lib.write(
      owner,
      'createSkill',
      {
        folderId: folders.get(s.folderId),
        requestId: randomUUID(),
        markdown: remap(parseDocument(s.markdown).markdown, ids),
        message: 'Imported',
      },
      ids.get(s.id)!,
    );
  }
  return folders.get('root')!;
}
