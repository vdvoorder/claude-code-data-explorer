import type { QueryCell, QueryResult } from '../types'
import { countText } from './view'

export const LIVE_FORMAT = 'data-explorer/1'
export const LIVE_FILE_BYTES = 4 * 1024 * 1024
export const LIVE_MAX_PARTS = 8
export const LIVE_INTERVAL = 300
export const INDEX_FILE = 'index.json'

const QUERY_ROOM = 8192
const TERMINAL_NAME = /^(?!\.)[A-Za-z0-9._-]+$/

export type LiveEnvironment = {
  os?: string
  localAppData?: string
  xdgStateHome?: string
  home?: string
  terminal?: string
}

export type LiveTarget = { folder: string; terminal: string; separator: '\\' | '/' }

export type LiveHeld = { id: string; fingerprint: string; version: number; rows: number; parts: number }

export type LiveEntry = {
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
  slot: number
  version: number
  rows: number
  parts: number
}

export type LiveIndex = {
  format: typeof LIVE_FORMAT
  terminal: string
  session: string
  written: number
  shown: string | null
  results: LiveEntry[]
}

export type LiveParts = { version: number; texts: string[]; rows: number }

function folderOf(path: string | undefined): string | null {
  const trimmed = (path ?? '').replace(/[\\/]+$/, '')

  return trimmed === '' ? null : trimmed
}

export function liveTarget(env: LiveEnvironment): LiveTarget | null {
  const terminal = env.terminal ?? ''

  if (!TERMINAL_NAME.test(terminal)) {
    return null
  }

  if (env.os === 'Windows_NT') {
    const local = folderOf(env.localAppData)

    return local === null ? null : { folder: `${local}\\data-explorer\\live\\${terminal}`, terminal, separator: '\\' }
  }

  const state = env.xdgStateHome?.startsWith('/') ? folderOf(env.xdgStateHome) : null
  const home = folderOf(env.home)
  const base = state ?? (home === null ? null : `${home}/.local/state`)

  return base === null ? null : { folder: `${base}/data-explorer/live/${terminal}`, terminal, separator: '/' }
}

export function liveFile(target: LiveTarget, name: string): string {
  return `${target.folder}${target.separator}${name}`
}

export function partFile(slot: number, part: number): string {
  return `slot-${slot}.${part}.json`
}

export function byteLength(text: string): number {
  let bytes = 0

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)

    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4
      i += 1
    } else {
      bytes += 3
    }
  }

  return bytes
}

export function assignSlots(ids: readonly string[], held: readonly (string | null)[], count: number): (number | null)[] {
  const taken = new Set<number>()
  const slots = ids.map(id => {
    const slot = held.indexOf(id)

    if (slot < 0 || slot >= count || taken.has(slot)) {
      return null
    }

    taken.add(slot)

    return slot
  })

  return slots.map(slot => {
    if (slot !== null) {
      return slot
    }

    for (let free = 0; free < count; free += 1) {
      if (!taken.has(free)) {
        taken.add(free)

        return free
      }
    }

    return null
  })
}

function hashTexts(texts: readonly string[]): number {
  let h1 = 0xdeadbeef ^ texts.length
  let h2 = 0x41c6ce57 ^ texts.length

  for (const text of texts) {
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      h1 = Math.imul(h1 ^ code, 2654435761)
      h2 = Math.imul(h2 ^ code, 1597334677)
    }

    h1 = Math.imul(h1 ^ 10, 2654435761)
    h2 = Math.imul(h2 ^ 10, 1597334677)
  }

  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507)
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507)
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909)

  return 4294967296 * (2097151 & h2) + (h1 >>> 0)
}

export function rowsVersion(rows: readonly QueryCell[][]): number {
  return hashTexts(rows.map(row => JSON.stringify(row)))
}

export function fingerprintOf(result: QueryResult): string {
  const rows = result.rows

  return JSON.stringify([rows.length, rows[0] ?? null, rows[rows.length >> 1] ?? null, rows[rows.length - 1] ?? null])
}

function partHead(id: string, version: number, part: number): string {
  return JSON.stringify({ id, version, part, rows: [] }).slice(0, -2)
}

export function liveParts(id: string, rows: readonly QueryCell[][], limit: number = LIVE_FILE_BYTES, maxParts: number = LIVE_MAX_PARTS): LiveParts {
  const texts = rows.map(row => JSON.stringify(row))
  const sizes = texts.map(byteLength)
  const version = hashTexts(texts)
  const parts: string[] = []
  let start = 0

  while (parts.length < maxParts && start < texts.length) {
    const head = partHead(id, version, parts.length)
    let size = byteLength(head) + 2
    let end = start

    while (end < texts.length) {
      const extra = (sizes[end] ?? 0) + (end > start ? 1 : 0)

      if (size + extra >= limit) {
        break
      }

      size += extra
      end += 1
    }

    if (end === start) {
      break
    }

    parts.push(`${head}${texts.slice(start, end).join(',')}]}`)
    start = end
  }

  if (parts.length === 0) {
    parts.push(`${partHead(id, version, 0)}]}`)
  }

  return { version, texts: parts, rows: start }
}

export function liveNote(result: QueryResult, rows: number): string {
  if (rows >= result.rows.length) {
    return result.note
  }

  const cut = `Herdr shows the first ${countText(rows)} of the ${countText(result.rows.length)} rows the Claude Code pane holds`

  return result.note === '' ? cut : `${result.note}; ${cut}`
}

export function liveEntry(result: QueryResult, held: LiveHeld, slot: number): LiveEntry {
  return {
    id: result.id,
    source: result.source,
    query: result.query,
    isPrimary: result.isPrimary,
    columns: result.columns,
    numeric: result.numeric,
    total: result.total,
    isTotalMinimum: result.isTotalMinimum === true,
    isCapped: result.isCapped || held.rows < result.rows.length,
    note: liveNote(result, held.rows),
    slot,
    version: held.version,
    rows: held.rows,
    parts: held.parts,
  }
}

function withShown(index: LiveIndex): LiveIndex {
  return index.shown === null || index.results.some(entry => entry.id === index.shown) ? index : { ...index, shown: null }
}

export function liveIndex(fields: Omit<LiveIndex, 'format' | 'shown'> & { shown: string }): LiveIndex {
  return withShown({
    format: LIVE_FORMAT,
    terminal: fields.terminal,
    session: fields.session,
    written: fields.written,
    shown: fields.shown === '' ? null : fields.shown,
    results: fields.results,
  })
}

export function indexText(index: LiveIndex, limit: number = LIVE_FILE_BYTES): string {
  const whole = JSON.stringify(withShown(index))

  if (byteLength(whole) < limit) {
    return whole
  }

  let results = index.results.map(entry => (entry.query.length > QUERY_ROOM ? { ...entry, query: `${entry.query.slice(0, QUERY_ROOM)}…` } : entry))
  let text = JSON.stringify(withShown({ ...index, results }))

  while (byteLength(text) >= limit && results.length > 0) {
    const last = results.findLastIndex(entry => entry.id !== index.shown)
    results = last < 0 ? [] : results.filter((_, n) => n !== last)
    text = JSON.stringify(withShown({ ...index, results }))
  }

  return text
}
