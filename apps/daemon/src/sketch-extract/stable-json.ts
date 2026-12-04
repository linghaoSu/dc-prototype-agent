/**
 * Byte-stable JSON: object keys sorted by code unit, `undefined` members
 * dropped, `-0` written as `0`, non-finite numbers rejected. Arrays keep their
 * order — callers sort them when they are built, so the order is a decision
 * the extractor makes, not an accident of iteration.
 */
export function stableStringify(value: unknown, indent: number = 2): string {
  return `${write(value, indent, 0)}\n`;
}

function write(value: unknown, indent: number, depth: number): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number': {
      if (!Number.isFinite(value)) throw new TypeError(`stableStringify: non-finite number ${value}`);
      return Object.is(value, -0) ? '0' : JSON.stringify(value);
    }
    case 'object':
      break;
    default:
      throw new TypeError(`stableStringify: unsupported ${typeof value}`);
  }
  const pad = indent > 0 ? `\n${' '.repeat(indent * (depth + 1))}` : '';
  const close = indent > 0 ? `\n${' '.repeat(indent * depth)}` : '';
  const sep = indent > 0 ? ': ' : ':';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((item) => `${pad}${item === undefined ? 'null' : write(item, indent, depth + 1)}`);
    return `[${items.join(',')}${close}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  if (keys.length === 0) return '{}';
  const members = keys.map((key) => `${pad}${JSON.stringify(key)}${sep}${write(record[key], indent, depth + 1)}`);
  return `{${members.join(',')}${close}}`;
}
