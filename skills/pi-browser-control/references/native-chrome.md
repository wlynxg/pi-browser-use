# macOS Chrome 原生操作参考

终端日常页面交互先用 `browser_control` 的 `assist`，无需原生切换。自定义控件先检查快照中的角色、名称、展开和选中状态。文件选择用 `handoff` 留在当前页，选好后重取快照核对文件数或预览，不主动打开系统对话框。

以下只适用于用户明确要求的单次原生例外。终端 `/browser-once foreground` 仅用于切换，`/browser-once input` 仅用于系统事件，`/browser-once debug` 仅用于独立获准的调试连接。均需在空闲终端单独输入并看到授权提示，下一轮限一次、90 秒有效。没有提示不能声称已授权；不要把“继续”附在同一条命令中。登录、MFA 和权限确认交给用户。焦点离开、用户切换标签、授权用完或目标变化立即停止，禁止自动重新激活。

## 定位页面与控件

- 复用已运行的 Chrome。AppleScript 的 `window.id` 和 `tab.id` 都用 `as text` 与目标 ID 字符串比较，本次切换时按实时列表计算 `active tab index`。将 URL 作为 `osascript` 参数传入，核对最终 Origin 和路径。任务独占标签页，操作前避免覆盖用户打开的页面或其他会话的编辑草稿。
- 用 `NSWorkspace` 找到 Chrome 主进程，再用 `AXUIElementCreateApplication(pid)` 读取焦点窗口下的 `AXWebArea` 或相关弹层。`AXIsProcessTrusted()` 可检查辅助功能权限，AppleScript 的 Automation 权限单独判断。遇到权限拒绝、无桌面会话或目标页面不符时，报告实际阻塞。
- `AXUIElementCopyAttributeValue` 仅读本次目标子树。先限定当前用户行、对话框或字段组，再匹配角色与可访问名称。控件暴露 `AXDOMIdentifier` 时可用它区分同名字段。只输出必要的控件名称、类型和获准回读的值，凭据和无关页面数据留在浏览器。
- 先核支持的动作及属性，再用 `AXUIElementPerformAction` 执行 `AXPress` 等操作，或在可写时设置 `AXValue`。若控件显示变了但表单仍未更新，重新检查焦点和草稿状态，再用正常键入、失焦等界面动作让应用处理输入。控件重渲染、弹层刷新、切换标签页后重新定位，不沿用旧元素引用。

## 自定义下拉框与保存

1. 展开下拉框后确认其确实已展开，在当前选项范围查目标全名。搜索结果数量和所选值都回读确认。遇到同名或近似选项，按页面可见的完整名称或可确认的标识区分。
2. 只有用户单独批准本次系统输入，才可使用 `CGEvent`。位置取该控件当前 `AXPosition` 和 `AXSize`。派发前在同一操作中核对前台应用、目标窗口、标签和焦点，任一不符就退出，不自动兜底或重试。
3. 保存前核目标实体和实际拟保存值。等待界面状态更新，重新打开同一实体读取持久值。未选中或状态不明时先定位差异，保存已发出时先回读，不盲目再点。需恢复临时测试配置的情况下，先确认原值，按当次授权恢复并回读。

依据见 [Apple Accessibility 模型](https://developer.apple.com/library/archive/documentation/Accessibility/Conceptual/AccessibilityMacOSX/OSXAXmodel.html)、[Apple CGEvent](https://developer.apple.com/documentation/coregraphics/cgevent)、[Chromium Accessibility](https://chromium.googlesource.com/chromium/src/+/main/docs/accessibility/overview.md)。标签页字段及 AX API 可从当前安装的 Chrome `scripting.sdef` 和 macOS SDK `AXUIElement.h` 核对。
