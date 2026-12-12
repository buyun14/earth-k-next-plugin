import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const [suite, ...args] = process.argv.slice(2)
const root = fileURLToPath(new URL('..', import.meta.url))
const suites = {
  local: [
    ['scripts/smoke.js', '--music', '--tools', '--offline', '--no-media'],
    ['scripts/smoke-marry.js', '--offline', '--no-media'],
    ['scripts/verify-fixes.js', '--offline', ...args],
  ],
  media: [
    ['scripts/smoke.js', '--piano', '--offline'],
    ['scripts/smoke-marry.js', '--case', 'image', '--offline'],
  ],
  live: [['scripts/smoke.js', '--no-media', ...(args.length ? args : ['--music', '--tools-net'])]],
}

const checks = suites[suite]
if (!Array.isArray(checks)) {
  console.error('用法：node scripts/test.js local|media|live')
  process.exit(2)
}

const env = suite === 'live'
  ? process.env
  : Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('EKN_')))

for (const command of checks) {
  const result = spawnSync(process.execPath, command, { cwd: root, env, stdio: 'inherit' })
  if (result.error) console.error(result.error)
  if (result.status !== 0) process.exitCode = 1
}
