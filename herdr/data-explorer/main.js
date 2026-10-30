import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { focused, notify, panes, props, settings, spaces, theme, watchFolder } from "herdr";
import {
  GAP,
  MEASURES,
  MISSING,
  bringToFront,
  canAggregate,
  columnsText,
  countText,
  cycleSort,
  fitColumns,
  footerText,
  formatNumber,
  freshView,
  headLabel,
  hideColumn,
  isDefaultView,
  isDescendingFirst,
  isMissing,
  moveColumn,
  roleOf,
  rowsColumn,
  scopeText,
  setAggregation,
  toggleKey,
  ungroup,
  viewChanges,
  viewSignature,
} from "./view.js";
import { cell as cellAt, changeSource, compute, copyTable } from "./engine.js";
import { firstFolder, inFolder, isTerminalName, liveFolder, readIndex, readRows } from "./live.js";

const TEXT = 12;
const CHAR = TEXT * 0.6;
const ROW = 20;
const LINE = 24;
const PAD = 12;
const RECHECK = 10000;
const RETRY = 5000;
const SETTLE = 120;
const KEEP_ROWS = 300000;
const CONTROL = 16;
const GROUP_OPTIONS = ["off", "group", ...MEASURES.filter((measure) => measure !== "off")];
const SHELL = /^(Bash|PowerShell)( in a subagent)?$/;
const BUILD = Math.random();
const STALL = 8000;
const TRIES = 2;

const SENTENCES = {
  none: "Focus a terminal to see the tables of its Claude Code session.",
  bad: "This terminal's address cannot name a data folder, so the panel has no tables for it.",
  missing: "No tables for this terminal. They appear once Claude Code runs here with the data-explorer mod.",
  remote: "This terminal runs on another machine. The panel shows the tables of terminals on this computer only.",
  unreadable: "The table list of this terminal could not be read. The panel reads it again when it changes.",
  empty: "No table yet. Tables Claude runs into show up here: query results, CSV, JSON and Excel files, tables in command output, tool results and web pages, and tables in your messages and Claude's replies.",
  incomplete: "The rows of this table are still being written. The panel reads them again when the files change.",
  stalled: "The panel stopped while it read this table. It reads it again when the files change.",
};

const oneLine = (text) => text.replace(/\s+/g, " ").trim();
const plural = (n, one, many) => `${countText(n)} ${n === 1 ? one : many}`;

function entryLabel(entry) {
  return `${entry.source}: ${plural(entry.count, "row", "rows")} × ${plural(entry.columns.length, "column", "columns")}`;
}

function validView(view, result) {
  if (!view || view.resultId !== result.id) return false;
  const n = result.columns.length;
  const seen = new Set([...view.order, ...view.hidden]);
  return seen.size === n && [...seen].every((c) => Number.isInteger(c) && c >= 0 && c < n);
}

function displayCell(cell, kind) {
  if (isMissing(cell)) return MISSING;
  return kind === "measure" ? formatNumber(cell ?? "") : cell ?? "";
}

export default class DataExplorer extends View {
  init(_props, cx) {
    this.width = 368;
    this.terminal = null;
    this.lastFocused = null;
    this.folder = null;
    this.entries = new Map();
    this.tables = new Map();
    this.failed = new Map();
    this.follow = new Map();
    this.views = new Map();
    this.panels = new Map();
    this.undos = new Map();
    this.tries = new Map();
    this.done = null;
    this.want = null;
    this.shown = null;
    this.shownKey = null;
    this.range = { start: 0, end: 0 };
    this.footer = { start: 0, end: 0 };
    this.typing = false;
    this.focus = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new();
    this.input = InputState.new({ placeholder: "type a filter" });
    this.inputValue = "";
    this.input.on("change", (_e, cx) => {
      const value = this.input.value();
      if (value === this.inputValue) return;
      this.inputValue = value;
      this.change((view) => ({ ...view, filter: value }), cx);
    });
    this.input.on("focus", (_e, cx) => {
      this.typing = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.typing = false;
      cx.notify();
    });
    this.start(cx);
  }

