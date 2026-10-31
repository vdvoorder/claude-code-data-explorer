import { expect, mock, test } from 'claude-code/testing'
import type { Engine as TestEngine, MockClock, TestBody } from 'claude-code/testing'

import type { QueryCell, QueryResult } from '../types'
import {
  assignSlots,
  byteLength,
  indexText,
  LIVE_FILE_BYTES,
  liveEntry,
  liveFile,
  liveIndex,
  liveParts,
  liveTarget,
  partFile,
  rowsVersion,
} from '../hooks/live'
import type { LiveIndex } from '../hooks/live'

const PANE = {
  plugin: 'data-explorer',
  component: 'Pane',
  requestId: 'data-explorer',
  props: {
    title: 'Data',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const HERDR_ON_WINDOWS = { OS: 'Windows_NT', LOCALAPPDATA: 'C:\\Users\\ruben\\AppData\\Local', HC_TERMINAL_ID: 't9' }

type Part = { id: string; version: number; part: number; rows: QueryCell[][] }

type Written = { path: string; name: string; at: number; file: unknown }

function resultOf(id: string, rows: QueryCell[][], extra: Partial<QueryResult> = {}): QueryResult {
  return {
    id,
    source: 'Bash',
    query: 'duckdb -c "from runs"',
    isPrimary: true,
    columns: ['run', 'value'],
    numeric: [true, true],
    rows,
    total: rows.length,
    isCapped: false,
    note: '',
    reload: null,
    ...extra,
  }
}

function box(run: number): string {
  return ['┌─────┬───────┐', '│ run │ value │', '├─────┼───────┤', `│ ${run} │ ${run * 10} │`, '└─────┴───────┘'].join('\n')
}

function standIns(
  on: Parameters<TestBody>[1],
  session: { id: string },
  write: (path: string, text: string) => void,
  opened: string[] = [],
): void {
  on('command.register', () => ({ value: { command: 'data-explorer' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__data-explorer__show_file' } }))
  on('ui.open', (_, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({
    value: [...new Set(opened)].map(id => ({ id, title: 'Data', isShown: true, isFocused: false, isPlaced: true })),
  }))
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: session.id }))
  on('tool.call', { tool: 'Bash' }, (_, e) => {
    const run = Number(/'q(\d+)'/.exec(String((e as unknown as { command?: unknown }).command))?.[1] ?? 0)

    return { result: { stdout: box(run), stderr: '', interrupted: false } }
  })
  on('fs.write', (_, e) => {
    write(e.path, e.text)

    return { value: undefined }
  })
}

function recorder(clock: MockClock, writes: Written[]): (path: string, text: string) => void {
  return (path, text) => {
    const forward = path.replace(/\\/g, '/')

    writes.push({ path: forward, name: forward.split('/').pop() ?? '', at: clock.now(), file: JSON.parse(text) })
  }
}

function indexOf(written: Written | undefined): LiveIndex {
  return written?.file as LiveIndex
}

function lastIndex(writes: Written[]): LiveIndex {
  return indexOf(writes.filter(one => one.name === 'index.json').at(-1))
}

function bash($: TestEngine, id: string): Promise<unknown> {
  return $.tool.call({ tool: 'Bash', tool_use_id: id, command: `duckdb -c "from runs where id = '${id}'"` })
}

function startSession($: TestEngine): Promise<unknown> {
  return $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
}

test('the live folder is under LOCALAPPDATA on Windows and under the XDG state folder elsewhere', async () => {
  const windows = liveTarget({ os: 'Windows_NT', localAppData: 'C:\\Users\\ruben\\AppData\\Local\\', home: 'C:\\Users\\ruben', terminal: 't9' })

  expect(windows).toEqual({ folder: 'C:\\Users\\ruben\\AppData\\Local\\data-explorer\\live\\t9', terminal: 't9', separator: '\\' })
  expect(windows === null ? '' : liveFile(windows, 'index.json')).toBe('C:\\Users\\ruben\\AppData\\Local\\data-explorer\\live\\t9\\index.json')
  expect(windows === null ? '' : liveFile(windows, partFile(11, 2))).toBe('C:\\Users\\ruben\\AppData\\Local\\data-explorer\\live\\t9\\slot-11.2.json')
  expect(liveTarget({ xdgStateHome: '/home/ruben/.state/', home: '/home/ruben', terminal: 't9' })?.folder).toBe('/home/ruben/.state/data-explorer/live/t9')
  expect(liveTarget({ home: '/Users/ruben', terminal: 'term_2-b.1' })?.folder).toBe('/Users/ruben/.local/state/data-explorer/live/term_2-b.1')
  expect(liveTarget({ xdgStateHome: 'state', home: '/home/ruben', terminal: 't9' })?.folder).toBe('/home/ruben/.local/state/data-explorer/live/t9')
})

test('without a Herdr terminal, or with a terminal name that is not a plain folder name, there is no live folder', async () => {
  expect(liveTarget({ os: 'Windows_NT', localAppData: 'C:\\Users\\ruben\\AppData\\Local' })).toBeNull()
  expect(liveTarget({ home: '/home/ruben', terminal: '' })).toBeNull()
  expect(liveTarget({ home: '/home/ruben', terminal: '../t9' })).toBeNull()
  expect(liveTarget({ home: '/home/ruben', terminal: 't9/x' })).toBeNull()
  expect(liveTarget({ home: '/home/ruben', terminal: '.t9' })).toBeNull()
  expect(liveTarget({ home: '/home/ruben', terminal: 't 9' })).toBeNull()
  expect(liveTarget({ os: 'Windows_NT', home: 'C:\\Users\\ruben', terminal: 't9' })).toBeNull()
  expect(liveTarget({ terminal: 't9' })).toBeNull()
})

test('a result keeps its slot, a new one takes the lowest free slot, and a result that leaves the history gives its slot to the next', async () => {
  expect(assignSlots(['a', 'b', 'c'], [null, null, null], 3)).toEqual([0, 1, 2])
  expect(assignSlots(['d', 'a', 'c'], ['a', 'b', 'c'], 3)).toEqual([1, 0, 2])
  expect(assignSlots(['e', 'd', 'a'], ['a', 'd', 'c'], 3)).toEqual([2, 1, 0])
  expect(assignSlots(['x', 'y'], ['a', 'b', null], 3)).toEqual([0, 1])
  expect(assignSlots(['a', 'b', 'c'], [null, null], 2)).toEqual([0, 1, null])
})

test('rows split into parts under 4 MiB counted in UTF-8 bytes, not characters', async () => {
  const rows: QueryCell[][] = Array.from({ length: 30_000 }, (_, n) => [String(n), 'é'.repeat(70)])
  const parts = liveParts('q1#1', rows)
  const files = parts.texts.map(text => JSON.parse(text) as Part)
  const characters = parts.texts.reduce((sum, text) => sum + text.length, 0)

  expect(characters).toBeLessThan(LIVE_FILE_BYTES)
  expect(parts.texts).toHaveLength(2)
  expect(parts.texts.every(text => byteLength(text) < LIVE_FILE_BYTES)).toBe(true)
  expect(parts.texts.every(text => new TextEncoder().encode(text).length === byteLength(text))).toBe(true)
  expect(files.map(file => [file.id, file.version, file.part])).toEqual([
    ['q1#1', parts.version, 0],
    ['q1#1', parts.version, 1],
  ])
  expect(Object.keys(files[0] ?? {})).toEqual(['id', 'version', 'part', 'rows'])
  expect(files.flatMap(file => file.rows)).toEqual(rows)
  expect(parts.rows).toBe(30_000)
  expect(byteLength('a€😀')).toBe(new TextEncoder().encode('a€😀').length)
})

test('rows the parts cannot hold are cut, and the index says so with isCapped and a note', async () => {
  const rows: QueryCell[][] = Array.from({ length: 100 }, (_, n) => [String(n), 'x'.repeat(50)])
  const parts = liveParts('q1#1', rows, 500, 2)
  const kept = parts.texts.flatMap(text => (JSON.parse(text) as Part).rows)
  const held = { id: 'q1#1', fingerprint: '', version: parts.version, rows: parts.rows, parts: parts.texts.length }
  const cut = liveEntry(resultOf('q1#1', rows, { note: 'The output shows 2 of 5 columns' }), held, 3)

  expect(parts.texts).toHaveLength(2)
  expect(parts.texts.every(text => byteLength(text) < 500)).toBe(true)
  expect(parts.rows).toBeGreaterThan(0)
  expect(parts.rows).toBeLessThan(100)
  expect(kept).toEqual(rows.slice(0, parts.rows))
  expect([cut.rows, cut.parts, cut.total, cut.isCapped]).toEqual([parts.rows, 2, 100, true])
  expect(cut.note).toBe(`The output shows 2 of 5 columns; Herdr shows the first ${parts.rows} of the 100 rows the Claude Code pane holds`)

  const whole = liveParts('q2#2', rows.slice(0, 5), 500, 2)
  const entry = liveEntry(resultOf('q2#2', rows.slice(0, 5)), { id: 'q2#2', fingerprint: '', version: whole.version, rows: whole.rows, parts: 1 }, 0)

  expect([entry.rows, entry.isCapped, entry.note]).toEqual([5, false, ''])

  const tooWide = liveParts('q3#3', [['x'.repeat(1000)]], 500, 2)

  expect([tooWide.rows, tooWide.texts.map(text => (JSON.parse(text) as Part).rows)]).toEqual([0, [[]]])
  expect(liveParts('q4#4', []).texts.map(text => JSON.parse(text))).toEqual([{ id: 'q4#4', version: liveParts('q4#4', []).version, part: 0, rows: [] }])
})

test('the version changes when the rows change, and only then', async () => {
  const rows: QueryCell[][] = [
    ['2024', 'F', '5966425'],
    ['2024', 'M', '5797225'],
  ]
  const version = rowsVersion(rows)

  expect(rowsVersion(rows.map(row => [...row]))).toBe(version)
  expect(liveParts('other-id', rows).version).toBe(version)
  expect(Number.isSafeInteger(version)).toBe(true)
  expect(rowsVersion([rows[0] ?? [], ['2024', 'M', '5797226']])).not.toBe(version)
  expect(rowsVersion([rows[1] ?? [], rows[0] ?? []])).not.toBe(version)
  expect(rowsVersion([['a', null]])).not.toBe(rowsVersion([['a', '']]))
  expect(rowsVersion([['a', 'b']])).not.toBe(rowsVersion([['a'], ['b']]))
})

test('the index holds the format, the terminal, the session, the time, the shown result and every field of a result but its rows and reload', async () => {
  const rows: QueryCell[][] = [['1', '10']]
  const result = resultOf('q1#1', rows, { reload: { server: 's', tool: 't', artifactId: 'a', daxQuery: 'EVALUATE x', maxRows: 250 } })
  const entry = liveEntry(result, { id: 'q1#1', fingerprint: '', version: 7, rows: 1, parts: 1 }, 4)
  const index = liveIndex({ terminal: 't9', session: 's1', written: 1_793_380_000_000, shown: 'q1#1', results: [entry] })

  expect(Object.keys(index)).toEqual(['format', 'terminal', 'session', 'written', 'shown', 'results'])
  expect(Object.keys(entry)).toEqual(['id', 'source', 'query', 'isPrimary', 'columns', 'numeric', 'total', 'isTotalMinimum', 'isCapped', 'note', 'slot', 'version', 'rows', 'parts'])
  expect(index).toEqual({
    format: 'data-explorer/1',
    terminal: 't9',
    session: 's1',
    written: 1_793_380_000_000,
    shown: 'q1#1',
    results: [
      {
        id: 'q1#1',
        source: 'Bash',
        query: 'duckdb -c "from runs"',
        isPrimary: true,
        columns: ['run', 'value'],
        numeric: [true, true],
        total: 1,
        isTotalMinimum: false,
        isCapped: false,
        note: '',
        slot: 4,
        version: 7,
        rows: 1,
        parts: 1,
      },
    ],
  })
  expect(liveIndex({ terminal: 't9', session: 's1', written: 0, shown: '', results: [entry] }).shown).toBeNull()
  expect(liveIndex({ terminal: 't9', session: 's1', written: 0, shown: 'gone', results: [entry] }).shown).toBeNull()

  const long = { ...entry, query: 'q'.repeat(50_000) }
  const others = Array.from({ length: 6 }, (_, n) => ({ ...entry, id: `q${n}`, query: 'q'.repeat(50_000) }))
  const short = JSON.parse(indexText({ ...index, results: [long] }, 20_000)) as LiveIndex
  const fewer = JSON.parse(indexText({ ...index, shown: 'q5', results: others }, 20_000)) as LiveIndex

  expect(short.results[0]?.query).toBe(`${'q'.repeat(8192)}…`)
  expect(fewer.results.map(one => one.id)).toEqual(['q0', 'q5'])
  expect(fewer.shown).toBe('q5')
})

test('in a Herdr terminal the mod writes the row files of a new result first and the index last, at most every 300 ms and once more at exit', async ($, on) => {
  const start = 1_793_380_000_000
  const clock = mock.clock(on, { now: start })
  const writes: Written[] = []

  mock.env(on, HERDR_ON_WINDOWS)
  standIns(on, { id: 'session-1' }, recorder(clock, writes))

  await startSession($)
  await clock.settle()

  expect(writes.map(one => [one.at, one.file])).toEqual([
    [start, { format: 'data-explorer/1', terminal: 't9', session: 'session-1', written: start, shown: null, results: [] }],
  ])
  expect(writes[0]?.path).toEndWith('C:/Users/ruben/AppData/Local/data-explorer/live/t9/index.json')

  await bash($, 'q1')
  await clock.settle()

  expect(writes).toHaveLength(1)

  await clock.advance(300)

  const first = lastIndex(writes)
  const part = writes[1]?.file as Part

  expect(writes.slice(1).map(one => [one.at - start, one.name])).toEqual([
    [300, 'slot-0.0.json'],
    [300, 'index.json'],
  ])
  expect(first.shown).toBe(first.results[0]?.id)
  expect(first.results.map(one => [one.source, one.slot, one.rows, one.parts, one.isCapped])).toEqual([['Bash', 0, 1, 1, false]])
  expect(part).toEqual({ id: first.results[0]?.id, version: first.results[0]?.version, part: 0, rows: [['1', '10']] })

  await bash($, 'q2')
  await clock.advance(300)

  const second = lastIndex(writes)

  expect(writes.slice(3).map(one => [one.at - start, one.name])).toEqual([
    [600, 'slot-1.0.json'],
    [600, 'index.json'],
  ])
  expect(second.results.map(one => one.slot)).toEqual([1, 0])
  expect(second.results[1]).toEqual(first.results[0])
  expect(second.shown).toBe(second.results[0]?.id)

  await $.session.end({ reason: 'prompt_input_exit', sessionId: 'session-1', resume: { id: 'session-1' } })

  expect(writes.slice(5).map(one => [one.at - start, one.name])).toEqual([[600, 'index.json']])

  await clock.advance(1000)

  expect(writes).toHaveLength(6)
})

test('a result that leaves the history of 12 gives its slot to the next, and an older table the pane shows keeps a 13th slot', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const writes: Written[] = []

  mock.env(on, HERDR_ON_WINDOWS)
  standIns(on, { id: 'session-1' }, recorder(clock, writes))
  await startSession($)
  await clock.settle()

  for (let run = 1; run <= 12; run += 1) {
    await bash($, `q${run}`)
  }

  await clock.advance(300)

  const twelve = lastIndex(writes)

  expect(writes.map(one => one.name)).toEqual(['index.json', ...Array.from({ length: 12 }, (_, slot) => `slot-${slot}.0.json`), 'index.json'])
  expect(twelve.results.map(one => one.slot)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])

  const before = writes.length
  await bash($, 'q13')
  await clock.advance(300)

  const thirteen = lastIndex(writes)

  expect(writes.slice(before).map(one => one.name)).toEqual(['slot-11.0.json', 'index.json'])
  expect(thirteen.results).toHaveLength(12)
  expect(thirteen.results.map(one => one.slot)).toEqual([11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(thirteen.results.slice(1)).toEqual(twelve.results.slice(0, 11))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'tables' })
  await ui.press({ key: 'table-11' })
  await ui.press({ key: 'sort-0' })
  await ui.unmount()

  const oldest = thirteen.results[11]
  const picked = writes.length
  await bash($, 'q14')
  await clock.advance(300)

  const fourteen = lastIndex(writes)

  expect(writes.slice(picked).map(one => one.name)).toEqual(['slot-12.0.json', 'index.json'])
  expect(fourteen.results).toHaveLength(13)
  expect(fourteen.results.map(one => one.slot)).toEqual([12, 11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(fourteen.shown).toBe(oldest?.id)
})

test('after /clear the index holds the new session and no results, while the Data pane keeps its tables', async ($, on) => {
  const clock = mock.clock(on, { now: 5_000_000 })
  const session = { id: 'session-1' }
  const writes: Written[] = []

  mock.env(on, { HOME: '/home/ruben', HC_TERMINAL_ID: 't4' })
  standIns(on, session, recorder(clock, writes))

  await startSession($)
  await bash($, 'q1')
  await clock.advance(1000)

  const old = lastIndex(writes).results[0]

  expect(lastIndex(writes).results).toHaveLength(1)

  session.id = 'session-2'
  await $.session.end({ reason: 'clear', sessionId: 'session-1', resume: { id: 'session-1' } })
  await clock.advance(300)

  expect(writes.at(-1)?.path).toEndWith('/home/ruben/.local/state/data-explorer/live/t4/index.json')
  expect([lastIndex(writes).session, lastIndex(writes).shown, lastIndex(writes).results]).toEqual(['session-2', null, []])

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /^Bash:/ }))?.text).toBe('Bash: 1 row, complete.')

  await bash($, 'q2')
  await clock.advance(300)

  const fresh = lastIndex(writes)

  expect(writes.slice(-2).map(one => one.name)).toEqual(['slot-0.0.json', 'index.json'])
  expect(fresh.results.map(one => [one.slot, one.id === old?.id])).toEqual([[0, false]])

  await ui.press({ key: 'tables' })
  await ui.press({ key: 'table-1' })
  await clock.advance(300)

  const back = lastIndex(writes)

  expect(writes.slice(-2).map(one => one.name)).toEqual(['slot-1.0.json', 'index.json'])
  expect(back.results.map(one => one.id)).toEqual([fresh.results[0]?.id, old?.id])
  expect(back.shown).toBe(old?.id)
  await ui.unmount()
})

