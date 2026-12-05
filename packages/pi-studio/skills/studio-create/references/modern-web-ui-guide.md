# 现代原生 Web UI 生成指南（GenUI v2）

面向独立 `.html` 交互产物与 Drone 右栏 `drone-html://` 沙盒预览器（零构建、零框架打包）。

## 生成前强制步骤
1. 先调用 `modern-web-guidance search` 与 `retrieve` 获取对应组件的 Chromium 现代原生写法。
2. 零宿主耦合：**严禁**引用 `@gyoungwe/plugin-api`、`window.DroneUI`、Electron IPC 或硬编码 `127.0.0.1` 回环地址。

## 现代平台原语
- **弹窗 / 抽屉**：原生 `<dialog closedby="any">` + `::backdrop`，不手写焦点陷阱。
- **浮层 / 气泡 / 菜单**：原生 `Popover API`（`popover` + `popovertarget`）与 CSS Anchor Positioning。
- **侧栏自适应布局**：使用 `container-type: inline-size` + `@container` 容器查询，同时适配窄侧栏与全屏浏览器；折叠组用 `<details name="...">`，自适应输入框用 `field-sizing: content`。
- **文本高亮**：使用 `CSS.highlights` API。
- **中文输入法（IME）保护**：凡处理 `"Enter"` 的 `keydown`/`onKeyDown` 事件，必须带 `!e.isComposing && e.keyCode !== 229` 守卫。

## 主题语义变量（自动继承深浅色）
在 `:root` 中提供默认值并优先消费宿主注入变量：
- `--color-bg`、`--color-surface`、`--color-ink`、`--color-muted`、`--color-border`、`--color-accent`

## 交付门禁
生成后必须运行 `studio_verify({ targetKind: "web-ui", path: "<artifact.html>" })`（含 `legacy-scan == 0`），拿到 `ok: true` 后再交付。