  start(cx) {
    this.build = BUILD;
    this.busy = null;
    this.loading = null;
    this.reading = null;
    this.copying = null;
    this.watch(cx);
    cx.spawn(async (cx) => {
      for (let beat = 0; this.build === BUILD; beat += 1) {
        await cx.sleep(250);
        const moved = this.range.start !== this.footer.start || this.range.end !== this.footer.end;
        if (moved || (beat % 8 === 7 && this.unstick())) cx.notify();
      }
    });
  }

  unstick() {
    const at = Date.now();
    let changed = false;
    if (this.loading?.build === BUILD && at - this.loading.beat > STALL) {
      const { key, version } = this.loading;
      const tries = (this.tries.get(key) ?? 0) + 1;
      this.tries.set(key, tries);
      if (tries >= TRIES) {
        this.failed.set(key, version);
        this.stalled = key;
      }
      this.loading = null;
      changed = true;
    }
    if (this.busy === BUILD && at - this.busyBeat > STALL) {
      this.busy = null;
      this.busyTask = null;
      this.want = null;
      this.error = "the panel stopped while it computed this view. Change the view to try again.";
      changed = true;
    }
    if (this.reading === BUILD && at - this.readingBeat > STALL) {
      this.reading = null;
      changed = true;
    }
    return changed;
  }

  async close() {
    this.scroll?.release();
    this.input?.release();
  }

