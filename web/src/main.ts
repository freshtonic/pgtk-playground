import { PGlite, type Results } from "@electric-sql/pglite";
import { EditorView, basicSetup } from "codemirror";
import { Decoration, keymap, type DecorationSet } from "@codemirror/view";
import { StateEffect, StateField, type Text } from "@codemirror/state";
import { sql, PostgreSQL } from "@codemirror/lang-sql";
import { linter, setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { autocompletion } from "@codemirror/autocomplete";
import { syntaxHighlighting } from "@codemirror/language";
import { classHighlighter } from "@lezer/highlight";
import init, {
  CatalogLoader,
  type Playground,
  ast as astJson,
  format as formatSql,
} from "./pkg/pgtk_playground_wasm.js";
import schemaSql from "./schema.sql?raw";
import dataSql from "./data.sql?raw";

// ----- what the wasm check gives (see wasm/src/lib.rs) -----

type TypeName = { oid: number; type: string };
type Item = { start: number; end: number; text: string } & (
  | {
      kind: "rejected";
      atStart: number;
      atEnd: number;
      found: string | null;
      expected: string[];
    }
  | {
      kind: "diagnostic";
      sqlstate: string;
      message: string;
      detail: string | null;
      hint: string | null;
      atStart: number | null;
      atEnd: number | null;
    }
  | { kind: "unsupported"; what: string }
  | {
      kind: "analysed";
      utility: boolean;
      columns: (TypeName & { name: string })[];
      params: TypeName[];
    }
);

/** One line in the notes above the results. A note with a range also gets a squiggle. */
type Note = {
  severity: "error" | "warning" | "info";
  title: string;
  message: string;
  from?: number;
  to?: number;
  /** A class for the marked range, for a location that PostgreSQL did not give. */
  markClass?: string;
};

type PgError = Error & { code?: string; position?: string; hint?: string; detail?: string };

const DEFAULT_SQL = `-- The salary bill of each department, with its best-paid employee.
SELECT d.name AS department,
       count(e.id) AS headcount,
       sum(e.salary) AS salary_bill,
       max(e.salary) AS top_salary
FROM departments d
LEFT JOIN employees e ON e.department_id = d.id AND e.active
GROUP BY d.name
ORDER BY salary_bill DESC NULLS LAST;
`;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const executeButton = $<HTMLButtonElement>("execute");
const randomButton = $<HTMLButtonElement>("random");
const formatButton = $<HTMLButtonElement>("format");
const resetButton = $<HTMLButtonElement>("reset");
const presentButton = $<HTMLButtonElement>("present");
const status = $<HTMLSpanElement>("status");
const notesEl = $<HTMLDivElement>("notes");
const resultsEl = $<HTMLDivElement>("results");
$<HTMLPreElement>("schema").textContent = schemaSql;

// ----- the editor -----

/** Marks the text of the AST node under the mouse, or clears the mark (`null`). */
const markAstNode = StateEffect.define<{ from: number; to: number } | null>();

const astNodeMark = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const e of tr.effects) {
      if (e.is(markAstNode)) {
        marks =
          e.value === null || e.value.to <= e.value.from
            ? Decoration.none
            : Decoration.set(Decoration.mark({ class: "cm-ast-node" }).range(e.value.from, e.value.to));
      }
    }
    // An edit makes the AST old, so its mark goes.
    return tr.docChanged ? Decoration.none : marks;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const editor = new EditorView({
  parent: $("editor"),
  doc: DEFAULT_SQL,
  extensions: [
    basicSetup,
    sql({ dialect: PostgreSQL }),
    EditorView.lineWrapping,
    // The colours of the tokens come from style.css (`.tok-*`), so that they follow the theme.
    syntaxHighlighting(classHighlighter),
    // A completion box that opens on each key covers the code. Ctrl+Space still opens it.
    autocompletion({ activateOnTyping: false }),
    // The diagnostics come from Execute, not from a lint source.
    linter(null),
    astNodeMark,
    keymap.of([{ key: "Mod-Enter", run: () => (void busy("Running…", execute), true) }]),
    EditorView.updateListener.of((update) => {
      // Clear the squiggles on an edit.
      if (update.docChanged) update.view.dispatch(setDiagnostics(update.state, []));
    }),
  ],
});

