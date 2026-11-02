# Data panel for Herdr

The Data panel shows the tables of the Claude Code session in a Herdr terminal: the same tables, sort, filter, grouping and figures as the Data pane in Claude Code, as a panel in the Herdr desktop app beside Files, Changes and Trace. It reads the live folder that the data-explorer Claude Code mod writes for each Herdr terminal, described in [FORMAT.md](FORMAT.md).

## Requirements

- The Herdr desktop app, 0.1.9 or newer. Tested on Windows with 0.1.9.
- The data-explorer Claude Code mod in a version that writes the live folder, in a session that runs in a Herdr terminal.

## Installation

On Windows, in PowerShell, from the folder of your clone of this repository:

```powershell
cd C:\git\rv\claude-code-data-explorer
New-Item -ItemType Directory -Force "$HOME\.config\herdr-app\mods\data-explorer"
Copy-Item herdr\data-explorer\mod.json "$HOME\.config\herdr-app\mods\data-explorer\"
Copy-Item herdr\data-explorer\*.js, herdr\data-explorer\*.svg "$HOME\.config\herdr-app\mods\data-explorer\"
herdr-app check "$HOME\.config\herdr-app\mods\data-explorer"
```

On Linux:

```bash
cd ~/git/claude-code-data-explorer
mkdir -p ~/.config/herdr-app/mods/data-explorer
cp herdr/data-explorer/mod.json ~/.config/herdr-app/mods/data-explorer/
cp herdr/data-explorer/*.js herdr/data-explorer/*.svg ~/.config/herdr-app/mods/data-explorer/
herdr-app check ~/.config/herdr-app/mods/data-explorer
```

Copy `mod.json` first. Herdr docks a new mod folder into the shown layout the first time it sees it, unless `mod.json` already says `"place": "none"`. When `HERDR_APP_HOME` is set, copy the folder into its `mods` folder instead. The check prints `check passed` when the panel loads.

The panel draws its table in IBM Plex Sans and its title in Bricolage Grotesque when Herdr has those fonts (for example as `.ttf` files in `~/.config/herdr-app/fonts/`); without them it uses the terminal font for the table and the interface font for the title. The icons are IBM Carbon icons under the Apache License 2.0, in `herdr/CARBON-ICONS-LICENSE`.

Herdr does not place the panel by itself. In your own copy of the Herdr layout (Herdr's layouts are read-only, so clone `main` first with `herdr-app do layout.clone '{"name":"main","as":"my-layout"}'`), add `{ "id": "data", "type": "block", "content": { "mod": "data-explorer" } }` to the children of the `panel-body` stack. A button for it goes in your copy of the tab bar mod, like the Trace button in the trace-waterfall panel's README, with the icon `mods/data-explorer/data.svg`.

Herdr reloads a saved layout or mod at once; `herdr-app status` lists an error when an edit does not load. To update the panel, copy the files again. To remove it, delete the folder, the `data` block and the button.

## Use

- In the side panel, it shows the tables of the focused terminal. While a mod pane has the focus, it keeps the terminal it showed.
- Beside one terminal, the panel shows that terminal only, whatever has the focus:

  ```powershell
  herdr-app do pane.split '{"direction":"right","mod":"data-explorer","props":{"terminal":"t9"}}'
  ```

- It shows the table the Claude Code pane shows, else the newest. The "N tables" button at the end of the status line opens the list of tables in the folder, newest first, with a tick on the one shown; a click shows that table, and the panel keeps it until the Claude Code pane shows another table.
- Click a column head to sort: names A to Z, numbers, years and dates high to low; a second click reverses. Type in the filter field to keep the rows that contain the text; the × in the field clears it.
- The "N columns" button opens the list of columns, left to right: untick a column to hide it, tick it under "Hidden" to show it again, ↑ and ↓ move it, and "show first" brings a column past the panel's edge to the front. The button reads "3 of 4 columns" while columns are hidden or past the edge.
- "group rows" opens one line per column with off, group, sum, mean, min, max, count and distinct. "copy table" copies the table as you see it, tab-separated.
- The header holds Undo, Redo and the view-state button. "N changes" lists every change to the view, each with its own clear button, and "Reset to default view". Undo and Redo step through every change, a reset included; Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z do the same while the keyboard is in the panel and not in the filter field. One stretch of typing in the filter field is one step.
- Each table keeps its own view and its own Undo history while the panel runs. Escape leaves the filter field, and closes a list.
- A terminal without a live folder, a session without tables, or a folder that does not parse gets one sentence instead of the table. When a file is only partly written, the panel keeps what it showed and reads the folder again on its next change.
- Terminals on other machines are not shown.

## Speed

Herdr runs mods in a QuickJS fork on the window's own thread, so every millisecond a mod computes is a millisecond the window does not draw. The panel keeps every step short:

- The rows are held as one string per column with typed-array offsets, not as one array per row. With 100,000 rows held as arrays, the window stayed at full CPU and every redraw took from 0.2 to 4 s; held as columns, it settles to the idle level.
- Sort uses ranks per column, computed once and cached, and a counting sort, instead of `Array.prototype.sort` with a comparator.
- The filter searches a lowercased copy of each column with `indexOf`, built once per column.
- Every loop over the rows stops every few thousand rows, and the panel hands the window back after about 30 ms of work.

Measured in Herdr 0.1.9 on Windows with the 100,000 × 8 fixture, as the longest time the window waited for the panel in one step: a second sort on the same column and each further filter letter 35 to 60 ms; the first filter letter 180 to 300 ms; the first sort on a text column 180 to 310 ms; the first sort on a number column 510 to 770 ms, measured before its sort was split into parts. Grouping 100,000 rows has not finished in the window in four tries, although it completes in `herdr-app check` and in bun; treat grouping of large tables as untested. On 30/10/2026 the Herdr window crashed while the panel read the 100,000-row fixture.

`engine.check.ts` checks that the panel computes the same rows, order, groups, aggregates, widths, view changes and copied text as `hooks/view.ts`, the Claude Code pane's own view logic.

## Fixtures

`fixtures/` holds live folders to try the panel without a running session. `bun herdr/fixtures/make.ts` writes them; `bun herdr/fixtures/make.ts large` writes `fixtures/large/` too, which is not in the repository because of its size.

- `small/`: a Bash query result, a CSV file (Anscombe's quartet) and a table from a reply, with `shown` on the query result, which is not the newest.
- `capped/`: a capped Power BI result in two parts, with a note.
- `large/`: 100,000 rows × 8 columns of made-up orders in three parts, and the query result.
- `empty/`: a session without tables, as after `/clear`.
- `stale/`: an index whose row file has another version, as while the mod writes.
- `broken/`: an index cut off halfway, which does not parse.

Copy one to `%LOCALAPPDATA%\data-explorer\live\<terminal>\` on Windows, or `~/.local/state/data-explorer/live/<terminal>/` on Linux (under `$XDG_STATE_HOME` when it is set), where `<terminal>` is the address `herdr-app ls` lists for the focused pane. A Claude Code session in that terminal overwrites the folder.

## Development

- `data-explorer/view.js` is `hooks/view.ts` bundled to plain JavaScript; rebuild it with `bun herdr/build-view.ts` after a change to `hooks/view.ts`.
- Run the equivalence checks with `bun herdr/engine.check.ts`. The file is not named `*.test.ts`, so `claude plugin test .` does not run it.
- Run `herdr-app check herdr/data-explorer` after every change to the panel.
