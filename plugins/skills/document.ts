export class Problem extends Error {
  status: 400 | 403 | 404 | 409 | 413 | 422;
  version?: number;
  constructor(status: Problem['status'], code: string, version?: number) {
    super(code);
    this.status = status;
    this.version = version;
  }
}
export function missing(): never {
  throw new Problem(404, 'unavailable');
}
function invalid(): never {
  throw new Problem(422, 'invalid_document');
}

export function parseDocument(text: string) {
  const markdown = text.replace(/\r\n?/g, '\n');
  if (Buffer.byteLength(markdown) > 32768) throw new Problem(413, 'document_too_large');
  if (!markdown.isWellFormed() || /[\x00-\x08\x0b-\x1f]/.test(markdown)) invalid();
  const lines = markdown.split('\n');
  if (lines[0] !== '---' || lines[3] !== '---' || !lines.slice(4).join('').trim()) invalid();
  const fields = new Map<string, string>();
  for (const line of lines.slice(1, 3)) {
    const match = /^(name|description): +(.+)$/.exec(line);
    if (!match || fields.has(match[1])) invalid();
    let value = match[2].trim();
    if (value.startsWith('"')) {
      try {
        value = JSON.parse(value);
      } catch {
        invalid();
      }
    } else if (/^[!&*#|>'%@\[\]{}`]|^[-?:](?: |$)|: | #/.test(value)) invalid();
    if (!value.trim() || !value.isWellFormed() || /[\x00-\x1f]/.test(value)) invalid();
    fields.set(match[1], value);
  }
  const name = fields.get('name')!,
    description = fields.get('description')!;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64 || description.length > 1024) invalid();
  return { name, description, markdown };
}

export function links(markdown: string, visit?: (id: string, line: number, start: number) => void) {
  const ids = new Set<string>();
  let fence = '',
    span = '';
  for (const [index, line] of markdown.split('\n').slice(4).entries()) {
    if (fence) {
      if (line.trim().startsWith(fence) && [...line.trim()].every((c) => c === fence[0])) fence = '';
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (opening) {
      fence = opening[1];
      span = '';
      continue;
    }
    if (!line.trim()) span = '';
    if (/^(?:    |\t)/.test(line)) continue;
    for (const m of line.matchAll(/`+|(?<![!\\])\[[^\]\n`]*\]\(skill:([^)]*)\)/g)) {
      if (m[0][0] === '`') {
        if (!span) span = m[0];
        else if (span === m[0]) span = '';
        continue;
      }
      if (span) continue;
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(m[1])) throw new Problem(422, 'invalid_link');
      visit?.(m[1], index + 4, m.index + m[0].length - 1 - m[1].length);
      ids.add(m[1]);
    }
  }
  return [...ids];
}
