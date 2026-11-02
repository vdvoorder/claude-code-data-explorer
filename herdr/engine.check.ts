import { deepStrictEqual, strictEqual } from 'node:assert/strict'

import type { QueryResult, QueryView } from '../types'
import { MISSING, columnKinds, copyText, formatNumber, freshView, groupTable, isMissing, rowMatches, shown, shownLayout, sortRows, sourceTable, tableLayout, viewChanges } from '../hooks/view'
import { changeSource, compute, copyTable, sortIndexes, testing } from './data-explorer/engine.js'
import { COLUMNS, NUMERIC, largeRows } from './fixtures/large-rows.js'
import { builder, rowsOf, tableOf } from './data-explorer/table.js'
import { ems } from './data-explorer/metrics.js'

const tick = async () => undefined
const checks: { name: string; run: () => void | Promise<void> }[] = []
const check = (name: string, run: () => void | Promise<void>) => checks.push({ name, run })

type Engine = QueryResult & { data: { cols: unknown[]; n: number } }

function resultOf(columns: string[], numeric: boolean[], rows: (string | null)[][]): Engine {
  const data = tableOf(columns, numeric, rows)
  return { id: 'r', source: 'File', query: '', isPrimary: true, columns, numeric, rows, total: rows.length, isCapped: false, note: '', data }
}

const plain = (indexes: ArrayLike<number>) => Array.from(indexes)
const sourceOf = (result: Engine) => ({ ...sourceTable(result), cols: result.data.cols, n: result.data.n })

const tricky = resultOf(
  ['Name', 'amount', 'year', 'when', 'code_id', 'mixed'],
  [false, true, true, false, true, false],
  [
    ['Ghent', '1234567.5', '2024', '2024-01-02', '7', 'b'],
    ['ghent', '-12', '2023', '2024-01-03', '3', 'B'],
    ['Ærø', '0.1', '2024', null, '7', ''],
    [null, '0.2', null, '2023-12-31', '', 'NaN'],
    ['', 'nan', '2022', '2023-12-30T10:00', '-1', 'a'],
    ['Zele', '', '2024', '2024-05-05', '12', 'α'],
    ['bruges', '1e3', '2021', '2024-01-02', '7', 'Σίσυφος'],
    ['Antwerp', '-0', '2024', '2024-01-02', '0', 'ΣΊΣΥΦΟΣ'],
    ['Ghent', '0.30000000000000004', '2024', '', '7', 'b'],
    ['Leuven', '42', '2025', '2025-02-02', '1', 'İstanbul'],
  ],
)

const large = resultOf(COLUMNS, NUMERIC, largeRows(20000))

function views(result: QueryResult): QueryView[] {
  const base = freshView(result)
  const n = result.columns.length
  const list: QueryView[] = [base]
  for (let c = 0; c < n; c++) {
    list.push({ ...base, sort: { column: c, isDescending: false } })
    list.push({ ...base, sort: { column: c, isDescending: true } })
  }
  for (const filter of ['gh', 'GH', '2024', 'zzz', 'e', ' 7 ', 'σ', 'flan', 'rush 1']) {
    list.push({ ...base, filter })
    list.push({ ...base, filter, sort: { column: 1, isDescending: true } })
  }
  list.push({ ...base, filter: 'e', hidden: [0], order: base.order.filter(c => c !== 0) })
  const off = result.columns.map(() => 'off' as const)
  list.push({ ...base, group: { keys: [], aggregations: off } })
  list.push({ ...base, group: { keys: [0], aggregations: off } })
  list.push({ ...base, group: { keys: [1, 2], aggregations: off.map((_, c) => (c === 3 ? 'count' : 'off')) } })
  list.push({
    ...base,
    sort: { column: n, isDescending: true },
    group: { keys: [2], aggregations: result.numeric.map(isNumeric => (isNumeric ? 'sum' : 'distinct')) },
  })
  list.push({ ...base, filter: 'e', group: { keys: [1], aggregations: result.numeric.map(isNumeric => (isNumeric ? 'mean' : 'max')) } })
  list.push({ ...base, filter: '2', sort: { column: 0, isDescending: false }, group: { keys: [0], aggregations: result.columns.map(() => 'min') } })
  list.push({ ...base, group: { keys: [3, 0], aggregations: result.columns.map(() => 'max') }, hidden: [5], order: base.order.filter(c => c !== 5) })
  return list
}

