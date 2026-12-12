/**
 * 土块 Next 入口
 *
 * 只做三件事：读配置 → 按需加载已启用的功能 → 导出 apps 交给云崽插件加载器。
 * 没有任何网络请求或定时任务，避免拖慢机器人启动。
 */
import { config } from './lib/config.js'
import { logger } from './lib/logger.js'
import { loadFeatures } from './lib/registry.js'

logger.setLevel(config.get('log.level', 'info'))

const { apps, report } = await loadFeatures()

export { apps, report }
export default apps
