import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { COLUMNS, NUMERIC, largeRows } from './large-rows.js'

type Cell = string | null
type Result = {
  id: string
  source: string
  query: string
  isPrimary: boolean
  columns: string[]
  numeric: boolean[]
  total: number
  isTotalMinimum: boolean
  isCapped: boolean
  note: string
  rows: Cell[][]
}

const FORMAT = 'data-explorer/1'
const SESSION = '7c1d2e4f-0a9b-4c3d-8e2f-5a6b7c8d9e0f'
const WRITTEN = 1793380000000
const PART_BYTES = 3.5 * 1024 * 1024
const only = process.argv[2]

function partsOf(rows: Cell[][]): Cell[][][] {
  const parts: Cell[][][] = []
  let part: Cell[][] = []
  let bytes = 0
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row)) + 1
    if (part.length > 0 && bytes + size > PART_BYTES) {
      parts.push(part)
      part = []
      bytes = 0
    }
    part.push(row)
    bytes += size
  }
  if (part.length > 0 || parts.length === 0) parts.push(part)
  return parts
}

function write(name: string, results: Result[], shown: string | null, options: { split?: number; stale?: string } = {}) {
  if (only !== undefined && only !== name) return
  const dir = join(import.meta.dir, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const entries = results.map((result, slot) => {
    const version = WRITTEN - slot * 1000
    const parts = options.split && result.rows.length > options.split ? [result.rows.slice(0, options.split), result.rows.slice(options.split)] : partsOf(result.rows)
    parts.forEach((rows, part) => {
      const written = options.stale === result.id ? version - 1 : version
      writeFileSync(join(dir, `slot-${slot}.${part}.json`), JSON.stringify({ id: result.id, version: written, part, rows }))
    })
    const { rows, ...rest } = result
    return { ...rest, slot, version, rows: rows.length, parts: parts.length }
  })
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ format: FORMAT, terminal: 't9', session: SESSION, written: WRITTEN, shown, results: entries }, null, 2))
  console.log(`wrote ${dir}`)
}

const anscombe: Cell[][] = (() => {
  const x = ['10', '8', '13', '9', '11', '14', '6', '4', '12', '7', '5']
  const x4 = ['8', '8', '8', '8', '8', '8', '8', '19', '8', '8', '8']
  const y = [
    ['8.04', '6.95', '7.58', '8.81', '8.33', '9.96', '7.24', '4.26', '10.84', '4.82', '5.68'],
    ['9.14', '8.14', '8.74', '8.77', '9.26', '8.10', '6.13', '3.10', '9.13', '7.26', '4.74'],
    ['7.46', '6.77', '12.74', '7.11', '7.81', '8.84', '6.08', '5.39', '8.15', '6.42', '5.73'],
    ['6.58', '5.76', '7.71', '8.84', '8.47', '7.04', '5.25', '12.50', '5.56', '7.91', '6.89'],
  ]
  const names = ['I', 'II', 'III', 'IV']
  return names.flatMap((name, d) => y[d]!.map((value, i) => [name, d === 3 ? x4[i]! : x[i]!, value]))
})()

const sales: Cell[][] = [
  ['Flanders', '2023', '1204', '84213.50'],
  ['Flanders', '2024', '1388', '97004.25'],
  ['Wallonia', '2023', '642', '40118.00'],
  ['Wallonia', '2024', '701', null],
  ['Brussels', '2023', '515', '38990.75'],
  ['Brussels', '2024', '560', '41202.10'],
  ['East Cantons', '2023', '48', '2210.40'],
  ['East Cantons', '2024', '51', '2398.00'],
]

const ansResult: Result = {
  id: 'toolu_01AnscombeRead#1',
  source: 'File',
  query: 'C:\\git\\rv\\_scratch\\anscombe\\anscombe.csv',
  isPrimary: true,
  columns: ['dataset', 'x', 'y'],
  numeric: [false, true, true],
  total: anscombe.length,
  isTotalMinimum: false,
  isCapped: false,
  note: '',
  rows: anscombe,
}

const salesResult: Result = {
  id: 'toolu_01SalesQuery:0#2',
  source: 'Bash',
  query: "duckdb -c \"SELECT region, year, count(*) AS orders, round(sum(amount), 2) AS revenue FROM read_csv('orders.csv') GROUP BY ALL ORDER BY region, year\"",
  isPrimary: true,
  columns: ['region', 'year', 'orders', 'revenue'],
  numeric: [false, true, true, true],
  total: sales.length,
  isTotalMinimum: false,
  isCapped: false,
  note: '',
  rows: sales,
}

const replyResult: Result = {
  id: 'reply-turn-4-0:0#3',
  source: 'Claude',
  query: 'Revenue per region in 2024:',
  isPrimary: false,
  columns: ['region', 'revenue'],
  numeric: [false, true],
  total: 3,
  isTotalMinimum: false,
  isCapped: false,
  note: '',
  rows: [
    ['Flanders', '97004.25'],
    ['Brussels', '41202.10'],
    ['East Cantons', '2398.00'],
  ],
}

write('small', [replyResult, salesResult, ansResult], salesResult.id)

const cappedRows: Cell[][] = Array.from({ length: 250 }, (_, i) => [
  `2024-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`,
  ['Coast', 'Kempen', 'Ardennes', 'Brabant'][i % 4]!,
  String(10 + ((i * 37) % 900)),
  ((i * 7919) % 100000 / 100).toFixed(2),
])
write(
  'capped',
  [
    {
      id: 'toolu_01PowerBi#4',
      source: 'Power BI',
      query: "EVALUATE TOPN(250, SUMMARIZECOLUMNS('Date'[Date], 'Area'[Area], \"Orders\", [Orders], \"Margin\", [Margin]))",
      isPrimary: true,
      columns: ['Date', 'Area', 'Orders', 'Margin'],
      numeric: [false, false, true, true],
      total: 5000,
      isTotalMinimum: true,
      isCapped: true,
      note: 'Showing result 1 of 2',
      rows: cappedRows,
    },
  ],
  null,
  { split: 120 },
)

write('empty', [], null)

write('stale', [salesResult], salesResult.id, { stale: salesResult.id })

if (only === undefined || only === 'broken') {
  const dir = join(import.meta.dir, 'broken')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const text = JSON.stringify({ format: FORMAT, terminal: 't9', session: SESSION, written: WRITTEN, shown: null, results: [{ ...salesResult, rows: 8, slot: 0, version: WRITTEN, parts: 1 }] }, null, 2)
  writeFileSync(join(dir, 'index.json'), text.slice(0, Math.floor(text.length / 2)))
  console.log(`wrote ${dir}`)
}

if (only === 'large') {
  write(
    'large',
    [
      {
        id: 'toolu_01LargeFile#5',
        source: 'File',
        query: 'C:\\git\\rv\\_scratch\\orders\\orders.csv',
        isPrimary: true,
        columns: COLUMNS,
        numeric: NUMERIC,
        total: 100000,
        isTotalMinimum: false,
        isCapped: false,
        note: '',
        rows: largeRows(100000),
      },
      salesResult,
    ],
    null,
  )
}
