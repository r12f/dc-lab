import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { Problem } from '../../domain/topo/virtual';

interface Props {
  value: string;
  onChange(value: string): void;
  problems: Problem[];
}

interface PendingEdit {
  emitted: string;
  start: number;
  end: number;
  direction: 'forward' | 'backward' | 'none' | undefined;
  scrollTop: number;
  scrollLeft: number;
  forceRestore: boolean;
}

function mapOffsetAcrossRewrite(before: string, after: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, before.length));
  if (before === after) return clamped;

  const minLen = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < minLen && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
    prefix += 1;
  }
  if (clamped <= prefix) return clamped;

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  const beforeSuffixStart = before.length - suffix;
  const afterSuffixStart = after.length - suffix;
  if (clamped >= beforeSuffixStart) {
    return afterSuffixStart + (clamped - beforeSuffixStart);
  }

  const lineStart = before.lastIndexOf('\n', clamped - 1) + 1;
  const lineEndIdx = before.indexOf('\n', clamped);
  const lineEnd = lineEndIdx === -1 ? before.length : lineEndIdx;
  const col = clamped - lineStart;
  const lineText = before.slice(lineStart, lineEnd);

  const searchFrom = prefix === 0 ? 0 : after.lastIndexOf('\n', prefix - 1) + 1;
  const searchLimit = after.indexOf('\n', afterSuffixStart);
  const searchEnd = searchLimit === -1 ? after.length : searchLimit;

  let bestStart = -1;
  let bestDist = Infinity;
  let pos = searchFrom;
  while (pos <= searchEnd) {
    const nextNl = after.indexOf('\n', pos);
    const segEnd = nextNl === -1 || nextNl > searchEnd ? searchEnd : nextNl;
    if (after.slice(pos, segEnd) === lineText) {
      const dist = Math.abs(pos - lineStart);
      if (dist < bestDist) {
        bestDist = dist;
        bestStart = pos;
      }
    }
    if (nextNl === -1 || nextNl >= searchEnd) break;
    pos = nextNl + 1;
  }
  if (bestStart !== -1) {
    return Math.min(after.length, bestStart + col);
  }

  return Math.max(prefix, Math.min(clamped, afterSuffixStart));
}

/** Code pane: monospace textarea with line numbers and the parse problems under it. */
export function TopoEditor({ value, onChange, problems }: Props) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const gutterLines = useRef<HTMLDivElement>(null);
  const pendingEdit = useRef<PendingEdit | null>(null);
  const lines = useMemo(() => value.split('\n').length, [value]);
  const bad = new Set(problems.map((p) => p.line).filter((n): n is number => n !== undefined));
  const sync = useCallback(() => {
    const ta = textarea.current;
    const gl = gutterLines.current;
    if (!ta || !gl) return;
    gl.style.transform = `translateY(${-ta.scrollTop}px)`;
  }, []);

  useLayoutEffect(() => {
    const edit = pendingEdit.current;
    if (!edit) return;
    pendingEdit.current = null;
    if (!edit.forceRestore && value === edit.emitted) return;
    const el = textarea.current;
    if (!el) return;
    const nextStart = mapOffsetAcrossRewrite(edit.emitted, value, edit.start);
    const nextEnd =
      edit.end === edit.start ? nextStart : Math.max(nextStart, mapOffsetAcrossRewrite(edit.emitted, value, edit.end));
    el.setSelectionRange(nextStart, nextEnd, edit.direction);
    el.scrollTop = edit.scrollTop;
    el.scrollLeft = edit.scrollLeft;
  }, [value]);

  useLayoutEffect(sync, [sync, value, problems.length]);

  useEffect(() => {
    const ta = textarea.current;
    if (!ta || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(ta);
    return () => observer.disconnect();
  }, [sync]);

  return (
    <div className="topo-editor">
      <div className="topo-code">
        <div className="topo-gutter" aria-hidden="true">
          <div className="topo-gutter-lines" ref={gutterLines}>
            {Array.from({ length: lines }, (_, i) => <div key={i} className={bad.has(i + 1) ? 'bad' : ''}>{i + 1}</div>)}
          </div>
        </div>
        <textarea ref={textarea} value={value} spellCheck={false} wrap="off" aria-label="Topology source (YAML)"
          onBlur={() => { pendingEdit.current = null; }}
          onChange={(e) => {
            const t = e.target;
            const emitted = t.value;
            pendingEdit.current = {
              emitted,
              start: t.selectionStart ?? emitted.length,
              end: t.selectionEnd ?? emitted.length,
              direction: t.selectionDirection ?? undefined,
              scrollTop: t.scrollTop,
              scrollLeft: t.scrollLeft,
              forceRestore: false,
            };
            onChange(emitted);
          }}
          onScroll={sync}
          onKeyDown={(e) => {
            // Tab inserts two spaces (YAML forbids tab indentation).
            if (e.key !== 'Tab') return;
            e.preventDefault();
            const t = e.currentTarget;
            const s = t.selectionStart ?? value.length;
            const end = t.selectionEnd ?? s;
            const next = `${value.slice(0, s)}  ${value.slice(end)}`;
            pendingEdit.current = {
              emitted: next,
              start: s + 2,
              end: s + 2,
              direction: 'none',
              scrollTop: t.scrollTop,
              scrollLeft: t.scrollLeft,
              forceRestore: true,
            };
            onChange(next);
          }} />
      </div>
      <div className={`topo-problems ${problems.length ? 'has' : ''}`}>
        {problems.length
          ? <ul>{problems.map((p, i) => <li key={i}>{p.line ? `line ${p.line}: ` : ''}{p.message.replace(/^line \d+: /, '')}</li>)}</ul>
          : 'No problems.'}
      </div>
    </div>
  );
}
