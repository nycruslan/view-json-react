import { displayPointer, toJsonPointer } from './path.js';
import type { JsonPath, JsonPathSegment, KeyComparator, StringifyOptions, ValueType } from './types.js';

type SpecialKind = 'accessor' | 'hole' | 'unavailable';
interface SpecialValue {
  label?: string;
  error?: Error;
}

// Keep sentinels private without reading a property from an arbitrary input.
const specialKinds = new WeakMap<object, SpecialKind>();
const special = (kind: SpecialKind, value: SpecialValue = {}): SpecialValue => {
  specialKinds.set(value, kind);
  return value;
};

// Unlike instanceof, bound both cycles and traps returning a fresh proxy on every hop.
function* prototypeChain(current: object | null) {
  const seen = new Set<object>();
  while (current && seen.size < 100 && !seen.has(current)) {
    yield current;
    seen.add(current);
    current = Reflect.getPrototypeOf(current);
  }
}

const dataString = (value: object, key: 'name' | 'message'): string | undefined => {
  for (const current of prototypeChain(value)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(current, key);
    if (descriptor) return typeof descriptor.value === 'string' ? descriptor.value : undefined;
  }
  return undefined;
};

const safely = (read: () => string, fallback: string): string => {
  try {
    return read();
  } catch {
    return fallback;
  }
};

const toError = (reason: unknown): Error => new Error(safely(() => {
  if (classifyValue(reason) === 'error') return dataString(reason as object, 'message') ?? 'Unknown error';
  return typeof reason === 'string' ? reason : 'Unknown error';
}, 'Unknown error'));

export const classifyValue = (value: unknown): ValueType => {
  if (value === null) return 'null';
  if (typeof value !== 'object') return typeof value;
  try {
    const kind = specialKinds.get(value);
    if (kind) return kind;
    if (Array.isArray(value)) return 'array';
    if (ArrayBuffer.isView(value)) return 'typed-array';
    for (const prototype of prototypeChain(Reflect.getPrototypeOf(value))) {
      if (prototype === Date.prototype) return 'date';
      if (prototype === RegExp.prototype) return 'regexp';
      if (prototype === Map.prototype) return 'map';
      if (prototype === Set.prototype) return 'set';
      if (prototype === Error.prototype) return 'error';
    }
    return 'object';
  } catch {
    return 'unavailable';
  }
};

export const isExpandableType = (type: ValueType): boolean =>
  type === 'array' || type === 'object';

export const boundedInteger = (value: number | undefined, fallback: number, minimum = 0): number =>
  value === undefined || !Number.isFinite(value) ? fallback : Math.max(minimum, Math.floor(value));

interface CollectionEntry {
  key: JsonPathSegment;
  value: unknown;
}

interface CollectionInspection {
  entries: CollectionEntry[];
  size: number;
  hasMore: boolean;
  error?: Error;
}

const readEntry = (object: object, key: JsonPathSegment): CollectionEntry => {
  try {
    const descriptor = Reflect.getOwnPropertyDescriptor(object, key);
    if (!descriptor) return { key, value: special('hole') };
    if ('value' in descriptor) return { key, value: descriptor.value };
    const label = [descriptor.get && 'Getter', descriptor.set && 'Setter'].filter(Boolean).join('/');
    return { key, value: special('accessor', { label }) };
  } catch (error) {
    return { key, value: special('unavailable', { error: toError(error) }) };
  }
};

// JS's default sort compares UTF-16 units, which misorders supplementary characters.
const compareCodePoints = (a: string, b: string): number => {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const difference = a.codePointAt(i)! - b.codePointAt(i)!;
    if (difference) return difference;
  }
  return a.length - b.length;
};

const arrayLength = (object: object): number => {
  const length: unknown = Reflect.getOwnPropertyDescriptor(object, 'length')?.value;
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > 0xffff_ffff) {
    throw new Error('Invalid array length');
  }
  return length;
};

// Enumerate keys for size/order, but only read values when the traversal reaches them.
export const openCollection = (object: object, sortKeys?: boolean | KeyComparator) => {
  try {
    const keys = Array.isArray(object) ? undefined : Object.keys(object);
    if (sortKeys) keys?.sort(sortKeys === true ? compareCodePoints : sortKeys);
    return {
      size: keys?.length ?? arrayLength(object),
      read: (index: number) => readEntry(object, keys ? keys[index] : index),
    };
  } catch (error) {
    return { size: 0, error: toError(error) };
  }
};

export const inspectCollection = (
  value: unknown,
  limit = Number.POSITIVE_INFINITY,
): CollectionInspection => {
  const entries: CollectionEntry[] = [];
  if (!isExpandableType(classifyValue(value))) return { entries, size: 0, hasMore: false };
  const collection = openCollection(value as object);
  const { size, error } = collection;
  if (error) {
    entries.push({ key: '[error]', value: special('unavailable', { error }) });
    return { entries, size, hasMore: false, error };
  }
  const count = Math.min(size, Math.floor(limit));
  for (let i = 0; i < count; i++) entries.push(collection.read(i));
  return { entries, size, hasMore: entries.length < size };
};

