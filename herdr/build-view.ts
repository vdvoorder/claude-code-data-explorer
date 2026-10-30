import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const out = join(import.meta.dir, 'data-explorer', 'view.js')

const built = await Bun.build({ entrypoints: [join(root, 'hooks', 'view.ts')], format: 'esm', target: 'browser' })
if (!built.success) {
  for (const message of built.logs) console.error(message)
  process.exit(1)
}
const text = await built.outputs[0]!.text()
const code = text
  .split('\n')
  .filter(line => !/^\s*\/\//.test(line))
  .join('\n')
await Bun.write(out, code)
console.log(`wrote ${out}`)
