/**
 * RFC 6902 JSON Patch (with RFC 6901 JSON Pointer) for applying record deltas (#349).
 *
 * `applyJsonPatch` never mutates its input: it works on a structured clone and
 * returns the patched copy, so a patch that fails half-way leaves the caller's
 * cached state untouched (all-or-nothing, as RFC 6902 §5 requires).
 *
 * Complexity: O(p · d) for p operations on a document of depth d, plus one
 * O(n) clone of the n-node document.
 */

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonPatchOperation =
  | { op: 'add'; path: string; value: JsonValue }
  | { op: 'remove'; path: string }
  | { op: 'replace'; path: string; value: JsonValue }
  | { op: 'move'; from: string; path: string }
  | { op: 'copy'; from: string; path: string }
  | { op: 'test'; path: string; value: JsonValue };

export class JsonPatchError extends Error {
  constructor(
    message: string,
    /** Index of the operation that failed. */
    readonly operationIndex: number,
  ) {
    super(message);
    this.name = 'JsonPatchError';
  }
}

/** Forbidden segments that would let a patch reach `Object.prototype`. */
const UNSAFE_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/** Splits a JSON Pointer into unescaped reference tokens (RFC 6901 §3–4). */
export function parseJsonPointer(pointer: string): string[] {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) {
    throw new Error(`Invalid JSON Pointer "${pointer}": must be empty or start with "/".`);
  }
  return pointer
    .slice(1)
    .split('/')
    .map((token) => {
      if (/~[^01]|~$/.test(token)) {
        throw new Error(`Invalid JSON Pointer "${pointer}": bad "~" escape.`);
      }
      return token.replace(/~1/g, '/').replace(/~0/g, '~');
    });
}

function isObject(value: unknown): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function arrayIndex(token: string, length: number, allowEnd: boolean): number {
  if (allowEnd && token === '-') return length;
  if (!/^(0|[1-9][0-9]*)$/.test(token)) {
    throw new Error(`"${token}" is not a valid array index.`);
  }
  const index = Number(token);
  const max = allowEnd ? length : length - 1;
  if (index > max) throw new Error(`Array index ${index} is out of bounds.`);
  return index;
}

function assertSafe(tokens: string[]): void {
  for (const token of tokens) {
    if (UNSAFE_SEGMENTS.has(token)) {
      throw new Error(`Path segment "${token}" is not allowed.`);
    }
  }
}

/** Resolves the container that holds the final token of `tokens`. */
function resolveParent(doc: JsonValue, tokens: string[]): JsonValue {
  let node: JsonValue = doc;
  for (const token of tokens.slice(0, -1)) {
    if (Array.isArray(node)) {
      node = node[arrayIndex(token, node.length, false)]!;
    } else if (isObject(node) && Object.prototype.hasOwnProperty.call(node, token)) {
      node = node[token]!;
    } else {
      throw new Error(`Path segment "${token}" does not exist.`);
    }
  }
  return node;
}

function getValue(doc: JsonValue, pointer: string): JsonValue {
  const tokens = parseJsonPointer(pointer);
  assertSafe(tokens);
  if (tokens.length === 0) return doc;
  const parent = resolveParent(doc, tokens);
  const last = tokens[tokens.length - 1]!;
  if (Array.isArray(parent)) return parent[arrayIndex(last, parent.length, false)]!;
  if (isObject(parent) && Object.prototype.hasOwnProperty.call(parent, last)) return parent[last]!;
  throw new Error(`Path "${pointer}" does not exist.`);
}

/** Returns the new document (the root may be replaced). */
function addValue(doc: JsonValue, pointer: string, value: JsonValue): JsonValue {
  const tokens = parseJsonPointer(pointer);
  assertSafe(tokens);
  if (tokens.length === 0) return value;
  const parent = resolveParent(doc, tokens);
  const last = tokens[tokens.length - 1]!;
  if (Array.isArray(parent)) {
    parent.splice(arrayIndex(last, parent.length, true), 0, value);
  } else if (isObject(parent)) {
    parent[last] = value;
  } else {
    throw new Error(`Cannot add "${pointer}": parent is not a container.`);
  }
  return doc;
}

function removeValue(doc: JsonValue, pointer: string): JsonValue {
  const tokens = parseJsonPointer(pointer);
  assertSafe(tokens);
  if (tokens.length === 0) throw new Error('Cannot remove the document root.');
  const parent = resolveParent(doc, tokens);
  const last = tokens[tokens.length - 1]!;
  if (Array.isArray(parent)) {
    parent.splice(arrayIndex(last, parent.length, false), 1);
  } else if (isObject(parent) && Object.prototype.hasOwnProperty.call(parent, last)) {
    delete parent[last];
  } else {
    throw new Error(`Cannot remove "${pointer}": it does not exist.`);
  }
  return doc;
}

/** Structural equality used by the `test` operation (RFC 6902 §4.6). */
export function jsonEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => jsonEqual(item, b[i]!));
  }
  if (isObject(a) && isObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (key) => Object.prototype.hasOwnProperty.call(b, key) && jsonEqual(a[key]!, b[key]!),
    );
  }
  return false;
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/**
 * Applies `patch` to a copy of `document` and returns the result.
 * Throws {@link JsonPatchError} on the first operation that cannot be applied;
 * `document` is never modified.
 */
export function applyJsonPatch<T>(document: T, patch: readonly JsonPatchOperation[]): T {
  if (!Array.isArray(patch)) {
    throw new JsonPatchError('A JSON Patch must be an array of operations.', -1);
  }
  let doc = clone(document) as unknown as JsonValue;

  patch.forEach((operation, index) => {
    try {
      switch (operation.op) {
        case 'add':
          if (!('value' in operation)) throw new Error('"add" requires a value.');
          doc = addValue(doc, operation.path, clone(operation.value));
          break;
        case 'remove':
          doc = removeValue(doc, operation.path);
          break;
        case 'replace':
          if (!('value' in operation)) throw new Error('"replace" requires a value.');
          getValue(doc, operation.path); // target must exist
          if (operation.path === '') {
            doc = clone(operation.value);
          } else {
            doc = removeValue(doc, operation.path);
            doc = addValue(doc, operation.path, clone(operation.value));
          }
          break;
        case 'move': {
          if (operation.path !== operation.from && operation.path.startsWith(`${operation.from}/`)) {
            throw new Error('Cannot move a value into one of its own children.');
          }
          const value = getValue(doc, operation.from);
          doc = removeValue(doc, operation.from);
          doc = addValue(doc, operation.path, value);
          break;
        }
        case 'copy':
          doc = addValue(doc, operation.path, clone(getValue(doc, operation.from)));
          break;
        case 'test':
          if (!jsonEqual(getValue(doc, operation.path), operation.value)) {
            throw new Error(`Test failed at "${operation.path}".`);
          }
          break;
        default:
          throw new Error(`Unknown operation "${(operation as { op?: unknown }).op}".`);
      }
    } catch (err) {
      if (err instanceof JsonPatchError) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      throw new JsonPatchError(`Patch operation ${index} (${operation.op}) failed: ${reason}`, index);
    }
  });

  return doc as unknown as T;
}
