import { getParentPointer } from './path.js';
import { buildVisibleTree } from './tree.js';
import type { TreeRow, TreeSearchOptions, TreeSearchResult } from './types.js';
import { boundedInteger, formatValue } from './value.js';

const searchableText = (row: TreeRow): string => {
  const key = row.key === undefined ? 'root' : String(row.key);
  const value = row.type === 'array' || row.type === 'object'
    ? `${row.type} ${row.size ?? ''}`
    : formatValue(row.value, row.type, row.referencePointer);
  return `${key} ${value}`.toLowerCase();
};

export const searchTree = (
  data: unknown,
  query: string,
  options: TreeSearchOptions = {},
): TreeSearchResult => {
  const normalizedQuery = query.trim().toLowerCase();
  const visible = new Set<string>(['']);
  const matches = new Set<string>();
  if (!normalizedQuery) return { rows: [], matches, visible, truncated: false };

  const maxResults = boundedInteger(options.maxResults, 1_000, 1);
  const tree = buildVisibleTree(data, {
    isExpanded: () => true,
    maxDepth: options.maxDepth,
    maxVisibleNodes: boundedInteger(options.maxVisitedNodes, 100_000, 1),
    sortKeys: options.sortKeys,
  });

  for (const row of tree.rows) {
    if (!searchableText(row).includes(normalizedQuery)) continue;
    if (matches.size >= maxResults) {
      return { rows: tree.rows, matches, visible, truncated: true };
    }

    matches.add(row.pointer);
    let pointer: string | undefined = row.pointer;
    while (pointer !== undefined && !visible.has(pointer)) {
      visible.add(pointer);
      pointer = getParentPointer(pointer);
    }
  }

  return { rows: tree.rows, matches, visible, truncated: tree.truncated };
};
