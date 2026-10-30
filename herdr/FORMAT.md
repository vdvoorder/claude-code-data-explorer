# Live data files

The Claude Code mod writes the tables it holds to one folder per Herdr terminal while a session runs in it. The Herdr Data panel reads the folder of the terminal it shows. Only terminals on the machine the panel runs on are read.

## Where

- Windows: `%LOCALAPPDATA%\data-explorer\live\<terminal>\`
- Linux and macOS: `$XDG_STATE_HOME/data-explorer/live/<terminal>/`, or `~/.local/state/data-explorer/live/<terminal>/` when `XDG_STATE_HOME` is unset or not an absolute path

`<terminal>` is the value of `HC_TERMINAL_ID` in the Claude Code process, for example `t9`. Without it, or when it holds a character other than a letter, a digit, `.`, `_` or `-`, or starts with `.`, the mod writes nothing. The mod creates the folder when it is missing.

## Files

The folder holds `index.json` and the row files. Rows sit in slots, so the number of files stays bounded: slot `s` part `k` is `slot-<s>.<k>.json`, with `s` from 0 to 12 and `k` from 0 to 7. The mod keeps 12 tables, and a 13th when the table the Claude Code pane shows is older than the other 12.

`index.json`:

```json
{
  "format": "data-explorer/1",
  "terminal": "t9",
  "session": "5f2c9e1a-7b3d-4c8e-9a6f-2d1b0e4c7a93",
  "written": 1793380000000,
  "shown": "<id of the result the Claude Code pane shows, or null>",
  "results": [
    {
      "id": "...", "source": "...", "query": "...", "isPrimary": true,
      "columns": ["region", "population"], "numeric": [false, true],
      "total": 3, "isTotalMinimum": false, "isCapped": false, "note": "",
      "slot": 0, "version": 1793380000000, "rows": 3, "parts": 1
    }
  ]
}
```

- `results` is in the order the mod keeps them, newest first. Every field from `QueryTable` and `QueryResult` in `types/index.d.ts` is there except `rows` (here the number of rows written) and `reload`.
- A row file is `{ "id": "<result id>", "version": <number>, "part": <k>, "rows": [[...], ...] }`, cells as `QueryCell` (string or null). The rows of a result are the concatenation of its parts in order.
- `version` changes whenever a result's rows change. The panel reads a slot's parts only when the result's `id` or `version` differs from what it holds, and ignores a part whose `id` or `version` does not match the index (a part from before an overwrite).
- Each file stays under 4 MiB in UTF-8. A result whose rows do not fit in its parts at the mod's limits is written with fewer rows, `isCapped: true` and a `note` that says so.
- Times are milliseconds since 1970-01-01 UTC.
- The mod writes the row files of a new or changed result first and `index.json` last, at most every 300 ms, and once more when Claude Code exits. It writes in place, because the mod API has no rename, so the panel can read a file that is only partly written: it keeps what it showed when a file does not parse, and reads it again on the next change.
- After `/clear` the index gets the new session id and empty `results`. The Claude Code pane keeps its tables; one of them comes back in `results` when Claude runs into it again or the person picks it in the pane. When Claude Code exits the folder stays.
