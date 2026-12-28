'use client';

import {
  forwardRef,
  useEffect,
  useRef,
  useState,
} from 'react';
import type {
  ForwardRefExoticComponent,
  RefAttributes,
} from 'react';
import { JsonViewer } from './JsonViewer.js';
import { boundedInteger } from './core/value.js';
import type {
  InternalRendererProps,
  RowRendererProps,
} from './internal/RowRenderer.js';
import type {
  JsonViewerHandle,
  JsonViewerProps,
  VirtualJsonViewerProps,
} from './types/index.js';

type VirtualOptions = {
  rowHeight: number;
  overscan: number;
};

const VirtualRows = ({
  rows,
  activeIndex,
  setActivePointer,
  treeRef,
  renderRow,
  options,
}: RowRendererProps) => {
  const { rowHeight, overscan } = options as VirtualOptions;
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(400);
  const lastScrollTop = useRef(0);
  const scrolledPointer = useRef<string | undefined>(undefined);
  const activePointer = rows[activeIndex].pointer;

  useEffect(() => {
    const element = treeRef.current;
    if (!element) return;
    const updateHeight = () => setViewportHeight(element.clientHeight || 400);
    const handleScroll = () => {
      if (element.scrollTop === lastScrollTop.current) return;
      lastScrollTop.current = element.scrollTop;
      setScrollTop(element.scrollTop);
      const row = rows[
        Math.min(
          rows.length - 1,
          Math.max(0, Math.floor(element.scrollTop / rowHeight)),
        )
      ];
      if (row) {
        scrolledPointer.current = row.pointer;
        setActivePointer(row.pointer);
      }
    };

    updateHeight();
    element.addEventListener('scroll', handleScroll, { passive: true });
    if (typeof ResizeObserver === 'undefined') {
      return () => element.removeEventListener('scroll', handleScroll);
    }
    const observer = new ResizeObserver(updateHeight);
    observer.observe(element);
    return () => {
      observer.disconnect();
      element.removeEventListener('scroll', handleScroll);
    };
  }, [rowHeight, rows, setActivePointer, treeRef]);

  useEffect(() => {
    const element = treeRef.current;
    if (!element) return;
    const fromScroll = scrolledPointer.current === activePointer;
    scrolledPointer.current = undefined;
    if (fromScroll) return;
    const top = activeIndex * rowHeight;
    // If a single row is taller than the viewport, align its start rather than
    // oscillating between its top and bottom on successive scroll events.
    const height = Math.max(rowHeight, element.clientHeight);
    const bottom = top + rowHeight;
    let nextScrollTop: number | undefined;
    if (top < element.scrollTop) nextScrollTop = top;
    else if (bottom > element.scrollTop + height) nextScrollTop = bottom - height;
    if (nextScrollTop !== undefined) {
      element.scrollTop = nextScrollTop;
      lastScrollTop.current = element.scrollTop;
      setScrollTop(element.scrollTop);
    }
  }, [activeIndex, activePointer, rowHeight, scrollTop, treeRef, viewportHeight]);

  // Include both partially visible edge rows, even with zero overscan.
  const first = Math.floor(scrollTop / rowHeight);
  const afterLast = Math.ceil((scrollTop + viewportHeight) / rowHeight);
  const visibleCount = Math.max(1, afterLast - first);
  // During keyboard jumps, keep the active descendant mounted before scrolling.
  const windowTop = Math.max(activeIndex - visibleCount + 1, Math.min(first, activeIndex));
  const start = Math.max(0, windowTop - overscan);
  const end = start + visibleCount + overscan * 2;

  return (
    <div
      role="none"
      className="vjr-virtual-spacer"
      style={{ blockSize: rows.length * rowHeight }}
    >
      <div
        role="none"
        className="vjr-virtual-window"
        style={{ transform: `translateY(${start * rowHeight}px)` }}
      >
        {rows.slice(start, end).map(renderRow)}
      </div>
    </div>
  );
};

const InternalJsonViewer = JsonViewer as ForwardRefExoticComponent<
  JsonViewerProps & InternalRendererProps & RefAttributes<JsonViewerHandle>
>;

/** Fixed-row windowed variant for trees with many expanded visible rows. */
export const VirtualJsonViewer = forwardRef<
  JsonViewerHandle,
  VirtualJsonViewerProps
>(function VirtualJsonViewer(
  {
    height = 400,
    rowHeight: requestedRowHeight = 28,
    overscan: requestedOverscan = 6,
    style,
    ...props
  },
  ref,
) {
  const rowHeight = boundedInteger(requestedRowHeight, 28, 28);
  const overscan = boundedInteger(requestedOverscan, 6);
  return (
    <InternalJsonViewer
      {...props}
      ref={ref}
      style={{
        ...style,
        '--vjr-row-height': `${rowHeight}px`,
        blockSize: height,
      }}
      __rowRenderer={VirtualRows}
      __rowRendererOptions={{ rowHeight, overscan } satisfies VirtualOptions}
      __rowHeight={rowHeight}
    />
  );
});
