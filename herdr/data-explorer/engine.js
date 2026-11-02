import { MISSING, MIN_WIDTH, ROWS_NAME, columnKinds, copyText, formatNumber, groupKeys, isNarrowed, roleOf, shownName, shownOrder } from "./view.js";
import { cellOf, columnOf, rowsOf } from "./table.js";
import { NUMERIC_WIDEST, WIDEST, ems, emsBetween } from "./metrics.js";

const NAN = /^-?nan$/i;
const DATE_VALUE = /^\d{4}-\d{2}-\d{2}/;
const SEP = "\u0001";
const CHUNK = 2000;
const PART = 8192;
const COPY_CHUNK = 4000;
const SLICE_MS = 30;

const caches = new WeakMap();

export function missing(cell) {
  if (cell === null || cell === undefined || cell === "") return true;
  const n = cell.length;
  return (n === 3 || n === 4) && NAN.test(cell);
}

function cache(owner, name) {
  let all = caches.get(owner);
  if (all === undefined) {
    all = new Map();
    caches.set(owner, all);
  }
  let one = all.get(name);
  if (one === undefined) {
    one = new Map();
    all.set(name, one);
  }
  return one;
}

function* memo(owner, name, key, make) {
  const store = cache(owner, name);
  if (store.has(key)) return store.get(key);
  const value = yield* make();
  store.set(key, value);
  return value;
}

