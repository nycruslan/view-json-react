import { appendPath, toJsonPointer } from './path.js';
import { boundedInteger, classifyValue, isExpandableType, openCollection } from './value.js';
import type { JsonPathSegment, TreeBuildOptions, TreeBuildResult, TreeRow } from './types.js';

interface Frame {
  row: TreeRow;
  read: (index: number) => { key: JsonPathSegment; value: unknown };
  next: number;
  size: number;
}

export const buildVisibleTree = (
  data: unknown,
  options: TreeBuildOptions = {},
): TreeBuildResult => {
  const maxDepth = boundedInteger(options.maxDepth, 100);
  const limit = boundedInteger(options.maxVisibleNodes, 10_000, 1);
  const rows: TreeRow[] = [];
  // A frame holds only the next sibling index, not a queued path for every descendant.
  const stack: Frame[] = [];
  const ancestors = new Map<unknown, string>();

  do {
    const parent = stack.at(-1);
    const { key, value } = parent ? parent.read(parent.next++) : { key: undefined, value: data };
    const path = parent && key !== undefined ? appendPath(parent.row.path, key) : [];
    const depth = path.length;
    const pointer = toJsonPointer(path);
    const referencePointer = ancestors.get(value);
    const type = referencePointer === undefined ? classifyValue(value) : 'reference';
    const isCollection = isExpandableType(type);
    const requested = isCollection && depth < maxDepth && !!options.isExpanded?.(path, depth);
    const collection = isCollection
      ? openCollection(value as object, requested && options.sortKeys)
      : undefined;
    const expandable = !!collection?.size && depth < maxDepth;
    const row: TreeRow = {
      path, pointer, parentPointer: parent?.row.pointer, key, depth, value, type,
      expandable,
      expanded: expandable && requested,
      size: collection?.size,
      position: parent?.next ?? 1,
      setSize: parent?.size ?? 1,
      referencePointer,
      error: collection?.error,
      depthLimited: !!collection?.size && depth >= maxDepth,
    };
    rows.push(row);
    if (row.expanded && collection?.read) {
      ancestors.set(value, pointer);
      stack.push({ row, read: collection.read, next: 0, size: collection.size });
    }
    let frame = stack.at(-1);
    while (frame && frame.next === frame.size) {
      ancestors.delete(frame.row.value);
      stack.pop();
      frame = stack.at(-1);
    }
  } while (stack.length && rows.length < limit);

  return { rows, truncated: stack.length > 0 };
};

export const collectDefaultExpandedPaths = (
  data: unknown,
  depth: number,
  maxVisibleNodes = 10_000,
): Set<string> => initialExpansion(data, depth, {
  maxVisibleNodes,
  maxDepth: Math.ceil(depth) - 1,
});

export const initialExpansion = (
  data: unknown,
  depth: number,
  options: TreeBuildOptions,
): Set<string> => {
  if (!(depth > 0)) return new Set();
  const { rows } = buildVisibleTree(data, {
    ...options,
    isExpanded: (_path, level) => level < depth,
  });
  return new Set(rows
    .filter(row => row.expanded || (row.depthLimited && row.depth < depth))
    .map(row => row.pointer));
};