for (const [name, result] of [['tricky', tricky], ['large', large]] as const) {
  check(`${name}: kinds`, () => {
    deepStrictEqual(result.columns.map((_, c) => testing.kindOf(result, c)), columnKinds(result))
  })

  check(`${name}: widths`, () => {
    const table = sourceOf(result)
    deepStrictEqual(table.columns.map((_, c) => testing.widthOf(table, c)), tableLayout(table).widths)
  })

  check(`${name}: measured widths`, () => {
    const table = sourceOf(result)
    const measured = table.columns.map((_, c) => testing.emWidthOf(table, c))
    const widest = table.columns.map((_, c) =>
      result.rows.reduce((most, row) => {
        const cell = row[c]
        const text = isMissing(cell) ? MISSING : table.kinds[c] === 'measure' ? formatNumber(cell ?? '') : (cell ?? '')
        return Math.max(most, ems(text))
      }, ems(MISSING)),
    )
    deepStrictEqual(measured, widest)
  })

  check(`${name}: sort`, () => {
    const table = sourceOf(result)
    const all = result.rows.map((_, r) => r)
    for (let c = 0; c < result.columns.length; c++) {
      for (const isDescending of [false, true]) {
        deepStrictEqual(plain(sortIndexes(table, all, { column: c, isDescending })), sortRows(table, all, { column: c, isDescending }))
      }
    }
  })

  check(`${name}: views`, async () => {
    for (const view of views(result)) {
      const want = shown(result, view)
      const got = await compute(result, view, tick)
      deepStrictEqual(plain(got.kept), want.kept)
      strictEqual(got.matched, want.matched)
      deepStrictEqual(got.order, want.order)
      deepStrictEqual(got.table.columns, want.table.columns)
      deepStrictEqual(got.table.numeric, want.table.numeric)
      deepStrictEqual(got.table.kinds, want.table.kinds)
      deepStrictEqual(rowsOf(got.table, want.table.rows.map((_, r) => r)), want.table.rows)
      deepStrictEqual(got.widths, shownLayout(result, view, want.table).widths)
    }
  })

  check(`${name}: view changes`, () => {
    const lite = changeSource(result)
    for (const view of views(result)) {
      const want = viewChanges(result, view)
      const got = viewChanges(lite, view)
      deepStrictEqual(got.map(one => [one.key, one.text]), want.map(one => [one.key, one.text]))
      for (const [i, one] of got.entries()) deepStrictEqual(one.clear(view), want[i]!.clear(view))
    }
  })

  check(`${name}: filter`, () => {
    const base = freshView(result)
    for (const filter of ['a', 'GH', '0', 'ı', 'ß', '-']) {
      const view = { ...base, filter }
      const want = result.rows.map((_, r) => r).filter(r => rowMatches(result, view, r))
      deepStrictEqual(plain(testing.matchRows(result, view)), want)
    }
  })

  check(`${name}: group`, () => {
    const all = result.rows.map((_, r) => r)
    const view = { ...freshView(result), group: { keys: [1], aggregations: result.columns.map(() => 'count' as const) } }
    const got = testing.groupTableNow(result, view, all)
    const want = groupTable(result, view, all)
    deepStrictEqual([got.columns, got.numeric, got.kinds, rowsOf(got, want.rows.map((_, r) => r))], [want.columns, want.numeric, want.kinds, want.rows])
  })

  check(`${name}: copy`, async () => {
    const table = sourceOf(result)
    const all = result.rows.map((_, r) => r).reverse()
    strictEqual(await copyTable(table, [2, 0, 1], all, tick), copyText(table, [2, 0, 1], all))
  })
}

check('a number column with text in it sorts the numbers first, then the text, then the empty cells', () => {
  const odd = resultOf(['n'], [true], [['3'], ['abc'], [null], ['1'], ['Infinity'], ['2']])
  const table = sourceOf(odd)
  const all = odd.rows.map((_, r) => r)
  deepStrictEqual(plain(sortIndexes(table, all, { column: 0, isDescending: false })), [3, 5, 0, 1, 4, 2])
  deepStrictEqual(plain(sortIndexes(table, all, { column: 0, isDescending: true })), [0, 5, 3, 1, 4, 2])
})

check('the reader builds the same columns from parts in chunks', () => {
  for (const result of [tricky, large]) {
    const made = builder(result.columns.length)
    const rows = result.rows
    for (let from = 0; from < rows.length; from += 7) made.add(rows, from, Math.min(rows.length, from + 7))
    deepStrictEqual(made.finish(), result.data.cols)
    strictEqual(made.count, rows.length)
  }
  const empty = builder(2)
  deepStrictEqual(rowsOf({ cols: empty.finish() }, []), [])
})

let failed = 0
for (const one of checks) {
  try {
    await one.run()
    console.log(`pass  ${one.name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${one.name}\n${String(error)}`)
  }
}
console.log(`${checks.length - failed} of ${checks.length} checks pass`)
process.exit(failed === 0 ? 0 : 1)
