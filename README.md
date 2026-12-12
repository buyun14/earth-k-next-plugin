# 土块 Next · earth-k-next-plugin

[土块插件](https://github.com/buyun14/earth-k-plugin) 的重构版，为 TRSS-Yunzai 提供表情包、点歌和群聊小工具。各功能可以独立开关。

| 功能 | 示例 |
| --- | --- |
| 表情包 | `#表情列表`、`#表情搜索 摸头` |
| 点歌和歌单 | `#点歌 晴天`、`#听1`、`#我的歌单` |
| 简谱弹琴 | `#钢琴1 2 3 1`、`#弹琴帮助` |
| 今日运势和表情合成 | `#今日运势`、发送两个 Emoji |
| 娶群友 | `娶群友`、`我对象呢`、`#群对象列表` |

## 安装

在已安装依赖的云崽根目录运行，然后重启机器人。

```sh
git clone https://github.com/buyun14/earth-k-next-plugin.git plugins/earth-k-next-plugin
```

首次启动会创建 `config/config.yaml`。按需覆盖 [默认配置](config/default_config.yaml)，例如在 `features.piano.enable` 关闭弹琴。表情包需要配置 meme-generator，弹琴需要 FFmpeg，群对象列表在截图后端不可用时发送文本。网易云播放需要配置 `EKN_MUSIC_NETEASE_COOKIE`。

安装了锅巴时，可在「土块 Next」的插件配置中修改功能开关、默认弹琴 BPM 和群对象列表出图开关。环境变量接管的选项会置灰。启动时关闭的功能，开启后需要重启云崽。

## 测试

在插件目录运行。

- `npm test` 运行本地回归，`npm test -- --slow` 额外验证退避重试。
- `npm run test:media` 实际渲染音频和图片，需要 FFmpeg、ffprobe 和可用的云崽截图后端。
- `npm run smoke:live` 验证真实接口。可用 `EKN_*` 指定接口，`npm run smoke:live -- --music-play` 可验证网易云播放。

测试使用临时插件副本。旧的 `scripts/smoke*.js` 和 `scripts/verify-fixes.js` 也可单独调用。
