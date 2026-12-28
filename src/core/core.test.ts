import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  buildVisibleTree,
  classifyValue,
  collectDefaultExpandedPaths,
  formatJsonPath,
  formatValue,
  inspectCollection,
  searchTree,
  stringifyValue,
  toJsonPointer,
} from './index.js';

describe('JSON paths', () => {
  it('encodes JSON Pointer and JSONPath without ambiguity', () => {
    const path = ['users', 0, 'a/b~c', ''] as const;
    expect(toJsonPointer(path)).toBe('/users/0/a~1b~0c/');
    expect(formatJsonPath(path)).toBe('$.users[0]["a/b~c"][""]');
  });
});

describe('value inspection', () => {
  it('formats JavaScript values without pretending they are JSON', () => {
    expect(formatValue(-0)).toBe('-0');
    expect(formatValue(Number.NaN)).toBe('NaN');
    expect(formatValue(12n)).toBe('12n');
    expect(formatValue(new Date('2024-01-01T00:00:00Z'))).toBe(
      '2024-01-01T00:00:00.000Z',
    );
    expect(formatValue(new Uint32Array(2))).toBe('Uint32Array(2)');
    expect(formatValue(new DataView(new ArrayBuffer(8)))).toBe('DataView(8)');
    expect(formatValue(runInNewContext('new DataView(new ArrayBuffer(8))'))).toBe('DataView(8)');
  });

  it('ignores shadowed built-in properties and methods during display, search and copy', () => {
    let calls = 0;
    const cases = [
      [new Date(0), 'toISOString', '1970-01-01T00:00:00.000Z'],
      [/abc/gi, 'global', '/abc/gi'],
      [new Map(), 'size', 'Map(0)'],
      [new Set([1]), 'size', 'Set(1)'],
      [new TypeError('private'), 'message', 'TypeError: '],
      [new Uint8Array(2), 'length', 'Uint8Array(2)'],
      [() => {}, 'name', '[Function]'],
    ] as const;
    for (const [input, key, expected] of cases) {
      Object.defineProperty(input, key, { get() { calls++; throw new Error('private'); } });
      expect(formatValue(input)).toBe(expected);
      expect(searchTree(input, 'private').matches.size).toBe(0);
      expect(JSON.parse(stringifyValue(input))).toBe(expected);
    }
    expect(calls).toBe(0);
  });

  it('handles sparse arrays and isolates throwing descriptors without reading values directly', () => {
    const input = new Proxy([, 1, 2], {
      get: () => { throw new Error('unexpected read'); },
      getOwnPropertyDescriptor(target, key) {
        if (key === '1') throw new Error('blocked');
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(inspectCollection(input, 2)).toMatchObject({ size: 3, hasMore: true });
    expect(JSON.parse(stringifyValue(input))).toEqual(['<empty>', '[Unavailable: blocked]', 2]);
    expect(formatValue(input)).toBe('Array(3)');
    expect(inspectCollection(null).entries).toEqual([]);
    expect(inspectCollection(new Proxy({}, { ownKeys() { throw 'denied'; } })).error?.message)
      .toBe('denied');
  });

  it('never coerces a forged array length returned by a proxy', () => {
    let coerced = false;
    const length = { get [Symbol.toPrimitive]() { coerced = true; return () => 1; } };
    const input = new Proxy([], {
      getOwnPropertyDescriptor: () => ({ value: length, writable: true, configurable: false }),
    });
    expect(formatValue(input)).toBe('Array(?)');
    expect(buildVisibleTree(input).rows[0].error).toBeDefined();
    expect(coerced).toBe(false);
  });

  it('enforces the array length boundary without enumerating a huge input', () => {
    const invalid = new Proxy([], {
      getOwnPropertyDescriptor: () => ({ value: 2 ** 32, writable: true, configurable: false }),
    });
    expect(formatValue(invalid)).toBe('Array(?)');
    expect(inspectCollection(invalid, 0).error).toBeDefined();
    expect(inspectCollection(new Array(2 ** 32 - 1), 0).size).toBe(2 ** 32 - 1);
  });

  it('preserves inherited error names without invoking accessors', () => {
    class ServerError extends TypeError {}
    const error = new ServerError('failure');
    expect(formatValue(error)).toBe('TypeError: failure');
    let reads = 0;
    Object.defineProperty(ServerError.prototype, 'name', { get() { reads++; return 'private'; } });
    expect(formatValue(error)).toBe('Error: failure');
    expect(reads).toBe(0);
  });

  it('preserves inherited error messages across display, copying and reflection failures', () => {
    class ServiceError extends TypeError {}
    ServiceError.prototype.message = 'service unavailable';
    const error = new ServiceError();
    const blocked = new Proxy({}, { ownKeys() { throw error; } });
    expect(formatValue(error)).toBe('TypeError: service unavailable');
    expect(JSON.parse(stringifyValue(error))).toBe('TypeError: service unavailable');
    expect(searchTree(error, 'service unavailable').matches.has('')).toBe(true);
    expect(inspectCollection(blocked).error?.message).toBe('service unavailable');
    expect(JSON.parse(stringifyValue(blocked))).toBe('[Unavailable: service unavailable]');

    let reads = 0;
    Object.defineProperty(error, 'message', { get() { reads++; return 'private'; } });
    expect(formatValue(error)).toBe('TypeError: ');
    expect(JSON.parse(stringifyValue(error))).toBe('TypeError: ');
    expect(inspectCollection(blocked).error?.message).toBe('Unknown error');
    expect(reads).toBe(0);
  });

  it.each(['repeated', 'fresh'])('bounds %s proxy prototypes during inspection', mode => {
    let hops = 0;
    const handler: ProxyHandler<object> = {
      getPrototypeOf() {
        // Fail safely even if a regression removes the traversal bound.
        if (++hops > 256) throw new Error('test safety stop');
        if (hops === 1) return Error.prototype;
        return mode === 'fresh' ? new Proxy({}, handler) : error;
      },
    };
    const error = new Proxy({}, handler);
    const blocked = new Proxy({}, { ownKeys() { throw error; } });
    expect(inspectCollection(blocked).error?.message).toBe('Unknown error');
    expect(hops).toBeLessThan(256);
    expect(classifyValue(error)).toBe('object');
    expect(hops).toBeLessThan(256);
  });

  it('does not crash on revoked proxies', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(classifyValue(proxy)).toBe('unavailable');
    expect(formatValue(proxy)).toBe('[Unavailable]');
  });
});

describe('tree building', () => {
  it('builds visible rows and detects cycles', () => {
    const data: { name: string; self?: unknown } = { name: 'root' };
    data.self = data;

    const result = buildVisibleTree(data, { isExpanded: () => true });
    expect(result.rows.map(row => row.pointer)).toEqual(['', '/name', '/self']);
    expect(result.rows[2]).toMatchObject({
      type: 'reference',
      referencePointer: '',
      expandable: false,
    });
  });

  it('normalizes errors from throwing reflection traps', () => {
    const unprintable = Object.create(null) as { [Symbol.toPrimitive]?: () => never };
    unprintable[Symbol.toPrimitive] = () => {
      throw new Error('cannot stringify');
    };
    const data = new Proxy({}, {
      ownKeys() {
        throw unprintable;
      },
    });

    const result = buildVisibleTree(data, { isExpanded: () => true });
    expect(result.rows[0]).toMatchObject({
      expandable: false,
      error: { message: 'Unknown error' },
    });
    expect(stringifyValue(data)).toBe('"[Unavailable: Unknown error]"');
  });

  it('does not invoke property getters', () => {
    let getterCalls = 0;
    const data: Record<string, unknown> = {};
    Object.defineProperty(data, 'secret', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 'should not run';
      },
    });

    const result = buildVisibleTree(data, { isExpanded: () => true });
    expect(getterCalls).toBe(0);
    expect(result.rows[1].type).toBe('accessor');
    expect(formatValue(result.rows[1].value)).toBe('[Getter]');
  });

  it('renders repeated sibling references independently', () => {
    const shared = { value: 1 };
    const result = buildVisibleTree(
      { first: shared, second: shared },
      { isExpanded: () => true },
    );

    expect(result.rows.filter(row => row.type === 'reference')).toHaveLength(0);
    expect(result.rows.filter(row => row.key === 'value')).toHaveLength(2);
  });

  it('enforces the visible node budget', () => {
    const result = buildVisibleTree([0, 1, 2, 3], {
      isExpanded: () => true,
      maxVisibleNodes: 3,
    });
    expect(result.rows).toHaveLength(3);
    expect(result.truncated).toBe(true);

    const nested = buildVisibleTree(
      { first: { alpha: 1, beta: 2 }, second: 3 },
      { isExpanded: () => true, maxVisibleNodes: 4 },
    );
    expect(nested.rows.map(row => row.pointer)).toEqual([
      '',
      '/first',
      '/first/alpha',
      '/first/beta',
    ]);
    expect(nested.truncated).toBe(true);
  });

  it('collects initial expansion paths by depth without inspecting deeper nodes', () => {
    let childInspections = 0;
    const child = new Proxy({}, {
      ownKeys: () => {
        childInspections += 1;
        return [];
      },
    });

    expect([...collectDefaultExpandedPaths({ nested: { value: 1 } }, 2)])
      .toEqual(['', '/nested']);
    expect([...collectDefaultExpandedPaths([child], 1)]).toEqual(['']);
    expect(childInspections).toBe(0);
  });

  it('supports root-only depth limits and deterministic key sorting', () => {
    const rootOnly = buildVisibleTree({ child: 1 }, {
      isExpanded: () => true,
      maxDepth: 0,
    });
    expect(rootOnly.rows).toHaveLength(1);
    expect(rootOnly.rows[0]).toMatchObject({
      depthLimited: true,
      expandable: false,
      expanded: false,
    });

    const sorted = buildVisibleTree({ zebra: 1, alpha: 2 }, {
      isExpanded: () => true,
      sortKeys: true,
    });
    expect(sorted.rows.map(row => row.key)).toEqual([undefined, 'alpha', 'zebra']);

    const limited = buildVisibleTree({ zebra: 1, alpha: 2, middle: 3 }, {
      isExpanded: () => true,
      maxVisibleNodes: 3,
      sortKeys: true,
    });
    expect(limited.rows.map(row => row.key)).toEqual([undefined, 'alpha', 'middle']);
  });

  it('compares Unicode code points and honors custom order before truncation', () => {
    const data = { '😀': true, '\ue000': true, a: true, ab: false };
    const options = { isExpanded: () => true, maxVisibleNodes: 4 };
    expect(buildVisibleTree(data, { ...options, sortKeys: true }).rows.map(row => row.key))
      .toEqual([undefined, 'a', 'ab', '\ue000']);
    const sorted = buildVisibleTree({ a: 1, b: 2 }, { ...options, sortKeys: (a, b) => b.localeCompare(a) });
    expect(sorted.rows[1].key).toBe('b');
  });

  it('does not read array siblings beyond a depth-first search budget', () => {
    const reads: PropertyKey[] = [];
    const input = new Proxy([{ deep: [1, 2, 3] }, 4, 5], {
      getOwnPropertyDescriptor(target, key) {
        reads.push(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const search = searchTree(input, '1', { maxVisitedNodes: 4 });
    expect(search.rows.map(row => row.pointer)).toEqual(['', '/0', '/0/deep', '/0/deep/0']);
    expect(search.truncated).toBe(true);
    expect(reads).not.toContain('1');
  });

  it('treats empty collections as leaves', () => {
    const result = buildVisibleTree({ emptyObject: {}, emptyArray: [] }, {
      isExpanded: () => true,
    });
    expect(result.rows.slice(1)).toEqual([
      expect.objectContaining({ key: 'emptyObject', size: 0, expandable: false }),
      expect.objectContaining({ key: 'emptyArray', size: 0, expandable: false }),
    ]);
  });
});

describe('tree search', () => {
  it('finds collapsed descendants and includes their ancestors', () => {
    const result = searchTree(
      { user: { name: 'Ada', role: 'admin' }, ignored: true },
      'ada',
    );

    expect([...result.matches]).toEqual(['/user/name']);
    expect([...result.visible]).toEqual(['', '/user/name', '/user']);
    expect(result.truncated).toBe(false);
  });

  it('bounds searches over large values', () => {
    const result = searchTree(Array.from({ length: 100 }, (_, index) => index), '9', {
      maxResults: 1,
    });
    expect(result.matches.size).toBe(1);
    expect(result.truncated).toBe(true);
  });
});

describe('safe serialization', () => {
  it('preserves valid JSON data', () => {
    const data = { name: 'Ada', flags: [true, null], count: 2 };
    expect(JSON.parse(stringifyValue(data))).toEqual(data);
  });

  it('serializes cycles and unsupported values safely', () => {
    const data: Record<string, unknown> = { amount: 2n, value: Number.NaN };
    data.self = data;
    const text = stringifyValue(data);
    expect(text).toContain('"amount": "2n"');
    expect(text).toContain('"value": "NaN"');
    expect(text).toContain('"self": "[Reference → /]"');
  });

  it('redacts selected paths before copying', () => {
    const text = stringifyValue(
      { user: 'Ada', token: 'secret' },
      { redact: path => path.at(-1) === 'token' },
    );
    expect(text).toContain('"token": "[Redacted]"');
    expect(text).not.toContain('secret');
  });

  it('preserves prototype-like keys and truncation metadata', () => {
    const data = Object.create(null) as Record<string, unknown>;
    data.__proto__ = { safe: true };
    data['…'] = 'original';
    data.extra = 1;

    const complete = JSON.parse(stringifyValue(data)) as Record<string, unknown>;
    expect(Object.hasOwn(complete, '__proto__')).toBe(true);
    expect(complete.__proto__).toEqual({ safe: true });

    const truncated = JSON.parse(stringifyValue(data, { maxBreadth: 2 })) as Record<
      string,
      unknown
    >;
    expect(truncated['…']).toBe('original');
    expect(truncated['……']).toBe('[1 more properties]');
  });

  it('falls back to safe bounds for non-finite serialization options', () => {
    let data: Record<string, unknown> = { leaf: true };
    for (let index = 0; index < 105; index += 1) data = { child: data };

    expect(stringifyValue(data, { maxDepth: Number.NaN }))
      .toContain('[Maximum depth reached]');
    expect(JSON.parse(stringifyValue({ value: 1 }, { maxBreadth: Number.NaN })))
      .toEqual({ value: 1 });
  });

  it('charges replacements to the node budget and stops inspecting wide collections', () => {
    const seen: unknown[] = [];
    const input = new Proxy(Array(100_000), {
      getOwnPropertyDescriptor(target, key) {
        seen.push(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const text = stringifyValue(input, { maxNodes: 2, redact: path => path.length ? 'masked' : false });
    expect(JSON.parse(text)).toEqual(['masked', '[Maximum node count reached]']);
    expect(seen).not.toContain('2');
    expect(JSON.parse(stringifyValue([1, 2], { maxBreadth: 1 }))).toEqual([1, '[1 more items]']);
  });

  it('enforces a total serialization node budget', () => {
    const text = stringifyValue(
      { first: { value: 1 }, second: { value: 2 } },
      { maxNodes: 3 },
    );
    expect(text).toContain('"second": "[Maximum node count reached]"');
    expect(text).not.toContain('"value": 2');
  });
});