/** Makes a zero-width range cover the token at that location, so that it can be seen. */
function widen(text: string, from: number, to: number): [number, number] {
  if (to > from) return [from, to];
  if (from >= text.length) return [Math.max(0, text.length - 1), text.length];
  const token = /^("(?:[^"]|"")*"|'(?:[^']|'')*'|[\p{L}\p{N}_$.]+|\S)/u.exec(text.slice(from));
  return [from, from + (token ? token[0].length : 1)];
}

function showNotes(notes: Note[]) {
  const text = editor.state.doc.toString();
  const diagnostics: Diagnostic[] = notes
    .filter((n) => n.from !== undefined)
    .map((n) => {
      const [from, to] = widen(text, n.from!, n.to ?? n.from!);
      return { from, to, severity: n.severity, message: `${n.title}: ${n.message}`, markClass: n.markClass };
    });
  editor.dispatch(setDiagnostics(editor.state, diagnostics));
  notesEl.replaceChildren(
    ...notes.map((n) => {
      const div = document.createElement("div");
      div.className = `note ${n.severity}`;
      const title = document.createElement("strong");
      title.textContent = n.title;
      const message = document.createElement("span");
      message.textContent = n.message;
      div.append(title, " ", message);
      if (n.from !== undefined) {
        div.classList.add("located");
        div.onclick = () => {
          editor.dispatch({ selection: { anchor: n.from! }, scrollIntoView: true });
          editor.focus();
        };
      }
      return div;
    }),
  );
}

// ----- PostgreSQL and the catalog -----

let db: PGlite;
let playground: Playground;
const typeNames = new Map<number, string>();

async function rowsOf(sqlText: string): Promise<(string | null)[][]> {
  const result = await db.query<unknown[]>(sqlText, [], { rowMode: "array" });
  return result.rows.map((row) => row.map((v) => (v === null ? null : String(v))));
}

/** Loads pgtk's Catalog from the PGlite database with pgtk-catalog's Loader. Gives the time. */
async function reloadCatalog(): Promise<number> {
  const started = performance.now();
  const loader = new CatalogLoader(JSON.stringify(await rowsOf(CatalogLoader.bootstrapQuery())));
  const queries = loader.queries();
  for (let i = 0; i < queries.length; i++) {
    loader.feed(i, JSON.stringify(await rowsOf(queries[i])));
  }
  playground?.free();
  playground = loader.finish();
  typeNames.clear();
  for (const [oid, name] of await rowsOf("SELECT oid::text, typname::text FROM pg_type")) {
    typeNames.set(Number(oid), name!);
  }
  return Math.round(performance.now() - started);
}

/** Puts back the starting schema and data. */
async function resetDatabase() {
  await db.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await db.exec(schemaSql);
  await db.exec(dataSql);
  await reloadCatalog();
}

async function start() {
  await init();
  formatEditor();
  db = await PGlite.create();
  await db.exec(schemaSql);
  await db.exec(dataSql);
  status.textContent = "Loading the catalog…";
  await reloadCatalog();
}

// ----- Execute -----