test('outside a Herdr terminal the mod writes no file', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000 })
  const writes: Written[] = []

  mock.env(on, { OS: 'Windows_NT', LOCALAPPDATA: 'C:\\Users\\ruben\\AppData\\Local' })
  standIns(on, { id: 'session-1' }, recorder(clock, writes))

  await startSession($)
  await bash($, 'q1')
  await clock.advance(1000)
  await $.session.end({ reason: 'clear', sessionId: 'session-1', resume: { id: 'session-1' } })
  await clock.advance(1000)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 'session-2', resume: { id: 'session-2' } })
  await clock.advance(1000)

  expect(writes).toEqual([])
})

test('in a Herdr terminal a query result does not open the pane, and once /data-explorer opened it the pane follows new results', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000 })
  const writes: Written[] = []
  const opened: string[] = []

  mock.env(on, HERDR_ON_WINDOWS)
  standIns(on, { id: 'session-1' }, recorder(clock, writes), opened)

  await startSession($)
  await bash($, 'q1')
  await clock.advance(300)

  expect(opened).toEqual([])
  expect(lastIndex(writes).results).toHaveLength(1)

  await $.command.run({ command: 'data-explorer', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })

  expect(opened).toEqual(['data-explorer'])

  await bash($, 'q2')

  expect(opened).toEqual(['data-explorer', 'data-explorer'])
})

test('outside a Herdr terminal a query result opens the pane', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000 })
  const opened: string[] = []

  mock.env(on, { OS: 'Windows_NT', LOCALAPPDATA: 'C:\\Users\\ruben\\AppData\\Local' })
  standIns(on, { id: 'session-1' }, recorder(clock, []), opened)

  await startSession($)
  await bash($, 'q1')

  expect(opened).toEqual(['data-explorer'])
})

test('a live file that cannot be written leaves the session and the pane as they were', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const logged: string[] = []
  let tries = 0

  mock.env(on, HERDR_ON_WINDOWS)
  standIns(on, { id: 'session-1' }, () => {
    tries += 1

    throw new Error('The disk is full')
  })
  on('ui.log', (_, e) => {
    logged.push(JSON.stringify(e))

    return { value: undefined }
  })

  await startSession($)
  await bash($, 'q1')
  await clock.advance(1000)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 'session-1', resume: { id: 'session-1' } })

  expect(tries).toBeGreaterThan(1)
  expect(logged).toEqual([])

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /^Bash:/ }))?.text).toBe('Bash: 1 row, complete.')
  await ui.unmount()
})