// Invoke only the built-in getter, never a shadowing property on the input.
const intrinsic = (prototype: object, key: PropertyKey, value: unknown): unknown =>
  Reflect.getOwnPropertyDescriptor(prototype, key)?.get?.call(value);

const formatRegExp = (value: unknown): string => {
  const flags = ['hasIndices', 'global', 'ignoreCase', 'multiline', 'dotAll', 'unicode', 'unicodeSets', 'sticky']
    .map((key, index) => intrinsic(RegExp.prototype, key, value) ? 'dgimsuvy'[index] : '')
    .join('');
  return `/${intrinsic(RegExp.prototype, 'source', value)}/${flags}`;
};

export const formatValue = (
  value: unknown,
  type = classifyValue(value),
  referencePointer?: string,
): string => {
  switch (type) {
    case 'string': return JSON.stringify(value);
    case 'number': return Object.is(value, -0) ? '-0' : String(value);
    case 'bigint': return `${String(value)}n`;
    case 'function':
      return safely(() => {
        const name = dataString(value as object, 'name');
        return name ? `[Function ${name}]` : '[Function]';
      }, '[Function]');
    case 'date': return safely(() => Date.prototype.toISOString.call(value), 'Invalid Date');
    case 'regexp': return safely(() => formatRegExp(value), '[RegExp]');
    case 'map': return safely(() => `Map(${intrinsic(Map.prototype, 'size', value)})`, 'Map');
    case 'set': return safely(() => `Set(${intrinsic(Set.prototype, 'size', value)})`, 'Set');
    case 'error':
      return safely(() => {
        const error = value as Error;
        return `${dataString(error, 'name') || 'Error'}: ${dataString(error, 'message') ?? ''}`;
      }, 'Error');
    case 'typed-array':
      return safely(() => {
        const prototype = Object.getPrototypeOf(Uint8Array.prototype);
        const name = intrinsic(prototype, Symbol.toStringTag, value);
        return name ? `${name}(${intrinsic(prototype, 'length', value)})`
          : `DataView(${intrinsic(DataView.prototype, 'byteLength', value)})`;
      }, 'TypedArray');
    case 'accessor': return `[${(value as SpecialValue).label || 'Accessor'}]`;
    case 'hole': return '<empty>';
    case 'unavailable': {
      const error = specialKinds.has(value as object) && (value as SpecialValue).error;
      return error ? `[Unavailable: ${error.message}]` : '[Unavailable]';
    }
    case 'reference': return `[Reference → ${displayPointer(referencePointer || '')}]`;
    case 'array': return `Array(${safely(() => String(arrayLength(value as object)), '?')})`;
    case 'object': return 'Object';
    default: return String(value);
  }
};

export const stringifyValue = (value: unknown, options: StringifyOptions = {}): string => {
  const maxDepth = boundedInteger(options.maxDepth, 100);
  const maxBreadth = boundedInteger(options.maxBreadth, 10_000);
  let remaining = boundedInteger(options.maxNodes, 100_000);
  const ancestors = new Map<object, string>();

  const normalize = (input: unknown, path: JsonPath): unknown => {
    if (remaining-- <= 0) return '[Maximum node count reached]';
    const replacement = options.redact?.(path, input);
    if (replacement === true) return '[Redacted]';
    if (typeof replacement === 'string') return replacement;

    const type = classifyValue(input);
    if (type === 'string' || type === 'boolean' || type === 'null') return input;
    if (type === 'number' && Number.isFinite(input) && !Object.is(input, -0)) return input;
    if (!isExpandableType(type)) return formatValue(input, type);
    if (path.length >= maxDepth) return '[Maximum depth reached]';
    const object = input as object;
    const reference = ancestors.get(object);
    if (reference !== undefined) return formatValue(input, 'reference', reference);

    const collection = openCollection(object);
    if (collection.error) return `[Unavailable: ${collection.error.message}]`;
    ancestors.set(object, toJsonPointer(path));
    const result: Record<string, unknown> | unknown[] = type === 'array' ? [] : Object.create(null);
    const count = Math.min(collection.size, maxBreadth);
    for (let i = 0; i < count && remaining >= 0; i++) {
      const entry = collection.read(i);
      const child = normalize(entry.value, [...path, entry.key]);
      if (Array.isArray(result)) result.push(child);
      else result[entry.key] = child;
    }
    ancestors.delete(object);
    if (remaining >= 0 && count < collection.size) {
      const omitted = collection.size - count;
      if (Array.isArray(result)) result.push(`[${omitted} more items]`);
      else {
        let key = '…';
        while (Object.hasOwn(result, key)) key += '…';
        result[key] = `[${omitted} more properties]`;
      }
    }
    return result;
  };

  return JSON.stringify(normalize(value, []), null, boundedInteger(options.space, 2));
};