/** True for a statement that can change the catalog. After it runs, the Catalog is loaded again. */
function changesCatalog(text: string): boolean {
  const body = text.replace(/^(\s+|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/, "");
  return /^(create|alter|drop|comment|grant|revoke|security|import|refresh|rollback|abort|reset|set)\b/i.test(
    body,
  );
}

/** Converts PostgreSQL's 1-based character position in `text` to a UTF-16 offset. */
function pgPosition(text: string, position: string | undefined): number | undefined {
  const n = Number(position);
  if (!Number.isInteger(n) || n < 1) return undefined;
  let offset = 0;
  let chars = 0;
  for (const ch of text) {
    if (++chars >= n) break;
    offset += ch.length;
  }
  return offset;
}

/**
 * The location of a PostgreSQL error in a statement. Many errors (most DDL errors) have no
 * position. Then the location is the one name in quotes in the message, when the statement holds
 * it exactly once, and otherwise the whole statement. It is never a guess.
 */
function errorRange(item: Item, err: PgError): Pick<Note, "from" | "to" | "markClass"> & { how?: string } {
  const at = pgPosition(item.text, err.position);
  if (at !== undefined) return { from: item.start + at, to: item.start + at };
  for (const [, quoted] of err.message.matchAll(/"((?:[^"]|"")+)"/g)) {
    const name = quoted.replace(/""/g, '"');
    // The name as an unquoted identifier (in any case) or as a quoted identifier.
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}_$"])${escaped}(?![\\p{L}\\p{N}_$"])|"${escaped.replace(/"/g, '""')}"`,
      "giu",
    );
    const matches = [...item.text.matchAll(pattern)];
    if (matches.length === 1) {
      const m = matches[0];
      return {
        from: item.start + m.index!,
        to: item.start + m.index! + m[0].length,
        how: "The location comes from the name in the message: PostgreSQL gave no position.",
      };
    }
  }
  return {
    from: item.start,
    to: item.start + item.text.replace(/[\s;]+$/, "").length,
    markClass: "cm-lint-statement",
    how: "PostgreSQL gave no position for this error.",
  };
}

function pgMessage(e: PgError): string {
  return [e.message, e.detail && `Detail: ${e.detail}`, e.hint && `Hint: ${e.hint}`]
    .filter(Boolean)
    .join(" ");
}

/** The notes for one checked statement, and whether they stop it from running. */
async function notesFor(item: Item): Promise<{ notes: Note[]; blocks: boolean }> {
  if (item.kind === "rejected") {
    // The PostgreSQL part of a Rejection comes from PostgreSQL. describeQuery parses and
    // analyses the statement but never runs it.
    try {
      await db.describeQuery(item.text);
      return {
        blocks: true,
        notes: [
          {
            severity: "warning",
            title: "pgtk-sql rejects this statement, but PostgreSQL accepts it.",
            message: "This is a pgtk bug. Please report it.",
            from: item.atStart,
            to: item.atEnd,
          },
        ],
      };
    } catch (e) {
      const err = e as PgError;
      return {
        blocks: true,
        notes: [
          {
            severity: "error",
            title: `${err.code ?? "ERROR"}`,
            message: `${pgMessage(err)} (found by pgtk-sql; message from PostgreSQL)`,
            from: item.atStart,
            to: item.atEnd,
          },
        ],
      };
    }
  }
  if (item.kind === "diagnostic") {
    return {
      blocks: true,
      notes: [
        {
          severity: "error",
          title: item.sqlstate,
          message:
            [item.message, item.detail && `Detail: ${item.detail}`, item.hint && `Hint: ${item.hint}`]
              .filter(Boolean)
              .join(" ") + " (found by pgtk-analyze)",
          from: item.atStart ?? item.start,
          to: item.atEnd ?? item.atStart ?? item.start,
        },
      ],
    };
  }
  if (item.kind === "unsupported") {
    return {
      blocks: false,
      notes: [
        {
          severity: "info",
          title: "pgtk-analyze cannot analyse this statement yet",
          message: `(${item.what}). PostgreSQL runs it with no check.`,
          from: item.start,
          to: item.start,
        },
      ],
    };
  }
  if (item.params.length > 0) {
    return {
      blocks: true,
      notes: [
        {
          severity: "info",
          title: "Not run: the statement has parameters.",
          message:
            item.params.map((p, i) => `$${i + 1} ${p.type}`).join(", ") + " (types from pgtk-analyze)",
          from: item.start,
          to: item.start,
        },
      ],
    };
  }
  return { blocks: false, notes: [] };
}

