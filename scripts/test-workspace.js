import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 复制插件与默认配置，保持云崽核心的相对路径，避免读写部署中的用户配置。 */
export function isolateTestRun(scriptUrl) {
  const script = fileURLToPath(scriptUrl)
  const source = path.resolve(path.dirname(script), '..')
  if (process.env.EARTH_K_NEXT_TEST_WORKSPACE === source) return

  const workspace = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'earth-k-next-test-'))
  const plugin = path.join(workspace, 'plugins', path.basename(source))
  const host = path.resolve(source, '../..')
  let status = 1
  try {
    fs.mkdirSync(path.join(plugin, 'config'), { recursive: true })
    const entries = ['index.js', 'guoba.support.js', 'package.json', 'features', 'lib', 'resources', 'scripts', 'config/default_config.yaml']
    for (const entry of entries) {
      fs.cpSync(path.join(source, entry), path.join(plugin, entry), { recursive: true })
    }
    fs.symlinkSync(path.join(host, 'lib'), path.join(workspace, 'lib'), 'junction')
    for (const [from, to] of [[host, workspace], [source, plugin]]) {
      const modules = path.join(from, 'node_modules')
      if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(to, 'node_modules'), 'junction')
    }

    const env = { ...process.env, EARTH_K_NEXT_TEST_WORKSPACE: plugin }
    const childScript = path.join(plugin, path.relative(source, script))
    const child = spawnSync(process.execPath, [childScript, ...process.argv.slice(2)], { cwd: plugin, env, stdio: 'inherit' })
    if (child.error) console.error(child.error)
    status = child.status ?? 1
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
  process.exit(status)
}
