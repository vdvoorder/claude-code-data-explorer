import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Popover, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { focused, fonts, notify, panes, props, settings, spaces, theme, watchFolder } from "herdr";
import {
  MEASURES,
  MISSING,
  bringToFront,
  canAggregate,
  countText,
  footerText,
  formatNumber,
  freshView,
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
import { ems } from "./metrics.js";

const TEXT = 13;
const SMALL = 12;
const HEAD = 12;
const ROW = 22;
const LINE = 30;
const BUTTON = 24;
const PAD = 14;
const RADIUS = 2;
const SPACE = 16;
const ARROW = 14;
const MIN_COLUMN = 24;
const HEADING = "Bricolage Grotesque";
const TABLE_FONT = "IBM Plex Sans";
const MONO_CHAR = 0.6;
const RECHECK = 10000;
const RETRY = 5000;
const SETTLE = 120;
const KEEP_ROWS = 300000;
const CONTROL = Math.ceil(Math.max(ems("Default view"), ems("99 changes")) * TEXT) + 20;
const ICONS = "mods/data-explorer";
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

const SORT_WORDS = {
  text: ["Sort A to Z", "Sort Z to A"],
  date: ["Sort oldest first", "Sort newest first"],
  year: ["Sort oldest first", "Sort newest first"],
  number: ["Sort low to high", "Sort high to low"],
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

function installedFonts() {
  return typeof fonts === "function" ? fonts() : [];
}

function headingFont(all) {
  return all.find((name) => name === HEADING) ?? all.find((name) => name.startsWith(`${HEADING} `)) ?? null;
}

function sortWords(kind) {
  return SORT_WORDS[kind] ?? SORT_WORDS.number;
}

export default class DataExplorer extends View {
  init(_props, cx) {
    this.width = 368;
    const all = installedFonts();
    this.heading = headingFont(all);
    this.measures = all.includes(TABLE_FONT);
    this.terminal = null;
    this.lastFocused = null;
    this.folder = null;
    this.entries = new Map();
    this.tables = new Map();
    this.failed = new Map();
    this.follow = new Map();
    this.views = new Map();
    this.panels = new Map();
    this.histories = new Map();
    this.tries = new Map();
    this.menu = null;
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
      this.change((view) => ({ ...view, filter: value }), cx, "typing");
    });
    this.input.on("focus", (_e, cx) => {
      this.typing = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.typing = false;
      if (this.shown) this.historyOf(this.shown.key).last = null;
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
    return space && tab ? `${space.name} / ${tab.name}` : terminal;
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

  historyOf(key) {
    let history = this.histories.get(key);
    if (!history) {
      history = { past: [], future: [], last: null };
      this.histories.set(key, history);
    }
    return history;
  }

  settle(shown, view, cx) {
    this.views.set(shown.key, view);
    this.setInput(view.filter);
    if (isDefaultView(shown.result, view) && this.panels.get(shown.terminal) === "changes") this.panels.set(shown.terminal, "table");
    cx.notify();
  }

  change(fn, cx, kind = "other") {
    const shown = this.shown;
    if (!shown) return;
    const before = this.views.get(shown.key) ?? shown.view;
    const after = fn(before);
    if (viewSignature(after) === viewSignature(before)) return;
    const history = this.historyOf(shown.key);
    if (!(kind === "typing" && history.last === "typing")) history.past.push(before);
    history.future = [];
    history.last = kind;
    this.views.set(shown.key, after);
    if (kind !== "typing") this.setInput(after.filter);
    if (isDefaultView(shown.result, after) && this.panels.get(shown.terminal) === "changes") this.panels.set(shown.terminal, "table");
    cx.notify();
  }

  undo(cx) {
    const shown = this.shown;
    if (!shown) return;
    const history = this.historyOf(shown.key);
    const before = history.past.pop();
    if (!before) return;
    history.future.push(this.views.get(shown.key) ?? shown.view);
    history.last = null;
    this.settle(shown, before, cx);
  }

  redo(cx) {
    const shown = this.shown;
    if (!shown) return;
    const history = this.historyOf(shown.key);
    const after = history.future.pop();
    if (!after) return;
    history.past.push(this.views.get(shown.key) ?? shown.view);
    history.last = null;
    this.settle(shown, after, cx);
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
    this.menu = null;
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
    this.menu = null;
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
    this.change(() => freshView(shown.result), cx, "reset");
    this.panels.set(shown.terminal, "table");
    cx.notify();
  }

  clearFilter(cx) {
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
    const command = e.modifiers?.control || e.modifiers?.platform;
    if (command && !this.typing && e.key === "z" && !e.modifiers.shift) {
      this.undo(cx);
      cx.stop_propagation();
    } else if (command && !this.typing && (e.key === "y" || (e.key === "z" && e.modifiers.shift))) {
      this.redo(cx);
      cx.stop_propagation();
    } else if (e.key === "escape" && this.typing) {
      this.typing = false;
      this.focus.focus();
      cx.stop_propagation();
      cx.notify();
    } else if (e.key === "escape" && this.shown && this.panel(this.shown.terminal) !== "table") {
      this.backToTable(cx);
      cx.stop_propagation();
    }
  }

  setMenu(id, open, cx) {
    if (open) this.menu = id;
    else if (this.menu === id) this.menu = null;
    cx.notify();
  }

  popover(t, id, trigger, items, options = {}) {
    return Popover.new(id)
      .anchor(options.anchor ?? "top_left")
      .open(this.menu === id)
      .on_open_change((open, cx) => this.setMenu(id, open, cx))
      .trigger(trigger)
      .content(
        v_flex()
          .id(`${id}-menu`)
          .min_w(options.width ?? 200)
          .max_w(Math.max(220, this.width - 2 * PAD))
          .p(4)
          .mt(2)
          .rounded(RADIUS)
          .border_1()
          .border_color(t.border)
          .bg(t.popover ?? t.chrome)
          .shadow_md()
          .text_size(TEXT)
          .text_color(t.foreground)
          .children(items),
      );
  }

  menuHeading(t, text) {
    return div().px(8).pt(6).pb(2).text_size(SMALL).text_color(t.muted).child(text);
  }

  menuItem(t, id, label, onPress, options = {}) {
    const enabled = options.enabled !== false;
    return h_flex()
      .id(id)
      .min_h(BUTTON)
      .px(8)
      .py(2)
      .gap(8)
      .items_center()
      .rounded(RADIUS)
      .text_color(enabled ? t.foreground : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => {
        if (!enabled) return;
        this.menu = null;
        onPress(cx);
        cx.notify();
      })
      .child(div().w(14).flex_none().when(options.checked === true, (el) => el.child(this.icon("checkmark", 14))))
      .child(div().flex_1().min_w(0).whitespace_normal().when(options.checked === true, (el) => el.font_semibold()).child(label))
      .when(options.detail !== undefined, (el) => el.child(div().flex_none().text_color(t.muted).child(options.detail)));
  }

  icon(name, size = 16) {
    return svg(`${ICONS}/${name}.svg`).size(size).flex_none();
  }

  sentence(t, text) {
    return div().px(PAD).py(8).text_color(t.muted).whitespace_normal().child(text);
  }

  button(t, id, label, onPress, options = {}) {
    const enabled = options.enabled !== false;
    return h_flex()
      .id(id)
      .h(BUTTON)
      .px(8)
      .gap(4)
      .items_center()
      .flex_none()
      .rounded(RADIUS)
      .border_1()
      .border_color(options.ink ? t.foreground : t.border)
      .whitespace_nowrap()
      .text_color(enabled ? (options.ink ? t.foreground : t.muted) : t.dim)
      .when(options.width !== undefined, (el) => el.w(options.width).justify_center())
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(options.tooltip !== undefined, (el) => el.tooltip(options.tooltip))
      .on_click((_e, cx) => {
        if (enabled && onPress) onPress(cx);
      })
      .child(label)
      .when(options.chevron === true, (el) => el.child(this.icon("chevron-down", 14)));
  }

  iconButton(t, id, icon, tooltip, onPress, enabled) {
    return div()
      .id(id)
      .size(BUTTON)
      .flex()
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(RADIUS)
      .text_color(enabled ? t.muted : t.dim)
      .tooltip(tooltip)
      .accessibility_label(tooltip)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => {
        if (enabled) onPress(cx);
      })
      .child(this.icon(icon));
  }

  plain(t, id, label, onPress, options = {}) {
    const enabled = options.enabled !== false;
    return div()
      .id(id)
      .min_h(BUTTON)
      .flex()
      .items_center()
      .flex_none()
      .rounded(RADIUS)
      .whitespace_nowrap()
      .when(options.width !== undefined, (el) => el.w(options.width).justify_center())
      .when(options.width === undefined, (el) => el.px(4))
      .text_color(!enabled ? t.dim : options.ink ? t.foreground : t.muted)
      .when(options.underline === true, (el) => el.underline())
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => {
        if (enabled) onPress(cx);
      })
      .child(label);
  }

  header(t, controls) {
    return h_flex()
      .min_h(42)
      .flex_none()
      .px(14)
      .py(6)
      .gap(4)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(div().flex_1().when(this.heading !== null, (el) => el.font_family(this.heading)).font_weight(600).text_size(15).child("Data"))
      .when(controls !== null, (el) => el.children(controls));
  }

  question(t, terminal) {
    return div()
      .flex_none()
      .px(PAD)
      .pt(8)
      .text_size(SMALL)
      .text_color(t.muted)
      .whitespace_normal()
      .tooltip(`Herdr terminal ${terminal}`)
      .child(`Tables Claude ran into in ${this.where(terminal)}, to sort, filter and group.`);
  }

  render(cx) {
    if (this.build !== BUILD) this.start(cx);
    const copying = this.copying === BUILD;
    const t = theme();
    const terminal = this.wanted();
    if (terminal !== this.terminal) {
      this.terminal = terminal;
      this.menu = null;
      this.reload(cx);
    }
    this.shown = null;

    const root = v_flex()
      .id("data-root")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.chrome)
      .text_color(t.foreground)
      .text_size(TEXT)
      .track_focus(this.focus)
      .on_key_down((e, cx) => this.key(e, cx))
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.width) >= 1) {
          this.width = size.width;
          cx.notify();
        }
      });
    const bare = (...children) => root.child(this.header(t, null)).children(children);

    if (!terminal) return bare(this.sentence(t, SENTENCES.none));
    if (terminal.includes("/")) return bare(this.sentence(t, SENTENCES.remote));
    if (!isTerminalName(terminal)) return bare(this.sentence(t, SENTENCES.bad));
    const entry = this.entries.get(terminal);
    if (entry === undefined) return bare(this.question(t, terminal));
    if (entry.state === "missing") return bare(this.question(t, terminal), this.sentence(t, SENTENCES.missing));
    if (entry.state === "format") return bare(this.question(t, terminal), this.sentence(t, `The tables of this terminal have a format this panel does not read: ${entry.format}.`));
    if (!entry.index) return bare(this.question(t, terminal), this.sentence(t, SENTENCES.unreadable));
    const index = entry.index;
    if (index.results.length === 0) return bare(this.question(t, terminal), this.sentence(t, SENTENCES.empty));

    const id = this.shownId(terminal, index);
    const meta = index.results.find((one) => one.id === id);
    const key = `${terminal}\n${meta.id}`;
    const held = this.tables.get(key);
    if (!held || held.version !== meta.version) this.load(terminal, meta, cx);
    if (!held) {
      const failed = this.failed.get(key) === meta.version;
      const text = failed ? (this.stalled === key ? SENTENCES.stalled : SENTENCES.incomplete) : `Reading ${plural(meta.count, "row", "rows")} of ${meta.source}…`;
      return bare(this.question(t, terminal), this.sentence(t, text));
    }
    held.used = Date.now();
    const { slot, version, count, parts, ...rest } = meta;
    const result = { ...rest, rows: { length: held.data.n }, data: held.data };
    const stored = this.views.get(key);
    const view = validView(stored, result) ? { ...freshView(result), ...stored } : freshView(result);
    if (!validView(stored, result)) this.views.set(key, view);
    if (this.shownKey !== key) {
      this.shownKey = key;
      this.menu = null;
      this.setInput(view.filter);
    }
    this.shown = { key, terminal, result, view, index };

    const history = this.historyOf(key);
    const changes = viewChanges(changeSource(result), view);
    const controlLabel = changes.length === 0 ? "Default view" : `${changes.length} ${changes.length === 1 ? "change" : "changes"}`;
    const panel = this.panel(terminal);
    const controls = [
      this.iconButton(t, "data-undo", "undo", history.past.length > 0 ? "Undo the last change to the view (Ctrl+Z)" : "Nothing to undo", (cx) => this.undo(cx), history.past.length > 0),
      this.iconButton(t, "data-redo", "redo", history.future.length > 0 ? "Redo the change you undid (Ctrl+Y)" : "Nothing to redo", (cx) => this.redo(cx), history.future.length > 0),
      this.button(t, "data-view-state", controlLabel, (cx) => this.togglePanel("changes", cx), {
        enabled: changes.length > 0,
        ink: changes.length > 0,
        width: CONTROL,
        tooltip: changes.length > 0 ? "List the changes to the view, each with its own clear button" : "The table shows the result as it came in",
      }),
    ];
    const framed = (...children) => root.child(this.header(t, controls)).child(this.question(t, terminal)).children(children);

    const signature = viewSignature(view);
    const done = this.done && this.done.key === key && this.done.data === held.data ? this.done : null;
    if (!done || done.signature !== signature) this.request({ key, result, view, signature }, cx);
    if (!done) return framed(this.sentence(t, this.error ? `The table could not be prepared: ${this.error}` : `Preparing ${plural(result.rows.length, "row", "rows")}…`));

    const shownView = done.view;
    const { table, order, kept, matched, widths } = done.value;
    const measured = done.value.ems ?? [];
    const tableFont = this.measures ? TABLE_FONT : String(settings()?.font_family ?? "JetBrains Mono");
    const kinds = table.kinds;
    const rowsAt = rowsColumn(result);
    const name = (c) => table.columns[c] ?? `column ${c + 1}`;
    const bodyPx = Math.max(0, this.width - 2 * PAD);
    const columnPx = (c) =>
      this.measures
        ? Math.max(MIN_COLUMN, Math.ceil((measured[c] ?? 1) * TEXT) + 2, Math.ceil(ems(name(c), true) * HEAD) + ARROW + 4)
        : Math.max(MIN_COLUMN, Math.ceil((widths[c] ?? 9) * TEXT * MONO_CHAR) + 2);
    const fitting = [];
    const past = [];
    let used = 0;
    for (const c of order) {
      const room = columnPx(c) + (fitting.length > 0 ? SPACE : 0);
      if (past.length === 0 && (used + room <= bodyPx || fitting.length === 0)) {
        fitting.push(c);
        used += room;
      } else past.push(c);
    }
    const hiddenItems = changes.filter((item) => item.key.startsWith("clear-hidden-"));
    const scope = scopeText(result, shownView, matched, kept.length);
    const note = result.note === "" ? "" : `${result.note}.`;
    const mono = String(settings()?.font_family ?? "JetBrains Mono");
    const cellPx = (c, i) => columnPx(c) + (i > 0 ? SPACE : 0);
    const alignEnd = (c) => (kinds[c] ?? "text") !== "text";

    const line = () => h_flex().h(LINE).flex_none().items_center().gap(8).min_w(0).overflow_hidden();

    const tablesLabel = plural(index.results.length, "table", "tables");
    const picker = this.popover(
      t,
      "data-tables",
      this.button(t, "data-tables-button", tablesLabel, null, { chevron: true, ink: this.menu === "data-tables", tooltip: "Pick another table Claude ran into" }),
      [
        this.menuHeading(t, "Newest first"),
        ...index.results.map((one, n) =>
          this.menuItem(t, `data-table-${n}`, entryLabel(one), (cx) => this.pick(one, cx), { checked: one.id === result.id }),
        ),
      ],
      { anchor: "top_right", width: Math.min(320, Math.max(220, this.width - 2 * PAD)) },
    );

    const wrapping = () => h_flex().flex_wrap().flex_none().min_h(LINE).items_center().gap_x(8).min_w(0);
    const status = wrapping()
      .child(
        div()
          .id("data-status")
          .min_w(0)
          .py(4)
          .whitespace_normal()
          .tooltip(note === "" ? scope : `${scope} ${note}`)
          .child(scope.split(/(?<=\.) /)[0])
          .when(note !== "", (el) => el.child(div().text_color(t.muted).child(note))),
      )
      .child(div().flex_1())
      .child(picker);

    const query = oneLine(result.query);
    const queryLine = line().child(
      div()
        .id("data-query")
        .flex_1()
        .min_w(0)
        .overflow_hidden()
        .whitespace_nowrap()
        .font_family(mono)
        .text_size(SMALL)
        .text_color(t.muted)
        .when(query !== "", (el) => el.tooltip(query))
        .when(SHELL.test(result.source), (el) => el.text_ellipsis_start())
        .when(!SHELL.test(result.source), (el) => el.text_ellipsis())
        .child(query === "" ? " " : query),
    );

    const filterLine = line().child(
      h_flex()
        .id("data-filter")
        .flex_1()
        .min_w(0)
        .h(BUTTON + 4)
        .pl(8)
        .items_center()
        .rounded(RADIUS)
        .border_1()
        .border_color(this.typing ? t.foreground : t.input ?? t.border)
        .bg(t.surface ?? t.chrome)
        .cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Input.new(this.input).flex_1().h_full().text_size(TEXT).text_color(t.foreground))
        .child(
          this.plain(t, "data-clear", this.icon("close"), (cx) => this.clearFilter(cx), { enabled: view.filter !== "", width: BUTTON + 4 })
            .tooltip(view.filter !== "" ? "Clear the filter" : "The filter is empty")
            .accessibility_label("Clear the filter"),
        ),
    );

    const listed = view.group ? order : view.order;
    const total = listed.length + hiddenItems.length;
    const fitted = listed.filter((c) => !past.includes(c)).length;
    const columnsLabel = fitted === total ? plural(total, "column", "columns") : `${countText(fitted)} of ${plural(total, "column", "columns")}`;
    const box = (on, enabled) =>
      div()
        .size(14)
        .flex()
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(RADIUS)
        .border_1()
        .border_color(enabled ? t.muted : t.dim)
        .text_color(enabled ? t.foreground : t.dim)
        .when(on, (el) => el.child(this.icon("checkmark", 12)));
    const arrow = (id, glyph, tip, onPress, enabled) =>
      this.plain(t, id, this.icon(glyph, 14), onPress, { enabled, width: BUTTON }).tooltip(enabled ? tip : `${tip}: not possible here`);
    const shownRow = (c, at) => {
      const canHide = c !== rowsAt && view.order.length > 1;
      return h_flex()
        .min_h(BUTTON)
        .gap(2)
        .items_center()
        .child(
          h_flex()
            .id(`data-colrow-${c}`)
            .flex_1()
            .min_w(0)
            .min_h(BUTTON)
            .px(6)
            .gap(8)
            .items_center()
            .rounded(RADIUS)
            .when(canHide, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
            .tooltip(canHide ? `Hide ${name(c)}` : `${name(c)} stays shown`)
            .on_click((_e, cx) => {
              if (canHide) this.change((v) => hideColumn(v, c), cx);
            })
            .child(box(true, canHide))
            .child(div().flex_1().min_w(0).whitespace_normal().child(name(c))),
        )
        .when(past.includes(c) && c !== rowsAt, (el) =>
          el.child(this.plain(t, `data-front-${c}`, "show first", (cx) => this.change((v) => bringToFront(v, c), cx), { ink: true }).tooltip(`${name(c)} is past the panel's edge; move it to the front`)),
        )
        .child(arrow(`data-up-${c}`, "arrow-up", "Move left", (cx) => this.change((v) => moveColumn(result, v, c, -1), cx), c !== rowsAt && at > 0))
        .child(arrow(`data-down-${c}`, "arrow-down", "Move right", (cx) => this.change((v) => moveColumn(result, v, c, 1), cx), c !== rowsAt && at < listed.length - 1));
    };
    const hiddenRow = (item) =>
      h_flex()
        .id(`data-show-${item.key}`)
        .min_h(BUTTON)
        .px(6)
        .gap(8)
        .items_center()
        .rounded(RADIUS)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip("Show this column again")
        .on_click((_e, cx) => this.change(item.clear, cx))
        .child(box(false, true))
        .child(div().flex_1().min_w(0).whitespace_normal().text_color(t.muted).child(item.text.replace(/ hidden$/, "")));
    const columnsPicker = this.popover(
      t,
      "data-columns",
      this.button(t, "data-columns-button", columnsLabel, null, {
        chevron: true,
        ink: this.menu === "data-columns",
        tooltip: past.length > 0 ? `${plural(past.length, "column", "columns")} past the panel's edge; show, hide or move columns` : "Show, hide or move columns",
      }),
      [
        this.menuHeading(t, "Left to right. Untick to hide."),
        ...listed.map((c, at) => shownRow(c, at)),
        ...(hiddenItems.length > 0 ? [this.menuHeading(t, "Hidden. Tick to show.")] : []),
        ...hiddenItems.map(hiddenRow),
      ],
      { width: Math.min(300, Math.max(240, this.width - 2 * PAD)) },
    );

    const actions = wrapping()
      .gap_y(4)
      .py(2)
      .child(this.button(t, "data-group", "group rows", (cx) => this.togglePanel("group", cx), { ink: panel === "group", tooltip: "Group the rows by one or more columns and sum, count or average the others" }))
      .child(this.button(t, "data-copy", copying ? "copying…" : "copy table", (cx) => this.copy(cx), { enabled: !copying, tooltip: "Copy the table as you see it, tab-separated, to paste into Excel" }))
      .child(columnsPicker);

    const heads = h_flex()
      .h(LINE)
      .flex_none()
      .items_center()
      .overflow_hidden()
      .border_b(1)
      .border_color(t.border)
      .font_family(tableFont)
      .children(
        fitting.map((c, i) => {
          const kind = kinds[c] ?? "text";
          const sorted = shownView.sort?.column === c;
          const words = sortWords(kind === "measure" || kind === "code" ? "number" : kind);
          const next = sorted ? !shownView.sort.isDescending : isDescendingFirst(kind);
          const mark = div()
            .w(ARROW)
            .flex_none()
            .flex()
            .items_center()
            .when(!alignEnd(c), (el) => el.justify_end())
            .when(sorted, (el) => el.child(this.icon(shownView.sort.isDescending ? "arrow-down" : "arrow-up", 12)));
          const label = div().child(name(c));
          return h_flex()
            .w(cellPx(c, i))
            .flex_none()
            .items_center()
            .when(i > 0, (el) => el.pl(SPACE))
            .when(alignEnd(c), (el) => el.justify_end())
            .child(
              h_flex()
                .id(`data-sort-${c}`)
                .h(BUTTON)
                .items_center()
                .rounded(RADIUS)
                .whitespace_nowrap()
                .text_size(HEAD)
                .font_semibold()
                .text_color(sorted ? t.foreground : t.muted)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip(`${(next ? words[1] : words[0]).replace(/^Sort/, "Click to sort")}`)
                .on_click((_e, cx) => {
                  const now = this.views.get(key) ?? view;
                  const descending = now.sort?.column === c ? !now.sort.isDescending : isDescendingFirst(kind);
                  this.change((v) => ({ ...v, sort: { column: c, isDescending: descending } }), cx);
                })
                .children(alignEnd(c) ? [mark, label] : [label, mark]),
            );
        }),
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
              .when(i > 0, (el) => el.pl(SPACE))
              .overflow_hidden()
              .when(kind !== "text", (el) => el.text_right())
              .when(kind === "date", (el) => el.text_color(t.muted))
              .when(isMissing(cell), (el) => el.text_color(t.dim))
              .child(displayCell(cell, kind));
          }),
        );

    const body = v_flex().flex_1().min_h(0);
    let content;
    let footer = "";
    if (panel === "changes" && changes.length > 0) {
      content = v_flex()
        .id("data-changes")
        .flex_1()
        .min_h(0)
        .gap(2)
        .overflow_y_scrollbar()
        .child(h_flex().h(LINE).flex_none().items_center().child(this.button(t, "data-back", "Back to table", (cx) => this.backToTable(cx))))
        .child(div().pt(4).pb(2).text_size(SMALL).text_color(t.muted).child("Changes to the view, oldest first; × takes one back."))
        .children(
          changes.map((item) =>
            this.plain(t, `data-${item.key}`, h_flex().gap(6).items_center().child(this.icon("close", 14)).child(item.text), (cx) => this.change(item.clear, cx), { ink: true }).tooltip("Take back this change only"),
          ),
        )
        .child(div().h(6))
        .child(h_flex().flex_none().child(this.button(t, "data-reset", "Reset to default view", (cx) => this.reset(cx), { ink: true, tooltip: "Take back every change; Undo brings them back" })));
    } else if (panel === "group") {
      const listed = [...view.order, ...view.hidden];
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
            .gap(8)
            .child(this.button(t, "data-back", "Back to table", (cx) => this.backToTable(cx)))
            .child(this.button(t, "data-ungroup", "ungroup", (cx) => this.change((v) => ungroup(result, v), cx), { enabled: view.group !== null })),
        )
        .child(div().pt(4).pb(2).text_size(SMALL).text_color(t.muted).whitespace_normal().child("For each column, pick group to group by it, or what to show of it per group. Off leaves it out."))
        .children(
          listed.map((c) => {
            const role = roleOf(view, c);
            return v_flex()
              .flex_none()
              .pt(6)
              .child(div().text_color(view.hidden.includes(c) ? t.muted : t.foreground).font_semibold().whitespace_normal().child(result.columns[c] ?? ""))
              .child(
                h_flex()
                  .flex_wrap()
                  .gap(2)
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
                  ),
              );
          }),
        );
    } else if (result.rows.length === 0) {
      content = div().py(8).text_color(t.muted).child("The table has no rows.");
    } else if (kept.length === 0) {
      content = div().py(8).text_color(t.muted).child("No row matches the filter.");
    } else {
      const range = this.range;
      footer = footerText(range.start, Math.min(range.end, kept.length) - range.start, kept.length);
      this.footer = { start: range.start, end: range.end };
      content = v_flex()
        .flex_shrink(1)
        .min_h(0)
        .h(kept.length * ROW)
        .relative()
        .font_family(tableFont)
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

    return framed(
      v_flex()
        .flex_1()
        .min_h(0)
        .px(PAD)
        .pt(4)
        .pb(4)
        .child(status)
        .child(queryLine)
        .child(filterLine)
        .child(actions)
        .child(heads)
        .child(
          body
            .child(content)
            .when(panel !== "group" && !(panel === "changes" && changes.length > 0), (el) =>
              el.child(div().h(LINE).flex_none().flex().items_center().text_size(SMALL).text_color(t.muted).whitespace_nowrap().child(footer)).child(div().flex_1().min_h(0)),
            ),
        ),
    );
  }
}