async function execute() {
  updateAst();
  const text = editor.state.doc.toString();
  let items: Item[] = JSON.parse(playground.check(text));
  const notes: Note[] = [];
  if (items.length === 0) {
    showNotes(notes);
    resultsEl.replaceChildren(muted("There is no statement to run."));
    return;
  }

  // The statements up to the first one that changes the catalog are checked before anything
  // runs. A statement after it is checked again when its turn comes, against the new Catalog.
  const first = items.findIndex((item) => changesCatalog(item.text));
  const upFront = first < 0 ? items : items.slice(0, first + 1);
  let blocked = false;
  for (const item of upFront) {
    const result = await notesFor(item);
    notes.push(...result.notes);
    blocked ||= result.blocks;
  }
  if (blocked) {
    showNotes(notes);
    resultsEl.replaceChildren(muted("Not run. See the notes above."));
    return;
  }

  let last: { item: Item; result: Results<unknown[]> } | undefined;
  let stale = false;
  for (let i = 0; i < items.length; i++) {
    if (stale) {
      items = JSON.parse(playground.check(text));
      stale = false;
    }
    const item = items[i];
    if (first >= 0 && i > first) {
      const result = await notesFor(item);
      notes.push(...result.notes);
      if (result.blocks) {
        showNotes(notes);
        resultsEl.replaceChildren(
          muted(`Statement ${i + 1} was not run. The statements before it ran. See the notes above.`),
        );
        return;
      }
    }
    try {
      last = { item, result: await db.query<unknown[]>(item.text, [], { rowMode: "array" }) };
    } catch (e) {
      const err = e as PgError;
      const { how, ...range } = errorRange(item, err);
      notes.push({
        severity: "error",
        title: `${err.code ?? "ERROR"}`,
        message:
          pgMessage(err) +
          // Parse analysis raises the errors of class 42. The other errors come when the
          // statement runs, and pgtk-analyze does not look for them. pgtk-analyze does not
          // analyse DDL.
          (item.kind === "analysed" && !item.utility && err.code?.startsWith("42")
            ? " (PostgreSQL found an error that pgtk-analyze did not find)"
            : " (from PostgreSQL, when it ran the statement)") +
          (how ? ` ${how}` : ""),
        ...range,
      });
      if (changesCatalog(item.text) || i > first) await reloadCatalog();
      showNotes(notes);
      resultsEl.replaceChildren(muted("PostgreSQL stopped at the error above."));
      return;
    }
    if (changesCatalog(item.text)) {
      const ms = await reloadCatalog();
      notes.push({
        severity: "info",
        title: "The catalog changed.",
        message: `pgtk-catalog loaded it again from PostgreSQL in ${ms} ms.`,
      });
      stale = true;
    }
  }
  showNotes(notes);
  renderResult(last!.item, last!.result);
}

function muted(text: string): HTMLElement {
  const p = document.createElement("p");
  p.className = "muted";
  p.textContent = text;
  return p;
}

