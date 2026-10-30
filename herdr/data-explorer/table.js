const SEP = "\u0001";

export function columnOf(cells) {
  const n = cells.length;
  const starts = new Int32Array(n + 1);
  const nulls = new Uint8Array(n);
  const texts = new Array(n);
  let at = 0;
  for (let r = 0; r < n; r++) {
    const cell = cells[r];
    const text = cell === null || cell === undefined ? "" : String(cell);
    if (cell === null || cell === undefined) nulls[r] = 1;
    texts[r] = text;
    starts[r] = at;
    at += text.length + 1;
  }
  starts[n] = at;
  return { text: texts.join(SEP), starts, nulls, n };
}

export function builder(width) {
  const pieces = Array.from({ length: width }, () => []);
  const starts = Array.from({ length: width }, () => []);
  const nulls = Array.from({ length: width }, () => []);
  const at = new Array(width).fill(0);
  let n = 0;
  return {
    add(rows, from, to) {
      for (let c = 0; c < width; c++) {
        const k = to - from;
        const texts = new Array(k);
        const s = new Int32Array(k);
        const z = new Uint8Array(k);
        let offset = at[c];
        for (let i = 0; i < k; i++) {
          const cell = rows[from + i][c];
          let text;
          if (cell === null || cell === undefined) {
            text = "";
            z[i] = 1;
          } else text = typeof cell === "string" ? cell : String(cell);
          texts[i] = text;
          s[i] = offset;
          offset += text.length + 1;
        }
        at[c] = offset;
        pieces[c].push(texts.join(SEP));
        starts[c].push(s);
        nulls[c].push(z);
      }
      n += to - from;
    },
    get count() {
      return n;
    },
    column(c) {
      const s = new Int32Array(n + 1);
      const z = new Uint8Array(n);
      let r = 0;
      for (let p = 0; p < starts[c].length; p++) {
        s.set(starts[c][p], r);
        z.set(nulls[c][p], r);
        r += starts[c][p].length;
      }
      s[n] = at[c];
      return { text: pieces[c].join(SEP), starts: s, nulls: z, n };
    },
    finish() {
      return Array.from({ length: width }, (_, c) => this.column(c));
    },
  };
}

export function cellOf(column, r) {
  if (column.nulls[r] === 1) return null;
  return column.text.slice(column.starts[r], column.starts[r + 1] - 1);
}

export function tableOf(columns, numeric, rows) {
  const cols = columns.map((_, c) => columnOf(rows.map((row) => row[c] ?? null)));
  return { columns, numeric, cols, n: rows.length };
}

export function rowsOf(table, indexes) {
  const out = new Array(indexes.length);
  for (let i = 0; i < indexes.length; i++) {
    const r = indexes[i];
    out[i] = table.cols.map((column) => cellOf(column, r));
  }
  return out;
}
