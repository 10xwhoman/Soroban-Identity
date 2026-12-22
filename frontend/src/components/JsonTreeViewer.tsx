import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { copyToClipboard } from "../utils/clipboard";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const COLORS = {
  key: "var(--json-key, #7c3aed)",
  string: "var(--json-string, #16a34a)",
  number: "var(--json-number, #2563eb)",
  boolean: "var(--json-boolean, #d97706)",
  null: "var(--json-null, #6b7280)",
};

/** Normalises SDK values (bigint, Map, Uint8Array, Date…) into plain JSON. */
export function toJson(value: unknown, seen = new WeakSet<object>()): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) {
    return Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (value instanceof Map) {
    return Object.fromEntries(Array.from(value, ([k, v]) => [String(k), toJson(v, seen)]));
  }
  if (Array.isArray(value)) return value.map((v) => toJson(v, seen));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJson(v, seen)]));
}

/** Paths ("a.b.0.c") of every key whose name contains `query` (case-insensitive). */
export function findMatchingPaths(data: Json, query: string): Set<string> {
  const matches = new Set<string>();
  const q = query.trim().toLowerCase();
  if (!q) return matches;
  const walk = (node: Json, path: string) => {
    if (node === null || typeof node !== "object") return;
    const entries: [string, Json][] = Array.isArray(node)
      ? node.map((v, i) => [String(i), v])
      : Object.entries(node);
    for (const [k, v] of entries) {
      const p = path ? `${path}.${k}` : k;
      if (!Array.isArray(node) && k.toLowerCase().includes(q)) matches.add(p);
      walk(v, p);
    }
  };
  walk(data, "");
  return matches;
}

function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim().toLowerCase();
  const idx = q ? text.toLowerCase().indexOf(q) : -1;
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark data-testid="json-key-match">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

function Primitive({ value }: { value: Json }) {
  if (value === null) return <span style={{ color: COLORS.null }} data-type="null">null</span>;
  if (typeof value === "string") return <span style={{ color: COLORS.string }} data-type="string">"{value}"</span>;
  if (typeof value === "number") return <span style={{ color: COLORS.number }} data-type="number">{value}</span>;
  return <span style={{ color: COLORS.boolean }} data-type="boolean">{String(value)}</span>;
}

interface NodeProps {
  name: string | null;
  value: Json;
  path: string;
  depth: number;
  query: string;
  /** Paths that must be expanded because a descendant matches the search. */
  forceOpen: Set<string>;
}

const JsonNode = memo(function JsonNode({ name, value, path, depth, query, forceOpen }: NodeProps) {
  const isObject = value !== null && typeof value === "object";
  const [open, setOpen] = useState(depth === 0);
  const expanded = open || forceOpen.has(path);
  const label: ReactNode =
    name === null ? null : (
      <span style={{ color: COLORS.key }}>
        <Highlight text={name} query={query} />
        <span style={{ color: "inherit" }}>: </span>
      </span>
    );

  if (!isObject) {
    return (
      <div style={{ paddingLeft: depth ? "1rem" : 0 }}>
        {label}
        <Primitive value={value} />
      </div>
    );
  }

  const entries: [string, Json][] = Array.isArray(value)
    ? value.map((v, i) => [String(i), v])
    : Object.entries(value);
  const [openBr, closeBr] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];

  return (
    <div style={{ paddingLeft: depth ? "1rem" : 0 }}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setOpen(!expanded)}
        style={{ background: "none", border: "none", padding: 0, cursor: "pointer", font: "inherit", color: "inherit" }}
      >
        {expanded ? "▾" : "▸"} {label}
        {openBr}
        {!expanded && ` … ${entries.length} ${entries.length === 1 ? "item" : "items"} ${closeBr}`}
      </button>
      {expanded && (
        <>
          {entries.map(([k, v]) => {
            const childPath = path ? `${path}.${k}` : k;
            return (
              <JsonNode
                key={k}
                name={Array.isArray(value) ? null : k}
                value={v}
                path={childPath}
                depth={depth + 1}
                query={query}
                forceOpen={forceOpen}
              />
            );
          })}
          <div>{closeBr}</div>
        </>
      )}
    </div>
  );
});

interface JsonTreeViewerProps {
  data: unknown;
  title?: string;
}

/**
 * Lightweight, dependency-free collapsible JSON tree with syntax colouring,
 * key search (auto-expands ancestors of matches) and copy-to-clipboard.
 * Collapsed by default.
 */
export default function JsonTreeViewer({ data, title = "View Raw Document" }: JsonTreeViewerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const json = useMemo(() => toJson(data), [data]);
  const text = useMemo(() => JSON.stringify(json, null, 2), [json]);

  const forceOpen = useMemo(() => {
    const result = new Set<string>([""]);
    for (const match of findMatchingPaths(json, query)) {
      const parts = match.split(".");
      for (let i = 1; i < parts.length; i++) result.add(parts.slice(0, i).join("."));
    }
    return query.trim() ? result : new Set<string>();
  }, [json, query]);

  const matchCount = useMemo(() => findMatchingPaths(json, query).size, [json, query]);

  useEffect(() => () => clearTimeout(timer.current), []);

  const onCopy = useCallback(async () => {
    const ok = await copyToClipboard(text);
    if (ok === false) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2000);
  }, [text]);

  return (
    <section className="json-viewer" style={{ marginTop: "1rem" }}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? "▾" : "▸"} {title}
      </button>
      {open && (
        <div style={{ marginTop: "0.5rem" }}>
          <div style={{ display: "flex", gap: "0.5rem", marginBottom: "0.5rem", alignItems: "center" }}>
            <input
              type="search"
              aria-label="Search keys"
              placeholder="Search keys…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query.trim() && <span aria-live="polite">{matchCount} match{matchCount === 1 ? "" : "es"}</span>}
            <button type="button" onClick={() => void onCopy()}>
              {copied ? "Copied!" : "Copy JSON"}
            </button>
          </div>
          <div
            role="tree"
            style={{ fontFamily: "monospace", fontSize: "0.8rem", maxHeight: 480, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all" }}
          >
            <JsonNode name={null} value={json} path="" depth={0} query={query} forceOpen={forceOpen} />
          </div>
        </div>
      )}
    </section>
  );
}