function renderResult(item: Item, result: Results<unknown[]>) {
  const children: HTMLElement[] = [];
  if (result.fields.length === 0) {
    children.push(muted(`${result.command ?? "OK"}: ${result.affectedRows ?? 0} rows affected.`));
    resultsEl.replaceChildren(...children);
    return;
  }
  const pgtk = item.kind === "analysed" ? item.columns : undefined;
  const mismatches: string[] = [];
  const table = document.createElement("table");
  const head = table.createTHead().insertRow();
  result.fields.forEach((field, i) => {
    const th = document.createElement("th");
    const pgType = typeNames.get(field.dataTypeID) ?? String(field.dataTypeID);
    const ours = pgtk?.[i];
    const agree = ours?.oid === field.dataTypeID;
    if (ours && !agree) mismatches.push(`${field.name}: pgtk ${ours.type}, PostgreSQL ${pgType}`);
    th.innerHTML = `<span class="col"></span><span class="types"></span>`;
    th.querySelector(".col")!.textContent = field.name;
    th.querySelector(".types")!.textContent = ours
      ? agree
        ? `${pgType} ✓`
        : `pgtk ${ours.type} ≠ ${pgType}`
      : pgType;
    th.title = ours
      ? agree
        ? "pgtk-analyze and PostgreSQL agree on this type."
        : "pgtk-analyze and PostgreSQL disagree on this type."
      : "pgtk-analyze did not analyse this statement.";
    if (ours && !agree) th.classList.add("mismatch");
    head.append(th);
  });
  const body = table.createTBody();
  for (const row of result.rows) {
    const tr = body.insertRow();
    for (const value of row) {
      const td = tr.insertCell();
      if (value === null) {
        td.textContent = "NULL";
        td.className = "null";
      } else {
        td.textContent = value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
      }
    }
  }
  if (mismatches.length > 0) {
    const div = document.createElement("div");
    div.className = "note warning";
    div.textContent = `pgtk-analyze and PostgreSQL disagree on a type (${mismatches.join("; ")}). This is a pgtk bug. Please report it.`;
    children.push(div);
  }
  children.push(muted(`${result.rows.length} ${result.rows.length === 1 ? "row" : "rows"}.`), table);
  resultsEl.replaceChildren(...children);
}

// ----- the AST panel -----

type Primitive = { kind: "string" | "bool" | "number" | "other"; value: string | boolean };
/** `span` is the `[from, to]` of the node in the editor text, when pgtk-sql knows it. */
type AstNode = { span?: [number, number] } & (
  | { kind: "struct"; name: string; fields: { name: string; type: AstNode }[] }
  | { kind: "enum"; variant: { name: string; type: AstNode | null } }
  | { kind: "option"; value: AstNode | null }
  | { kind: "list"; items: AstNode[] }
  | { kind: "primitive"; value: Primitive }
);

const astPane = $<HTMLElement>("ast-pane");
const astEl = $<HTMLDivElement>("ast");
const astButton = $<HTMLButtonElement>("toggle-ast");

function span(className: string, text: string): HTMLSpanElement {
  const s = document.createElement("span");
  s.className = className;
  s.textContent = text;
  return s;
}

/** A type name in the AST panel. ⌘-click (Ctrl-click) opens its rustdoc page. */
function typeSpan(name: string): HTMLSpanElement {
  const s = span("type", name);
  s.dataset.docType = name;
  return s;
}

/** A variant name. Debug output does not name the enum, so ⌘-click searches for the variant. */
function variantSpan(name: string): HTMLSpanElement {
  const s = span("type", name);
  s.dataset.docVariant = name;
  return s;
}

type DocsIndex = { bases: string[]; search: string; types: Record<string, string[]> };
let docsIndex: Promise<DocsIndex> | undefined;

/** The rustdoc page of a type, or a rustdoc search when the name is not one type. */
async function docsUrl(el: HTMLElement): Promise<string | undefined> {
  docsIndex ??= import("./docs-index.json").then((m) => m.default as DocsIndex);
  const index = await docsIndex;
  const type = el.dataset.docType;
  if (type !== undefined) {
    const pages = index.types[type];
    if (pages?.length === 1) {
      const [crate, path] = pages[0].split(/:(.*)/);
      return index.bases[Number(crate)] + path;
    }
    return pages ? index.search + encodeURIComponent(type) : undefined;
  }
  const variant = el.dataset.docVariant;
  return variant === undefined ? undefined : index.search + encodeURIComponent(`variant:${variant}`);
}

