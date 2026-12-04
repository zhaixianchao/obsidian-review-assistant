# Review Assistant for Obsidian

为 Obsidian 笔记提供类似 Word 的**批注**与**修订跟踪**。修订和批注数据独立于 Markdown 正文保存，不会在笔记中插入标记字符。

## 功能

- 跟踪新增与删除，支持接受、拒绝单条或全部修订
- 新建、追加、解决和删除批注
- 光标位于修订附近或修订内时即可执行追加，无需额外选中文本
- 支持一次修订关联多个位置
- 按笔记分片存储审阅数据，启动时按需加载
- 笔记改名或跨目录移动后保留审阅数据
- 兼容旧版单文件审阅数据的自动迁移

## 环境要求

- Obsidian `1.4.0` 或更高版本
- 构建和测试需要 Node.js `20` 或更高版本

## 安装

将以下文件放入 vault 的插件目录：

```text
<vault>/.obsidian/plugins/review-assistant/
├── main.js
├── manifest.json
└── styles.css
```

然后在 Obsidian 的“第三方插件”中启用 **Review Assistant**。

## 构建

项目不依赖第三方运行时包。构建脚本将 `src/core.js` 中的纯逻辑内联到 `src/plugin.js`，生成发布用的 `main.js`：

```powershell
npm run build
```

## 测试

```powershell
npm test
```

一次执行构建和完整测试：

```powershell
npm run verify
```

测试覆盖修订创建与追加、接受/拒绝、撤销、批注操作、分片迁移、持久化、笔记改名和跨目录移动等场景。

## 数据存储

审阅数据位于插件目录，而不是笔记目录：

```text
<vault>/.obsidian/plugins/review-assistant/
├── data.json                         # 设置与轻量索引
└── reviews/
    └── <vault-relative-note-path>.json
```

- `data.json` 只保存插件设置，以及每篇笔记的修订/批注数量和修订编号计数，不保存完整审阅内容。
- 每篇笔记有独立的审阅分片。只有打开或发生审阅操作的笔记才会加载完整数据。
- 写入采用临时操作的串行队列和回读校验，避免自动保存、改名、移动等事件互相覆盖。
- 旧版把完整审阅内容放在 `data.json` 的安装会在首次加载时迁移；迁移成功前不会覆盖旧数据，并保留带时间戳的备份。

Markdown 文件本身不包含审阅数据。同步或备份 vault 时，应同时包含 `.obsidian/plugins/review-assistant/`。

### 笔记改名和移动

插件监听 Obsidian 的 `rename` 事件，并将对应审阅分片和索引从旧路径迁移到新路径。同一笔记无论改名还是跨目录移动，审阅数据都会跟随。若迁移失败，旧分片会保留，便于恢复或重试。

## 开发结构

```text
src/core.js         纯逻辑：定位、合并、解析、接受/拒绝编辑
src/plugin.js       Obsidian、CodeMirror 与界面集成
tests/core.test.js  核心逻辑测试
tests/integration.test.js  插件集成测试
build.js            生成 main.js
```

`main.js` 是构建产物。修改实现时应编辑 `src/`，然后重新运行构建，不要直接修改 `main.js`。

## 安全与隐私

审阅数据可能包含笔记内容和批注，默认不应提交到版本库。本仓库的 `.gitignore` 已排除运行时数据、本地测试 vault、部署备份和诊断脚本。

## 许可证

尚未指定开源许可证。未经作者许可，不自动授予复制、修改或分发权利。
