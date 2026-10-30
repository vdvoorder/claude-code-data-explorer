import os from "os";
import * as fs from "fs/promises";
import { exec, home, readTextFile, window as herdrWindow } from "herdr";
import { builder } from "./table.js";

export const FORMAT = "data-explorer/1";
const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

let found = null;

function isWindows() {
  try {
    const platform = herdrWindow()?.platform;
    if (platform) return platform === "windows";
  } catch {}
  return String(os.platform()).startsWith("win");
}

async function findFolder() {
  const windows = isWindows();
  const sep = windows ? "\\" : "/";
  let base = null;
  try {
    const result = windows
      ? await exec("cmd.exe", ["/d", "/c", "echo", "%LOCALAPPDATA%"])
      : await exec("sh", ["-c", 'case "$XDG_STATE_HOME" in /*) printf "%s" "$XDG_STATE_HOME" ;; *) printf "%s" "$HOME/.local/state" ;; esac']);
    const out = result.stdout.trim();
    if (result.code === 0 && out !== "" && !out.includes("%")) base = out.replace(/[\\/]+$/, "");
  } catch {}
  base ??= windows ? `${home()}\\AppData\\Local` : `${home()}/.local/state`;
  return { dir: [base, "data-explorer", "live"].join(sep), sep, windows };
}

function guessFolder() {
  const windows = isWindows();
  const sep = windows ? "\\" : "/";
  const base = windows ? `${home()}\\AppData\\Local` : `${home()}/.local/state`;
  return { dir: [base, "data-explorer", "live"].join(sep), sep, windows };
}

export function liveFolder() {
  found ??= findFolder();
  return found;
}

export function firstFolder() {
  return guessFolder();
}

export function isTerminalName(terminal) {
  return typeof terminal === "string" && NAME.test(terminal);
}

export function inFolder(path, folder, terminal) {
  const parts = String(path).split(/[\\/]/);
  const base = folder.dir.split(/[\\/]/).length;
  const name = parts[base] ?? "";
  return folder.windows ? name.toLowerCase() === terminal.toLowerCase() : name === terminal;
}

async function readText(path) {
  try {
    return await fs.readFile(path, "utf8");
  } catch {
    try {
      return await readTextFile(path);
    } catch {
      return null;
    }
  }
}

const number = (value, fallback = 0) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const text = (value) => (typeof value === "string" ? value : "");

function entryOf(value) {
  if (value === null || typeof value !== "object" || typeof value.id !== "string" || !Array.isArray(value.columns)) return null;
  const columns = value.columns.map((name) => String(name ?? ""));
  const numeric = columns.map((_, c) => Array.isArray(value.numeric) && value.numeric[c] === true);
  return {
    id: value.id,
    source: text(value.source) || "Table",
    query: text(value.query),
    isPrimary: value.isPrimary === true,
    columns,
    numeric,
    total: number(value.total, number(value.rows)),
    isTotalMinimum: value.isTotalMinimum === true,
    isCapped: value.isCapped === true,
    note: text(value.note),
    slot: Number.isInteger(value.slot) && value.slot >= 0 ? value.slot : -1,
    version: typeof value.version === "string" ? value.version : number(value.version),
    count: Math.max(0, Math.floor(number(value.rows))),
    parts: Math.max(0, Math.floor(number(value.parts))),
  };
}

export async function readIndex(folder, terminal) {
  const dir = folder.dir + folder.sep + terminal;
  const content = await readText(dir + folder.sep + "index.json");
  if (content === null) {
    let there = false;
    try {
      there = await fs.exists(dir);
    } catch {}
    return { state: there ? "unreadable" : "missing" };
  }
  let doc;
  try {
    doc = JSON.parse(content);
  } catch {
    return { state: "unreadable" };
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return { state: "unreadable" };
  if (doc.format !== FORMAT) return { state: "format", format: String(doc.format ?? "none") };
  if (!Array.isArray(doc.results)) return { state: "unreadable" };
  const results = doc.results.map(entryOf).filter((entry) => entry !== null);
  return {
    state: "ok",
    content,
    index: { session: text(doc.session), written: number(doc.written), shown: typeof doc.shown === "string" ? doc.shown : null, results },
  };
}

const CHUNK = 6000;

export async function readRows(folder, terminal, entry, tick) {
  const width = entry.columns.length;
  const table = builder(width);
  if (entry.slot < 0 || entry.parts < 1) return entry.count === 0 ? { state: "ok", data: { cols: table.finish(), n: 0 } } : { state: "incomplete" };
  const dir = folder.dir + folder.sep + terminal + folder.sep;
  for (let part = 0; part < entry.parts; part++) {
    const content = await readText(`${dir}slot-${entry.slot}.${part}.json`);
    if (content === null) return { state: "incomplete" };
    let doc;
    try {
      doc = JSON.parse(content);
    } catch {
      return { state: "incomplete" };
    }
    if (doc === null || doc.id !== entry.id || doc.version !== entry.version || doc.part !== part || !Array.isArray(doc.rows)) return { state: "incomplete" };
    await tick();
    const all = doc.rows.filter((row) => Array.isArray(row));
    doc = null;
    for (let from = 0; from < all.length; from += CHUNK) {
      table.add(all, from, Math.min(all.length, from + CHUNK));
      await tick();
    }
  }
  if (table.count !== entry.count) return { state: "incomplete" };
  const cols = [];
  for (let c = 0; c < width; c++) {
    cols.push(table.column(c));
    await tick();
  }
  return { state: "ok", data: { cols, n: table.count } };
}