/** The label of a node, and its children. A variant that holds one value shows as `A › B`. */
function describe(node: AstNode): { label: (Node | string)[]; children: [string, AstNode][] } {
  switch (node.kind) {
    case "struct": {
      // A token is one line: its text and its kind.
      const [text, kind] = node.fields;
      if (node.name === "Token" && text?.name === "text" && kind?.name === "kind") {
        return { label: [...describe(text.type).label, " ", ...describe(kind.type).label], children: [] };
      }
      return { label: [typeSpan(node.name)], children: node.fields.map((f) => [f.name, f.type]) };
    }
    case "enum": {
      const inner = node.variant.type;
      if (inner === null) return { label: [variantSpan(node.variant.name)], children: [] };
      const d = describe(inner);
      return { label: [variantSpan(node.variant.name), " › ", ...d.label], children: d.children };
    }
    case "option":
      return node.value === null
        ? { label: [span("value", "None")], children: [] }
        : describe(node.value);
    case "list":
      return { label: [span("field", `[${node.items.length}]`)], children: node.items.map((n, i) => [String(i), n]) };
    case "primitive": {
      const v = node.value;
      return { label: [span("value", v.kind === "string" ? JSON.stringify(v.value) : String(v.value))], children: [] };
    }
  }
}

/**
 * The span of a row. One row can show a chain of nodes (`A › B`, or the value of a `Some`): the
 * span is the span of the first node in the chain that has one.
 */
function rowSpan(node: AstNode | null): [number, number] | undefined {
  if (node === null) return undefined;
  if (node.span) return node.span;
  if (node.kind === "enum") return rowSpan(node.variant.type);
  if (node.kind === "option") return rowSpan(node.value);
  return undefined;
}

function renderAst(name: string | undefined, node: AstNode, depth: number): HTMLElement {
  const { label, children } = describe(node);
  const head = name === undefined ? label : [span("field", `${name}: `), ...label];
  let row: HTMLElement;
  let el: HTMLElement;
  if (children.length === 0) {
    row = el = document.createElement("div");
    row.className = "leaf";
    row.append(...head);
  } else {
    const details = document.createElement("details");
    details.open = depth < 4;
    row = document.createElement("summary");
    row.append(...head);
    details.append(row, ...children.map(([n, c]) => renderAst(n, c, depth + 1)));
    el = details;
  }
  const at = rowSpan(node);
  if (at) {
    row.dataset.from = String(at[0]);
    row.dataset.to = String(at[1]);
  }
  return el;
}

/** The editor text that the AST panel shows. Its spans are wrong for another text. */
let astDoc: Text | undefined;

function updateAst() {
  if (astPane.hidden) return;
  astDoc = editor.state.doc;
  const trees: AstNode[] = JSON.parse(astJson(editor.state.doc.toString()));
  astEl.replaceChildren(
    ...(trees.length === 0
      ? [muted("There is no statement that pgtk-sql accepts.")]
      : trees.map((t, i) => renderAst(trees.length > 1 ? `statement ${i + 1}` : undefined, t, 0))),
  );
}

// ⌘-click (Ctrl-click) on a type name opens its rustdoc page in a new tab.
astEl.addEventListener("click", (e) => {
  if (!(e.metaKey || e.ctrlKey)) return;
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-doc-type], [data-doc-variant]");
  if (!el) return;
  // Do not open or close the <details>.
  e.preventDefault();
  // Open the tab now, in the click, so that the browser permits it; set its address when the
  // index has loaded.
  const tab = window.open("about:blank", "_blank");
  void docsUrl(el).then((url) => {
    if (tab && url) tab.location.href = url;
    else tab?.close();
  });
});

// The mouse on a row marks the text of its node in the editor.
let markedRow: HTMLElement | null = null;
function markRow(row: HTMLElement | null) {
  if (row === markedRow) return;
  markedRow?.classList.remove("marked");
  markedRow = row;
  if (row === null || editor.state.doc !== astDoc) {
    editor.dispatch({ effects: markAstNode.of(null) });
    return;
  }
  row.classList.add("marked");
  const from = Number(row.dataset.from);
  const to = Number(row.dataset.to);
  editor.dispatch({
    effects: [markAstNode.of({ from, to }), EditorView.scrollIntoView(from, { y: "nearest" })],
  });
}
astEl.addEventListener("mouseover", (e) =>
  markRow((e.target as HTMLElement).closest<HTMLElement>("[data-from]")),
);
astEl.addEventListener("mouseleave", () => markRow(null));