function now(steps) {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

function every(n) {
  const all = new Int32Array(n);
  for (let r = 0; r < n; r++) all[r] = r;
  return all;
}

function* kindOf(result, column) {
  return yield* memo(result.data, "kind", column, function* () {
    const name = result.columns[column];
    if (result.numeric[column]) return columnKinds({ columns: [name], numeric: [true], rows: [] })[0];
    const col = result.data.cols[column];
    let seen = false;
    for (let r = 0; r < col.n; r++) {
      if (r % CHUNK === CHUNK - 1) yield;
      if (col.nulls[r] === 1 || col.starts[r + 1] - col.starts[r] === 1) continue;
      const cell = cellOf(col, r);
      if (missing(cell)) continue;
      seen = true;
      if (!DATE_VALUE.test(cell)) return "text";
    }
    return seen ? "date" : "text";
  });
}

function* widthOf(table, column) {
  return yield* memo(table.cols[column], "width", `${table.columns[column]}:${table.kinds[column]}`, function* () {
    const kind = table.kinds[column] ?? "text";
    const col = table.cols[column];
    let width = Math.max(MIN_WIDTH, (table.columns[column] ?? "").length + 2);
    for (let r = 0; r < col.n; r++) {
      if (r % (4 * CHUNK) === 4 * CHUNK - 1) yield;
      const n = col.starts[r + 1] - col.starts[r] - 1;
      if (kind !== "measure") {
        if (n > width) width = n;
      } else if (n + Math.floor((n - 1) / 3) > width) {
        const cell = cellOf(col, r);
        const shown = missing(cell) ? MISSING.length : formatNumber(cell).length;
        if (shown > width) width = shown;
      }
    }
    return width;
  });
}

function* emWidthOf(table, column) {
  return yield* memo(table.cols[column], "ems", table.kinds[column] ?? "text", function* () {
    const kind = table.kinds[column] ?? "text";
    const col = table.cols[column];
    const most = kind === "measure" ? NUMERIC_WIDEST : WIDEST;
    let width = ems(MISSING);
    for (let r = 0; r < col.n; r++) {
      if (r % CHUNK === CHUNK - 1) yield;
      if (col.nulls[r] === 1) continue;
      const from = col.starts[r];
      const to = col.starts[r + 1] - 1;
      const n = to - from;
      if (n === 0) continue;
      if (kind !== "measure") {
        if (n * most > width) {
          const shown = emsBetween(col.text, from, to);
          if (shown > width) width = shown;
        }
      } else if ((n + Math.floor((n - 1) / 3)) * most > width) {
        const cell = col.text.slice(from, to);
        const shown = ems(missing(cell) ? MISSING : formatNumber(cell));
        if (shown > width) width = shown;
      }
    }
    return width;
  });
}

function* sortedCopy(values) {
  const n = values.length;
  const typed = ArrayBuffer.isView(values);
  let from = values.slice();
  for (let i = 0; i < n; i += PART) {
    if (typed) from.subarray(i, Math.min(n, i + PART)).sort();
    else {
      const part = from.slice(i, Math.min(n, i + PART)).sort();
      for (let k = 0; k < part.length; k++) from[i + k] = part[k];
    }
    yield;
  }
  let to = typed ? new values.constructor(n) : new Array(n);
  for (let width = PART; width < n; width *= 2) {
    let done = 0;
    for (let left = 0; left < n; left += 2 * width) {
      const middle = Math.min(n, left + width);
      const right = Math.min(n, left + 2 * width);
      let a = left;
      let b = middle;
      let k = left;
      while (a < middle && b < right) {
        to[k++] = from[b] < from[a] ? from[b++] : from[a++];
        if (++done % (4 * CHUNK) === 0) yield;
      }
      while (a < middle) to[k++] = from[a++];
      while (b < right) to[k++] = from[b++];
    }
    const swap = from;
    from = to;
    to = swap;
    yield;
  }
  return from;
}

function* textKeys(col, rows) {
  const n = rows.length;
  const ranks = new Int32Array(n);
  const seen = new Map();
  const list = [];
  for (let i = 0; i < n; i++) {
    if (i % CHUNK === CHUNK - 1) yield;
    const cell = cellOf(col, rows[i]);
    if (missing(cell)) {
      ranks[i] = -1;
      continue;
    }
    const text = cell.toLowerCase();
    let id = seen.get(text);
    if (id === undefined) {
      id = list.length;
      list.push(text);
      seen.set(text, id);
    }
    ranks[i] = id;
  }
  yield;
  const sorted = yield* sortedCopy(list);
  const rankOf = new Int32Array(list.length);
  for (let i = 0; i < sorted.length; i++) {
    if (i % CHUNK === CHUNK - 1) yield;
    rankOf[seen.get(sorted[i])] = i;
  }
  for (let i = 0; i < n; i++) if (ranks[i] >= 0) ranks[i] = rankOf[ranks[i]];
  return { ranks, count: list.length, numbers: list.length };
}

function* numberKeys(col) {
  const n = col.n;
  const ranks = new Int32Array(n);
  const values = new Float64Array(n);
  const odd = [];
  let present = 0;
  for (let r = 0; r < n; r++) {
    if (r % CHUNK === CHUNK - 1) yield;
    const cell = cellOf(col, r);
    if (missing(cell)) {
      ranks[r] = -1;
      continue;
    }
    const value = Number(cell);
    if (!Number.isFinite(value)) {
      ranks[r] = -2;
      odd.push(r);
      continue;
    }
    values[present] = value;
    present += 1;
  }
  yield;
  const sorted = yield* sortedCopy(values.subarray(0, present));
  const rankOf = new Map();
  let count = 0;
  for (let i = 0; i < present; i++) {
    if (i % CHUNK === CHUNK - 1) yield;
    if (i === 0 || sorted[i] !== sorted[i - 1]) {
      rankOf.set(sorted[i], count);
      count += 1;
    }
  }
  let k = 0;
  for (let r = 0; r < n; r++) {
    if (r % CHUNK === CHUNK - 1) yield;
    if (ranks[r] !== 0) continue;
    ranks[r] = rankOf.get(values[k]);
    k += 1;
  }
  const numbers = count;
  if (odd.length > 0) {
    const text = yield* textKeys(col, odd);
    for (let i = 0; i < odd.length; i++) ranks[odd[i]] = count + text.ranks[i];
    count += text.count;
  }
  return { ranks, count, numbers };
}

function* keysOf(table, column) {
  const numeric = table.numeric[column] === true;
  return yield* memo(table.cols[column], "keys", String(numeric), function* () {
    const col = table.cols[column];
    return numeric ? yield* numberKeys(col) : yield* textKeys(col, every(col.n));
  });
}

function* sortSteps(table, indexes, sort) {
  if (!sort) return indexes;
  const { ranks, count, numbers } = yield* keysOf(table, sort.column);
  const counts = new Int32Array(count);
  for (let i = 0; i < indexes.length; i++) {
    const rank = ranks[indexes[i]];
    if (rank >= 0) counts[rank] += 1;
  }
  yield;
  const starts = new Int32Array(count);
  let at = 0;
  if (sort.isDescending) {
    for (let k = numbers - 1; k >= 0; k--) {
      starts[k] = at;
      at += counts[k];
    }
    for (let k = numbers; k < count; k++) {
      starts[k] = at;
      at += counts[k];
    }
  } else {
    for (let k = 0; k < count; k++) {
      starts[k] = at;
      at += counts[k];
    }
  }
  const out = new Int32Array(indexes.length);
  for (let i = 0; i < indexes.length; i++) {
    const r = indexes[i];
    const rank = ranks[r];
    if (rank >= 0) {
      out[starts[rank]] = r;
      starts[rank] += 1;
    } else {
      out[at] = r;
      at += 1;
    }
  }
  return out;
}

export function sortIndexes(table, indexes, sort) {
  return now(sortSteps(table, Int32Array.from(indexes), sort));
}

function* hayOf(col) {
  return yield* memo(col, "hay", "lower", function* () {
    const pieces = [];
    let same = true;
    for (let a = 0; a < col.n && same; a += CHUNK) {
      const b = Math.min(col.n, a + CHUNK);
      const raw = col.text.slice(col.starts[a], col.starts[b]);
      const low = raw.toLowerCase();
      if (low.length !== raw.length) same = false;
      pieces.push(low);
      yield;
    }
    if (same) {
      const text = pieces.join("");
      yield;
      return { text, starts: col.starts };
    }
    const cells = new Array(col.n);
    for (let r = 0; r < col.n; r++) {
      if (r % CHUNK === CHUNK - 1) yield;
      cells[r] = col.nulls[r] === 1 ? null : cellOf(col, r).toLowerCase();
    }
    const lowered = columnOf(cells);
    return { text: lowered.text, starts: lowered.starts };
  });
}

function* matchSteps(result, view) {
  const data = result.data;
  const n = data.n;
  const needle = view.filter.trim().toLowerCase();
  if (needle === "") return every(n);
  const marks = new Uint8Array(n);
  if (needle.includes(SEP)) {
    for (let r = 0; r < n; r++) {
      if (r % CHUNK === CHUNK - 1) yield;
      if (view.order.some((c) => (cellOf(data.cols[c], r) ?? "").toLowerCase().includes(needle))) marks[r] = 1;
    }
  } else {
    for (const c of view.order) {
      const { text, starts } = yield* hayOf(data.cols[c]);
      let r = 0;
      let mark = CHUNK;
      let at = text.indexOf(needle);
      while (at >= 0) {
        while (starts[r + 1] <= at) r += 1;
        marks[r] = 1;
        r += 1;
        if (r >= n) break;
        if (r >= mark) {
          mark = r + CHUNK;
          yield;
        }
        at = text.indexOf(needle, starts[r]);
      }
      yield;
    }
  }
  let count = 0;
  for (let r = 0; r < n; r++) count += marks[r];
  const out = new Int32Array(count);
  let k = 0;
  for (let r = 0; r < n; r++) if (marks[r] === 1) out[k++] = r;
  return out;
}

function compareCells(a, b, isNumeric) {
  if (isNumeric) {
    const x = Number(a);
    const y = Number(b);
    if (Number.isFinite(x) && Number.isFinite(y)) return x - y;
  }
  const x = (a ?? "").toLowerCase();
  const y = (b ?? "").toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

function decimalsOf(cell) {
  const dot = cell.lastIndexOf(".");
  if (dot < 0 || dot === cell.length - 1) return 0;
  for (let i = dot + 1; i < cell.length; i++) {
    const code = cell.charCodeAt(i);
    if (code < 48 || code > 57) return 0;
  }
  return cell.length - dot - 1;
}

function fixed(value, decimals) {
  const text = value.toFixed(Math.min(20, decimals));
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

function* aggregate(col, members, how, isNumeric) {
  const step = CHUNK / 2;
  if (how === "count") {
    let count = 0;
    for (let i = 0; i < members.length; i++) {
      if (i % step === step - 1) yield;
      if (!missing(cellOf(col, members[i]))) count += 1;
    }
    return String(count);
  }
  if (how === "distinct") {
    const seen = new Set();
    for (let i = 0; i < members.length; i++) {
      if (i % step === step - 1) yield;
      const cell = cellOf(col, members[i]);
      if (!missing(cell)) seen.add(cell);
    }
    return String(seen.size);
  }
  if (how === "min" || how === "max") {
    const sign = how === "min" ? -1 : 1;
    let best = null;
    for (let i = 0; i < members.length; i++) {
      if (i % step === step - 1) yield;
      const cell = cellOf(col, members[i]);
      if (missing(cell)) continue;
      if (best === null || sign * compareCells(cell, best, isNumeric) > 0) best = cell;
    }
    return best;
  }
  let sum = 0;
  let count = 0;
  let decimals = 0;
  for (let i = 0; i < members.length; i++) {
    if (i % step === step - 1) yield;
    const cell = cellOf(col, members[i]);
    if (missing(cell)) continue;
    const value = Number(cell);
    if (!Number.isFinite(value)) continue;
    sum += value;
    count += 1;
    const d = decimalsOf(cell);
    if (d > decimals) decimals = d;
  }
  if (count === 0) return null;
  return how === "sum" ? fixed(sum, decimals) : fixed(sum / count, decimals + 2);
}

function* valueIds(col) {
  return yield* memo(col, "ids", "exact", function* () {
    const ids = new Int32Array(col.n);
    const seen = new Map();
    for (let r = 0; r < col.n; r++) {
      if (r % CHUNK === CHUNK - 1) yield;
      const cell = cellOf(col, r);
      if (missing(cell)) continue;
      let id = seen.get(cell);
      if (id === undefined) {
        id = seen.size + 1;
        seen.set(cell, id);
      }
      ids[r] = id;
    }
    return { ids, count: seen.size + 1 };
  });
}

function* groupsOf(data, keys, matched) {
  if (keys.length === 0) return [Array.from(matched)];
  const columns = [];
  for (const c of keys) columns.push(yield* valueIds(data.cols[c]));
  let span = 1;
  for (const one of columns) span *= one.count;
  const numeric = span < 2 ** 52;
  const index = new Map();
  const groups = [];
  for (let i = 0; i < matched.length; i++) {
    if (i % CHUNK === CHUNK - 1) yield;
    const r = matched[i];
    let key;
    if (columns.length === 1) key = columns[0].ids[r];
    else if (numeric) {
      key = 0;
      for (const one of columns) key = key * one.count + one.ids[r];
    } else key = columns.map((one) => one.ids[r]).join(",");
    let at = index.get(key);
    if (at === undefined) {
      at = groups.length;
      index.set(key, at);
      groups.push([r]);
    } else groups[at].push(r);
  }
  return groups;
}

function keepsKind(role) {
  return role === null || role === "group" || role === "off" || role === "min" || role === "max";
}

function* groupedTable(result, view, matched) {
  const data = result.data;
  const keys = groupKeys(view);
  const roles = result.columns.map((_, c) => roleOf(view, c));
  const groups = yield* groupsOf(data, keys, matched);
  yield;
  const cols = [];
  for (const [c, role] of roles.entries()) {
    const out = new Array(groups.length);
    const col = data.cols[c];
    let done = 0;
    for (let g = 0; g < groups.length; g++) {
      const members = groups[g];
      if (role === null || role === "off") out[g] = null;
      else if (role === "group") out[g] = members[0] === undefined ? null : cellOf(col, members[0]);
      else {
        out[g] = yield* aggregate(col, members, role, result.numeric[c] === true);
        done += 1;
        if (done >= 200) {
          done = 0;
          yield;
        }
      }
    }
    cols.push(columnOf(out));
    yield;
  }
  cols.push(columnOf(groups.map((members) => String(members.length))));
  const kinds = [];
  for (let c = 0; c < result.columns.length; c++) kinds.push(yield* kindOf(result, c));
  return {
    columns: [...result.columns.map((_, c) => shownName(result, view, c)), ROWS_NAME],
    numeric: [...roles.map((role, c) => (keepsKind(role) ? result.numeric[c] === true : true)), true],
    kinds: [...roles.map((role, c) => (keepsKind(role) ? kinds[c] ?? "text" : "measure")), "measure"],
    cols,
    n: groups.length,
  };
}

function* widthsOf(table) {
  const widths = [];
  const measured = [];
  for (let c = 0; c < table.columns.length; c++) {
    widths.push(yield* widthOf(table, c));
    yield;
    measured.push(yield* emWidthOf(table, c));
    yield;
  }
  return { widths, ems: measured };
}

function wholeKey(view) {
  return JSON.stringify([view.order, view.group]);
}

function* computeSteps(result, view) {
  const data = result.data;
  const kinds = [];
  for (let c = 0; c < result.columns.length; c++) {
    kinds.push(yield* kindOf(result, c));
    yield;
  }
  const matched = yield* matchSteps(result, view);
  yield;
  if (!view.group) {
    const table = { columns: result.columns, numeric: result.numeric, kinds, cols: data.cols, n: data.n };
    const { widths, ems: measured } = yield* widthsOf(table);
    const kept = yield* sortSteps(table, matched, view.sort);
    return { table, order: view.order, kept, matched: matched.length, widths, ems: measured };
  }
  const table = yield* groupedTable(result, view, matched);
  let { widths, ems: measured } = yield* widthsOf(table);
  if (isNarrowed(view)) {
    const store = cache(data, "whole");
    let whole = store.get(wholeKey(view));
    if (whole === undefined) {
      const all = yield* groupedTable(result, view, every(data.n));
      whole = yield* widthsOf(all);
      store.set(wholeKey(view), whole);
    }
    widths = widths.map((width, c) => Math.max(width, whole.widths[c] ?? 0));
    measured = measured.map((width, c) => Math.max(width, whole.ems[c] ?? 0));
  }
  const kept = yield* sortSteps(table, every(table.n), view.sort);
  return { table, order: shownOrder(result, view), kept, matched: matched.length, widths, ems: measured };
}

export async function compute(result, view, tick) {
  const steps = computeSteps(result, view);
  let since = Date.now();
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    if (Date.now() - since >= SLICE_MS) {
      await tick();
      since = Date.now();
    }
  }
}

export async function copyTable(table, order, kept, tick) {
  const parts = [];
  for (let from = 0; from < kept.length || from === 0; from += COPY_CHUNK) {
    const slice = kept.slice(from, from + COPY_CHUNK);
    const rows = rowsOf(table, slice);
    const text = copyText({ columns: table.columns, numeric: table.numeric, kinds: table.kinds, rows }, order, rows.map((_, i) => i));
    parts.push(from === 0 ? text : text.slice(text.indexOf("\n") + 1));
    if (from + COPY_CHUNK < kept.length) await tick();
  }
  return parts.join("\n");
}

export function changeSource(result) {
  const row = result.columns.map((_, c) => (result.numeric[c] ? "0" : now(kindOf(result, c)) === "date" ? "2000-01-01" : "x"));
  return { ...result, rows: [row] };
}

export function cell(table, r, c) {
  return cellOf(table.cols[c], r);
}

export const testing = {
  kindOf: (result, column) => now(kindOf(result, column)),
  widthOf: (table, column) => now(widthOf(table, column)),
  emWidthOf: (table, column) => now(emWidthOf(table, column)),
  matchRows: (result, view) => now(matchSteps(result, view)),
  groupTableNow: (result, view, matched) => now(groupedTable(result, view, Int32Array.from(matched))),
};