  watch(cx) {
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (this.folder === null) {
        this.folder = firstFolder();
        this.reload(cx);
      }
      await cx.sleep(2000);
      const folder = await liveFolder();
      if (folder.dir !== this.folder.dir) {
        this.folder = folder;
        this.entries.clear();
        this.reload(cx);
        cx.notify();
      }
      let waiting = null;
      while (this.build === BUILD) {
        waiting ??= watchFolder(this.folder.dir).then(
          (paths) => ({ paths }),
          () => ({ failed: true }),
        );
        const result = await Promise.race([waiting, cx.sleep(RECHECK).then(() => null)]);
        if (result === null) {
          this.reload(cx);
          continue;
        }
        waiting = null;
        if (result.failed) {
          await cx.sleep(RETRY);
          this.reload(cx);
          continue;
        }
        const terminal = this.terminal;
        if (terminal && result.paths.some((path) => inFolder(path, this.folder, terminal))) {
          await cx.sleep(SETTLE);
          this.reload(cx, true);
        }
      }
    });
  }

  reload(cx, changed = false) {
    const terminal = this.terminal;
    if (!terminal || !this.folder || !isTerminalName(terminal)) return;
    if (changed) for (const key of [...this.failed.keys()]) if (key.startsWith(`${terminal}\n`)) this.failed.delete(key);
    if (this.reading === BUILD) {
      this.again = true;
      return;
    }
    this.reading = BUILD;
    this.readingBeat = Date.now();
    cx.spawn(async (cx) => {
      let result;
      try {
        result = await readIndex(this.folder, terminal);
      } catch {
        result = { state: "unreadable" };
      }
      this.reading = null;
      const updated = this.apply(terminal, result);
      if (this.again || terminal !== this.terminal) {
        this.again = false;
        this.reload(cx);
      }
      if (updated || changed) cx.notify();
    });
  }

  apply(terminal, result) {
    const old = this.entries.get(terminal);
    if (result.state === "ok") {
      if (old?.state === "ok" && old.content === result.content) return false;
      this.entries.set(terminal, result);
      const ids = new Set(result.index.results.map((entry) => entry.id));
      for (const key of [...this.tables.keys()]) if (key.startsWith(`${terminal}\n`) && !ids.has(key.slice(terminal.length + 1))) this.tables.delete(key);
      return true;
    }
    if (result.state === "unreadable" && old?.index) return false;
    if (old?.state === result.state && old?.format === result.format) return false;
    this.entries.set(terminal, result);
    return true;
  }

  wanted() {
    const own = props()?.terminal;
    if (typeof own === "string" && own !== "") return own;
    const now = focused()?.terminal;
    if (now) this.lastFocused = now;
    return this.lastFocused;
  }

  where(terminal) {
    const pane = panes().find((one) => one.terminal === terminal);
    const space = pane ? spaces().find((one) => one.tabs.some((tab) => tab.id === pane.tab)) : undefined;
    const tab = space?.tabs.find((one) => one.id === pane.tab);
    return space && tab ? `${space.name} / ${tab.name} (${terminal})` : terminal;
  }

  shownId(terminal, index) {
    const has = (id) => index.results.some((entry) => entry.id === id);
    const follow = this.follow.get(terminal);
    if (follow && follow.shown === index.shown && has(follow.picked)) return follow.picked;
    if (follow) this.follow.delete(terminal);
    if (index.shown !== null && has(index.shown)) return index.shown;
    return index.results[0]?.id ?? null;
  }

  load(terminal, entry, cx) {
    const key = `${terminal}\n${entry.id}`;
    const ticket = `${key}\n${entry.version}`;
    if (this.loading?.build === BUILD || this.failed.get(key) === entry.version) return;
    const loading = { ticket, key, version: entry.version, build: BUILD, beat: Date.now() };
    this.loading = loading;
    cx.spawn(async (cx) => {
      let got;
      try {
        got = await readRows(this.folder, terminal, entry, async () => {
          loading.beat = Date.now();
          await cx.sleep(0);
          loading.beat = Date.now();
        });
      } catch {
        got = { state: "incomplete" };
      }
      if (this.loading !== loading) return;
      this.loading = null;
      this.tries.delete(key);
      if (got.state === "ok") {
        this.failed.delete(key);
        this.tables.set(key, { version: entry.version, data: got.data, used: Date.now() });
        this.trim(key);
      } else this.failed.set(key, entry.version);
      cx.notify();
    });
  }

  trim(keep) {
    let total = 0;
    const list = [...this.tables.entries()].sort((a, b) => b[1].used - a[1].used);
    for (const [key, table] of list) {
      total += table.data.n;
      if (key !== keep && total > KEEP_ROWS) this.tables.delete(key);
    }
  }

  request(job, cx) {
    this.want = job;
    if (this.busy === BUILD) return;
    this.busy = BUILD;
    this.busyBeat = Date.now();
    const busy = { live: true };
    this.busyTask = busy;
    cx.spawn(async (cx) => {
      try {
        while (this.want !== null) {
          const next = this.want;
          this.want = null;
          const done = this.done;
          if (done && done.data === next.result.data && done.signature === next.signature) continue;
          let value = null;
          try {
            value = await compute(next.result, next.view, async () => {
              this.busyBeat = Date.now();
              await cx.sleep(0);
              this.busyBeat = Date.now();
            });
          } catch (error) {
            this.error = String(error);
            cx.notify();
          }
          if (this.busyTask !== busy) return;
          if (value === null) continue;
          const reorders =
            !done ||
            done.data !== next.result.data ||
            done.view.filter.trim() !== next.view.filter.trim() ||
            JSON.stringify(done.view.sort) !== JSON.stringify(next.view.sort) ||
            JSON.stringify(done.view.group) !== JSON.stringify(next.view.group);
          this.done = { key: next.key, data: next.result.data, signature: next.signature, view: next.view, value };
          this.error = null;
          cx.notify();
          if (reorders) {
            try {
              this.scroll.scroll_to_item(0);
            } catch {}
          }
        }
      } catch (error) {
        this.error = String(error);
        cx.notify();
      } finally {
        if (this.busyTask === busy) this.busy = null;
      }
    });
  }

  change(fn, cx) {
    const shown = this.shown;
    if (!shown) return;
    const before = shown.view;
    const after = fn(before);
    if (viewSignature(after) === viewSignature(before)) return;
    this.views.set(shown.key, after);
    this.undos.delete(shown.key);
    if (isDefaultView(shown.result, after) && this.panels.get(shown.terminal) === "changes") this.panels.set(shown.terminal, "table");
    cx.notify();
  }

  setInput(value) {
    this.inputValue = value;
    if (this.input.value() !== value) this.input.set_value(value);
  }

  panel(terminal) {
    return this.panels.get(terminal) ?? "table";
  }

  togglePanel(target, cx) {
    const shown = this.shown;
    if (!shown) return;
    this.panels.set(shown.terminal, this.panel(shown.terminal) === target ? "table" : target);
    cx.notify();
  }

  backToTable(cx) {
    const shown = this.shown;
    if (!shown) return;
    this.panels.set(shown.terminal, "table");
    cx.notify();
  }

  pick(entry, cx) {
    const shown = this.shown;
    if (!shown) return;
    const index = this.entries.get(shown.terminal)?.index;
    if (!index) return;
    if (entry.id !== shown.result.id) this.follow.set(shown.terminal, { picked: entry.id, shown: index.shown });
    this.panels.set(shown.terminal, "table");
    cx.notify();
  }

  reset(cx) {
    const shown = this.shown;
    if (!shown) return;
    this.undos.set(shown.key, shown.view);
    this.views.set(shown.key, freshView(shown.result));
    this.panels.set(shown.terminal, "table");
    this.setInput("");
    cx.notify();
  }

  undoReset(cx) {
    const shown = this.shown;
    const undo = shown ? this.undos.get(shown.key) : undefined;
    if (!shown || !undo) return;
    this.views.set(shown.key, undo);
    this.undos.delete(shown.key);
    this.setInput(undo.filter);
    cx.notify();
  }

  clearFilter(cx) {
    this.setInput("");
    this.change((view) => ({ ...view, filter: "" }), cx);
    this.input.focus();
  }

  copy(cx) {
    const done = this.done;
    if (!done || this.copying === BUILD || !this.shown || done.key !== this.shown.key) return;
    const { table, order, kept } = done.value;
    this.copying = BUILD;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const text = await copyTable(table, order, kept, () => cx.sleep(0));
        cx.write_to_clipboard(text);
        notify({ title: `Copied ${plural(kept.length, "row", "rows")} and ${order.length} columns, tab-separated`, level: "success", timeout: 4000 });
      } catch (error) {
        notify({ title: "Data explorer: nothing copied", body: String(error), level: "error" });
      } finally {
        this.copying = null;
        cx.notify();
      }
    });
  }

  key(e, cx) {
    if (e.key === "escape" && this.typing) {
      this.typing = false;
      this.focus.focus();
      cx.stop_propagation();
      cx.notify();
    } else if (e.key === "escape" && this.shown && this.panel(this.shown.terminal) !== "table") {
      this.backToTable(cx);
      cx.stop_propagation();
    }
  }

  sentence(t, text) {
    return div().p(PAD + 2).text_color(t.muted).child(text);
  }

  button(t, id, label, onPress, options = {}) {
    const enabled = options.enabled !== false;
    return div()
      .id(id)
      .h(LINE - 2)
      .px(CHAR)
      .flex()
      .items_center()
      .flex_none()
      .rounded(4)
      .border_1()
      .border_color(t.border)
      .whitespace_nowrap()
      .text_color(enabled ? (options.ink ? t.foreground : t.muted) : t.dim)
      .when(options.width !== undefined, (el) => el.w(options.width).justify_center())
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => {
        if (enabled) onPress(cx);
      })
      .child(label);
  }

  plain(t, id, label, onPress, options = {}) {
    const enabled = options.enabled !== false;
    return div()
      .id(id)
      .h(options.height ?? LINE - 2)
      .flex()
      .items_center()
      .flex_none()
      .rounded(3)
      .whitespace_nowrap()
      .when(options.width !== undefined, (el) => el.w(options.width).justify_center())
      .when(options.width === undefined, (el) => el.px(CHAR / 2))
      .text_color(!enabled ? t.dim : options.ink ? t.foreground : t.muted)
      .when(options.underline === true, (el) => el.underline())
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => {
        if (enabled) onPress(cx);
      })
      .child(label);
  }

  render(cx) {
    if (this.build !== BUILD) this.start(cx);
    const copying = this.copying === BUILD;
    const t = theme();
    const terminal = this.wanted();
    if (terminal !== this.terminal) {
      this.terminal = terminal;
      this.reload(cx);
    }
    this.shown = null;

    const root = v_flex()
      .id("data-root")
      .size_full()
      .min_h(0)
      .rounded(10)
      .overflow_hidden()
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(TEXT)
      .track_focus(this.focus)
      .on_key_down((e, cx) => this.key(e, cx))
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.width) >= 1) {
          this.width = size.width;
          cx.notify();
        }
      })
      .child(
        h_flex()
          .min_h(42)
          .flex_none()
          .px(14)
          .py(6)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(div().font_semibold().text_size(13).child("Data"))
          .child(div().flex_1().min_w(0).text_right().text_color(t.dim).child(terminal ? this.where(terminal) : "")),
      );

    if (!terminal) return root.child(this.sentence(t, SENTENCES.none));
    if (terminal.includes("/")) return root.child(this.sentence(t, SENTENCES.remote));
    if (!isTerminalName(terminal)) return root.child(this.sentence(t, SENTENCES.bad));
    const entry = this.entries.get(terminal);
    if (entry === undefined) return root;
    if (entry.state === "missing") return root.child(this.sentence(t, SENTENCES.missing));
    if (entry.state === "format") return root.child(this.sentence(t, `The tables of this terminal have a format this panel does not read: ${entry.format}.`));
    if (!entry.index) return root.child(this.sentence(t, SENTENCES.unreadable));
    const index = entry.index;
    if (index.results.length === 0) return root.child(this.sentence(t, SENTENCES.empty));

    const id = this.shownId(terminal, index);
    const meta = index.results.find((one) => one.id === id);
    const key = `${terminal}\n${meta.id}`;
    const held = this.tables.get(key);
    if (!held || held.version !== meta.version) this.load(terminal, meta, cx);
    if (!held) {
      const failed = this.failed.get(key) === meta.version;
      const text = failed ? (this.stalled === key ? SENTENCES.stalled : SENTENCES.incomplete) : `Reading ${plural(meta.count, "row", "rows")} of ${meta.source}…`;
      return root.child(this.sentence(t, text));
    }
    held.used = Date.now();
    const { slot, version, count, parts, ...rest } = meta;
    const result = { ...rest, rows: { length: held.data.n }, data: held.data };
    const stored = this.views.get(key);
    const view = validView(stored, result) ? { ...freshView(result), ...stored } : freshView(result);
    if (!validView(stored, result)) this.views.set(key, view);
    if (this.shownKey !== key) {
      this.shownKey = key;
      this.setInput(view.filter);
    }
    this.shown = { key, terminal, result, view, index };

    const signature = viewSignature(view);
    const done = this.done && this.done.key === key && this.done.data === held.data ? this.done : null;
    if (!done || done.signature !== signature) this.request({ key, result, view, signature }, cx);
    if (!done) return root.child(this.sentence(t, this.error ? `The table could not be prepared: ${this.error}` : `Preparing ${plural(result.rows.length, "row", "rows")}…`));

    const shownView = done.view;
    const { table, order, kept, matched, widths } = done.value;
    const kinds = table.kinds;
    const rowsAt = rowsColumn(result);
    const name = (c) => table.columns[c] ?? `column ${c + 1}`;
    const bodyPx = Math.max(0, this.width - 2 - 2 * PAD);
    const bodyColumns = Math.max(20, Math.floor(bodyPx / CHAR));
    const { fitting, past } = fitColumns(order, widths, bodyColumns);
    const panel = this.panel(terminal);
    const changes = viewChanges(changeSource(result), view);
    const undo = this.undos.get(key);
    const canUndo = undo !== undefined && isDefaultView(result, view);
    const controlLabel = canUndo ? "Undo reset" : changes.length === 0 ? "Default view" : `${changes.length} ${changes.length === 1 ? "change" : "changes"}`;
    const scope = scopeText(result, shownView, matched, kept.length);
    const note = result.note === "" ? "" : `${result.note}.`;
    const mono = String(settings()?.font_family ?? "JetBrains Mono");
    const cellPx = (c, i) => (widths[c] ?? 9) * CHAR + (i < fitting.length - 1 ? GAP * CHAR : 0);
    const alignEnd = (c) => (kinds[c] ?? "text") !== "text";

    const line = () => h_flex().h(LINE).flex_none().items_center().gap(GAP * CHAR).min_w(0).overflow_hidden();

    const status = line().child(
      h_flex()
        .id("data-status")
        .flex_1()
        .min_w(0)
        .overflow_hidden()
        .whitespace_nowrap()
        .tooltip(note === "" ? scope : `${scope} ${note}`)
        .child(div().flex_shrink(1).min_w(0).truncate().child(scope))
        .when(note !== "", (el) => el.child(div().flex_shrink(1).min_w(0).ml(CHAR).truncate().text_color(t.dim).child(note))),
    );

    const query = oneLine(result.query);
    const tablesLabel = plural(index.results.length, "table", "tables");
    const queryLine = line()
      .child(
        div()
          .flex_1()
          .min_w(0)
          .overflow_hidden()
          .whitespace_nowrap()
          .text_color(t.dim)
          .when(SHELL.test(result.source), (el) => el.text_ellipsis_start())
          .when(!SHELL.test(result.source), (el) => el.text_ellipsis())
          .child(query === "" ? " " : query),
      )
      .child(this.button(t, "data-tables", tablesLabel, (cx) => this.togglePanel("tables", cx), { ink: panel === "tables" }));

    const filterLine = line()
      .child(
        div()
          .id("data-filter")
          .flex_1()
          .min_w(0)
          .h(LINE - 2)
          .px(CHAR)
          .flex()
          .items_center()
          .rounded(4)
          .border_1()
          .border_color(this.typing ? t.foreground : t.border)
          .cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.input).flex_1().h_full().text_size(TEXT).text_color(t.foreground)),
      )
      .child(
        this.plain(t, "data-clear", "×", (cx) => this.clearFilter(cx), { enabled: view.filter !== "", width: 3 * CHAR })
          .tooltip("Clear the filter")
          .accessibility_label("Clear the filter"),
      );

    const buttons = line()
      .gap(CHAR)
      .child(this.button(t, "data-group", "group rows", (cx) => this.togglePanel("group", cx), { ink: panel === "group" }))
      .child(this.button(t, "data-copy", copying ? "copying…" : "copy table", (cx) => this.copy(cx), { enabled: !copying }))
      .child(
        this.button(
          t,
          "data-view-state",
          controlLabel,
          (cx) => (canUndo ? this.undoReset(cx) : this.togglePanel("changes", cx)),
          { enabled: canUndo || changes.length > 0, ink: changes.length > 0 || canUndo, width: CONTROL * CHAR },
        ),
      );

    const columnsLine = line()
      .gap(CHAR)
      .child(div().flex_none().text_color(t.dim).whitespace_nowrap().child(columnsText(order.length, past)))
      .children(
        past.map((c) =>
          this.plain(t, `data-front-${c}`, name(c), (cx) => this.change((v) => bringToFront(v, c), cx), { enabled: c !== rowsAt }),
        ),
      );

    const heads = h_flex()
      .h(LINE)
      .flex_none()
      .items_center()
      .overflow_hidden()
      .children(
        fitting.map((c, i) => {
          const kind = kinds[c] ?? "text";
          const sorted = shownView.sort?.column === c;
          return h_flex()
            .w(cellPx(c, i))
            .flex_none()
            .pr(i < fitting.length - 1 ? GAP * CHAR : 0)
            .when(alignEnd(c), (el) => el.justify_end())
            .child(
              div()
                .id(`data-sort-${c}`)
                .h(LINE - 2)
                .flex()
                .items_center()
                .rounded(3)
                .whitespace_nowrap()
                .font_weight(700)
                .text_color(sorted ? t.foreground : t.muted)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => this.change((v) => cycleSort(v, c, isDescendingFirst(kind)), cx))
                .child(headLabel(name(c), kind, shownView, c)),
            );
        }),
      );

    const moves = h_flex()
      .h(LINE - 2)
      .flex_none()
      .items_center()
      .overflow_hidden()
      .children(
        fitting.map((c, i) =>
          h_flex()
            .w(cellPx(c, i))
            .flex_none()
            .pr(i < fitting.length - 1 ? GAP * CHAR : 0)
            .when(alignEnd(c), (el) => el.justify_end())
            .when(c !== rowsAt, (el) =>
              el
                .child(this.plain(t, `data-left-${c}`, "‹", (cx) => this.change((v) => moveColumn(result, v, c, -1), cx), { width: 3 * CHAR, height: LINE - 4 }).tooltip("Move left"))
                .child(this.plain(t, `data-right-${c}`, "›", (cx) => this.change((v) => moveColumn(result, v, c, 1), cx), { width: 3 * CHAR, height: LINE - 4 }).tooltip("Move right"))
                .child(this.plain(t, `data-hide-${c}`, "×", (cx) => this.change((v) => hideColumn(v, c), cx), { width: 3 * CHAR, height: LINE - 4 }).tooltip("Hide this column")),
            ),
        ),
      );

    const rowOf = (r) =>
      h_flex()
        .h(ROW)
        .w_full()
        .items_center()
        .overflow_hidden()
        .whitespace_nowrap()
        .children(
          fitting.map((c, i) => {
            const kind = kinds[c] ?? "text";
            const cell = cellAt(table, r, c);
            return div()
              .w(cellPx(c, i))
              .flex_none()
              .pr(i < fitting.length - 1 ? GAP * CHAR : 0)
              .overflow_hidden()
              .when(kind !== "text", (el) => el.text_right())
              .when(isMissing(cell) || kind === "date", (el) => el.text_color(t.dim))
              .child(displayCell(cell, kind));
          }),
        );

    const body = v_flex().flex_1().min_h(0).font_family(mono);
    let content;
    let footer = "";
    if (panel === "changes" && changes.length > 0) {
      content = v_flex()
        .id("data-changes")
        .flex_1()
        .min_h(0)
        .overflow_y_scrollbar()
        .child(h_flex().h(LINE).flex_none().items_center().child(this.button(t, "data-back", "Back to table", (cx) => this.backToTable(cx))))
        .children(
          changes.map((item) =>
            this.plain(t, `data-${item.key}`, `× ${item.text}`, (cx) => this.change(item.clear, cx), { ink: true }),
          ),
        )
        .child(this.plain(t, "data-reset", "Reset to default view", (cx) => this.reset(cx), { ink: true, underline: true }));
    } else if (panel === "group") {
      const listed = [...view.order, ...view.hidden];
      const nameWidth = Math.max(...result.columns.map((one) => one.length), 4);
      content = v_flex()
        .id("data-groups")
        .flex_1()
        .min_h(0)
        .overflow_y_scrollbar()
        .child(
          h_flex()
            .h(LINE)
            .flex_none()
            .items_center()
            .gap(GAP * CHAR)
            .child(this.button(t, "data-back", "Back to table", (cx) => this.backToTable(cx)))
            .child(this.button(t, "data-ungroup", "ungroup", (cx) => this.change((v) => ungroup(result, v), cx), { enabled: view.group !== null })),
        )
        .children(
          listed.map((c) => {
            const role = roleOf(view, c);
            return h_flex()
              .h(LINE)
              .flex_none()
              .items_center()
              .gap(CHAR)
              .child(div().w(nameWidth * CHAR).flex_none().truncate().text_color(view.hidden.includes(c) ? t.dim : t.foreground).child(result.columns[c] ?? ""))
              .children(
                GROUP_OPTIONS.map((option) => {
                  const available = option === "group" || canAggregate(result, c, option);
                  const chosen = role === option || (role === null && option === "off" && view.group === null && !view.hidden.includes(c));
                  return this.plain(
                    t,
                    `data-role-${c}-${option}`,
                    option,
                    (cx) => this.change((v) => (option === "group" ? toggleKey(result, v, c) : setAggregation(result, v, c, option)), cx),
                    { enabled: available, ink: chosen, underline: chosen },
                  );
                }),
              );
          }),
        );
    } else if (panel === "tables") {
      content = v_flex()
        .id("data-list")
        .flex_1()
        .min_h(0)
        .overflow_y_scrollbar()
        .child(h_flex().h(LINE).flex_none().items_center().child(this.button(t, "data-back", "Back to table", (cx) => this.backToTable(cx))))
        .children(
          index.results.map((one, n) =>
            h_flex()
              .id(`data-table-${n}`)
              .h(LINE)
              .flex_none()
              .items_center()
              .gap(GAP * CHAR)
              .px(CHAR / 2)
              .rounded(3)
              .overflow_hidden()
              .whitespace_nowrap()
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.pick(one, cx))
              .child(div().flex_none().text_color(one.id === result.id ? t.foreground : t.muted).when(one.id === result.id, (el) => el.font_weight(700)).child(entryLabel(one)))
              .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(oneLine(one.query))),
          ),
        );
    } else if (result.rows.length === 0) {
      content = div().text_color(t.dim).child("The table has no rows.");
    } else if (kept.length === 0) {
      content = div().text_color(t.dim).child("No row matches the filter.");
    } else {
      const range = this.range;
      footer = footerText(range.start, Math.min(range.end, kept.length) - range.start, kept.length);
      this.footer = { start: range.start, end: range.end };
      content = v_flex()
        .flex_shrink(1)
        .min_h(0)
        .h(kept.length * ROW)
        .relative()
        .child(
          v_virtual_list(
            "data-rows",
            kept.length,
            ROW,
            (at) => String(kept[at]),
            (range) => {
              if (range.end - range.start > 1 || kept.length === 1) this.range = { start: range.start, end: range.end };
              return Array.from(kept.subarray(range.start, range.end), rowOf);
            },
          )
            .track_scroll(this.scroll)
            .size_full(),
        )
        .child(Scrollbar.vertical("data-rows").absolute().inset_0());
    }

    return root.child(
      v_flex()
        .flex_1()
        .min_h(0)
        .px(PAD)
        .pt(6)
        .pb(4)
        .font_family(mono)
        .child(status)
        .child(queryLine)
        .child(filterLine)
        .child(buttons)
        .child(columnsLine)
        .child(heads)
        .child(moves)
        .child(
          body
            .child(content)
            .child(div().h(LINE).flex_none().flex().items_center().text_color(t.dim).whitespace_nowrap().child(footer))
            .child(div().flex_1().min_h(0)),
        ),
    );
  }
}