// While ⌘ (Ctrl) is held, the type names look like links.
const showLinks = (e: KeyboardEvent | MouseEvent) =>
  astEl.classList.toggle("doc-links", e.metaKey || e.ctrlKey);
window.addEventListener("keydown", showLinks);
window.addEventListener("keyup", showLinks);
astEl.addEventListener("mousemove", showLinks);
window.addEventListener("blur", () => astEl.classList.remove("doc-links"));

astButton.onclick = () => {
  astPane.hidden = !astPane.hidden;
  astButton.setAttribute("aria-pressed", String(!astPane.hidden));
  document.querySelector("main")!.classList.toggle("with-ast", !astPane.hidden);
  updateAst();
};

// ----- Format -----

/**
 * Replaces the text of the editor with pgtk-sql's pretty print of it. Text that pgtk-sql rejects,
 * and a statement with a comment in it, stay as they are.
 */
function formatEditor() {
  const text = editor.state.doc.toString();
  let formatted: string;
  try {
    formatted = formatSql(text);
  } catch (e) {
    // The framing of the document failed. The text stays as it is.
    console.error(e);
    return;
  }
  if (formatted !== text) {
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: formatted } });
  }
}

// ----- Random -----

let worker: Worker | undefined;

function randomStatement(): Promise<string | null> {
  worker ??= new Worker(new URL("./random-worker.ts", import.meta.url), { type: "module" });
  const w = worker;
  return new Promise((resolve) => {
    w.onmessage = (e) => resolve(e.data as string | null);
    w.onerror = (e) => {
      e.preventDefault();
      // The sampler failed and trapped the worker's wasm instance. Start a new worker.
      w.terminate();
      worker = undefined;
      resolve(null);
    };
    w.postMessage(null);
  });
}

// ----- Present mode: large text and strong contrast for a projector -----

function setPresent(on: boolean) {
  document.documentElement.classList.toggle("present", on);
  presentButton.setAttribute("aria-pressed", String(on));
  const url = new URL(location.href);
  if (on) url.searchParams.set("present", "");
  else url.searchParams.delete("present");
  history.replaceState(null, "", url.toString().replace("present=", "present"));
  editor.requestMeasure();
}

presentButton.onclick = () => setPresent(!document.documentElement.classList.contains("present"));
setPresent(new URL(location.href).searchParams.has("present"));

// ----- start -----

async function busy(label: string, work: () => Promise<void>) {
  const buttons = [executeButton, formatButton, randomButton, resetButton, astButton];
  buttons.forEach((b) => (b.disabled = true));
  status.textContent = label;
  try {
    await work();
    status.textContent = "";
  } catch (e) {
    status.textContent = `Failed: ${(e as Error).message}`;
    console.error(e);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

executeButton.onclick = () => busy("Running…", execute);
formatButton.onclick = () =>
  busy("Formatting…", async () => {
    formatEditor();
    updateAst();
  });
resetButton.onclick = () =>
  busy("Resetting the database…", async () => {
    await resetDatabase();
    showNotes([]);
    resultsEl.replaceChildren(muted("The schema and the data are reset."));
  });
randomButton.onclick = () =>
  busy("Sampling…", async () => {
    const statement = await randomStatement();
    if (statement === null) {
      showNotes([
        { severity: "info", title: "The sampler failed.", message: "Click Random again." },
      ]);
      return;
    }
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: statement + ";\n" } });
    showNotes([]);
    updateAst();
    resultsEl.replaceChildren(
      muted("A random statement from pgtk-sql's sampler. It does not know the schema."),
    );
  });

busy("Loading PostgreSQL…", start);
