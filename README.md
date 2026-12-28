# 页面打开耗时监测（C2000 Ultra）

Chrome MV3 slow page-load monitor and one-click AI diagnostics reporter for C2000 Ultra / OpenWrt routers.

当前版本 **1.7.0**。这是一个 Chrome 扩展：在后台记录网页打开耗时，发现明显变慢时把摘要上报给家里的 C2000 Ultra / OpenWrt 路由器；觉得某个页面慢时，也可以手动点一下，让路由器上的 AI 立刻排查。

## 功能

- **自动监测（v1.7.0 四模式通用异常检测）**：除记录每次页面加载的首字节等待（TTFB）、DOM 可交互时间与总加载时间并与历史基线对比外，还通过 `webRequest` 监测关键子资源（JS/CSS/XHR/图片/字体等）失败，自动识别 4 类异常：`stuck_loading`（长时间卡死未就绪）、`spinner_tail_drag`（主体已开但尾流持续转圈拖尾）、`incomplete_broken_assets`（关键子资源加载失败导致页面残缺）以及 `manual_slow`（手动上报）。
- **一键上报**：弹窗里的「我觉得慢 · 立即上报 AI 排查」会带上当前页面的实测耗时提交给路由器。提交后弹窗显示排查进度，并每秒查询工单，直到显示处理结果，例如切换了哪个节点，或者为什么没有切换。
- **可配置**：在扩展设置里可以改路由器地址、备用地址、通信令牌，以及偏慢倍数、额外毫秒、硬上限等判定阈值。也可以在这里探测路由器是否在线、手动补传一次。
- **只在局域网内通信**：上报内容只有耗时摘要，不含页面正文、Cookie 或密码。数据只发给你自己配置的路由器地址，不经过任何外部云服务。

## 安装

1. 打开 `chrome://extensions/`。
2. 打开右上角的「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择本仓库目录。
4. 打开扩展的「设置」，填写路由器地址和通信令牌。令牌需要和路由器上 `/etc/c2000_ultra_page_load/page_load.token` 的内容一致。

仓库里的 `config.defaults.json` 默认路由器地址是 `http://10.10.10.1`，通信令牌留空，需要自己填写。

## 文件

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | 扩展清单（Manifest V3） |
| `background.js` | 后台监测、异常判定、上报与补传 |
| `popup.html` / `popup.js` | 弹窗：当前页面耗时、手动上报、工单进度 |
| `options.html` / `options.js` | 设置页 |
| `config.defaults.json` | 首次安装时的默认地址与开关 |
| `icons/` | 扩展图标 |

路由器端的接收与 AI 排查程序不在本仓库中。

## 许可

本项目采用 [MIT + No Capture License (MITNC-1.1)](LICENSE)，仅允许非商业使用，详见许可证全文。
