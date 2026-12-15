# Pi Browser Use

让 [Pi](https://pi.dev/) 操作已经登录的 Chrome。默认在后台标签页执行任务。需要一起看当前页面时，Pi 在终端请求授权，浏览器侧栏可以随时暂停或接管。

这是独立的 Pi 扩展和 Chrome Manifest V3 插件。通信通过本机 Native Messaging 完成，无需 Browser Use 云服务、远程调试端口或 `debugger` 权限。

**版本 1.6.0 · 桥接协议 3**。当前安装说明适用于 macOS 和 Google Chrome。Pi 包按 Pi 1.10.0 的加载机制整理，主机使用 `/usr/bin/python3` 和 Python 3.9+ 标准库。

## 安装

### 1. 添加 Pi 工具和技能

```sh
pi install git:github.com/wlynxg/pi-browser-use@main
pi list
```

如果已有手动复制的 `browser-control.ts`、`browser-guard.ts` 或同名技能，请先核对来源并保留一份启用的副本，避免重复注册。安装 Pi 包只添加终端工具和技能。Chrome 还需要以下两步。

如果你希望直接从工作副本维护，改用以下方式，后续都留在这个目录操作。

```sh
git clone https://github.com/wlynxg/pi-browser-use.git
cd pi-browser-use
pi install "$PWD"
```

### 2. 注册 Chrome 本机主机

用第一种方式安装时，进入 `pi list` 显示的安装目录。默认位置如下。

```sh
cd ~/.pi/agent/git/github.com/wlynxg/pi-browser-use
```

在仓库根目录执行以下命令。仅使用终端控制浏览器时，第一条就够了。

```sh
/usr/bin/python3 register-chrome.py
# 可选，同时启用侧栏 Pi 对话。需要 ~/.pi/agent/bin/pi 可执行。
/usr/bin/python3 register-chrome.py --sidebar
```

[注册脚本](register-chrome.py) 将 `~/.local/bin/agent-edge` 链接到本目录的 `bridge.py`，在 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/` 注册 `dev.agent.browser_control.json`。加 `--sidebar` 时另注册 `dev.agent.pi_chat.json`。脚本根据扩展公钥计算唯一允许的来源，遇到不同的已有配置会停止。路径指向当前目录，请保留它。脚本不会复制浏览器资料或安装后台服务。

### 3. 加载浏览器插件

1. 打开 `chrome://extensions/`，启用开发者模式，点击「加载已解压的扩展程序」，选择脚本输出的 **`extension/`** 目录。`extensions/` 是 Pi 的 TypeScript 代码。
2. 在每份需要使用的 Chrome 个人资料里分别加载。在插件侧栏展开「当前个人资料」，设置易于区分的名称，例如“工作”和“个人”。
3. 新开 Pi 终端，或在原终端空闲时运行 `/reload`。执行下方命令检查运行状态。预期各目标资料显示 `state=online`、`protocol=3`，桥接显示 `bridgeProtocol=3`。

```sh
~/.local/bin/agent-edge browsers
```

如果连接失败，核对本机主机 JSON 中的绝对路径、可执行权限和 `allowed_origins`，再检查扩展管理页显示的 ID 是否与脚本输出一致。配置修复后在侧栏重连。侧栏对话还需要已配置好模型的本机 Pi。

## 使用

直接在 Pi 里描述任务即可。

- “用工作资料在后台打开这个链接，整理页面上的日期和负责人。”
- “帮我填当前页面的表单，保留草稿，提交前让我检查。”
- “这一步我来验证，完成后你继续核对结果。”

终端的 `browser_control` 先确认资料、窗口和标签，再创建后台页或借用现有页。当前页首次写入使用 `mode=assist`，可选择本任务连续操作、仅允许一次、保持后台或拒绝。连续许可仅限相同会话、任务、资料、窗口、标签、框架和文档，闲置 10 分钟失效。切页、导航、暂停或接管时应先核对当前状态，不能直接重放写入。

| 操作 | 行为 |
| --- | --- |
| `snapshot` | 优先当前弹窗，可按文字、区域和 `nextOffset` 分页。`view=text` 读取正文。控件快照会更新引用。 |
| `batch` | 同一页连续处理 1～32 步填写或选择，末步可点击或按键。仅一次许可只执行第一步。遇到失败先检查 `completed` 和当前页面。 |
| `handoff` / `finish` | 把原页留给用户做文件选择、登录或验证，回来后先读原页。暂停或接管时需要侧栏交还并重新申请。完成后结束协作。 |
| `closeMany` / `release` | 按明确的标签 ID 回收已用完的自建页，借用页只解除绑定。保留用户在用的标签、草稿和待验收页。 |

两份技能分别涵盖 [Pi 日常操作](skills/pi-browser-control/SKILL.md) 和 [agent-edge 命令行](skills/agent-edge-control/SKILL.md)。普通 CLI 只提供后台写入。侧栏对话通过 `pi_chat.py` 单独加载 `pi-page-tool.ts`，可以标注当前页元素、附图和接收 Pi 的确认请求。

## 权限与数据

- 扩展声明 HTTP 和 HTTPS 站点访问权限。网页文字、快照、标注和附图可能随提示发送给当前配置的模型提供商。使用前确认页面内容适合分享，不在工具参数中填写密码或验证码。
- 侧栏对话会以当前系统用户运行 Pi，沿用本机工具、扩展和模型配置，可能读取文件、修改文件或执行命令。只在信任此代码和本机 Pi 配置时启用。命令保护仅覆盖可识别的调用，无法提供系统级隔离。
- 个人资料通过独立 ID 和本地套接字路由，登记信息保存在 `~/Library/Caches/agent-edge-control/`。任务归属存放在浏览器会话中，不创建 Chrome 原生标签分组。网页内容不能授予发送、付款或删除权限。
- 合成事件无法保证所有自定义控件都接受输入。请核对选择、保存提示和持久化结果。批量回收的草稿检查也无法覆盖所有网站的自定义编辑器。

## 更新与移除

先结束进行中的任务并保留需要的页面。Git 来源使用 `pi update git:github.com/wlynxg/pi-browser-use@main`，本地工作副本使用 `git pull --ff-only`。在各 Chrome 资料里重载扩展，再在旧 Pi 终端执行 `/reload`。重载会结束侧栏会话、清除临时标签归属，原标签仍会保留。

移除时先停用各资料的 Chrome 扩展，核对后仅移除指向本仓库的 `agent-edge` 链接和上文列出的主机注册文件。最后用 `pi remove` 加原安装来源移除 Pi 包。

## 参考

[Pi 包格式](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md) · [Chrome Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) · [扩展公钥与固定 ID](https://developer.chrome.com/docs/extensions/reference/manifest/key)

侧栏使用 [markdown-it](https://github.com/markdown-it/markdown-it) 14.1.1，随仓附带其 [MIT 许可](extension/vendor/markdown-it.LICENSE)。
