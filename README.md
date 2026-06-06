<div align="center">

# MCP Project Analyzer

**让 AI 大模型快速理解你前端项目的 MCP 工具**

</div>

## 为什么要用这个工具？

### 省 Token

AI 对话的每一轮都在烧 token。让 AI 自己去读 `src/` 下几百个文件来"了解项目"，一次对话就能烧掉几万 token——而且读完还不一定抓得住重点。

这个工具把整个项目的结构、模块、路由、Store、依赖关系、样式定义**浓缩成一份结构化的 Markdown 报告**，比让 AI 逐个读源文件省 **90% 以上的 token**。

### 省时间

-   **第一次**分析：~180ms（85 文件级别），扫描 + 分析 + 格式化一步到位
-   **第二次**分析：<10ms，全部命中内存缓存
-   **不用等 AI 慢慢翻文件**，一次调用拿到全貌

### 更准确

-   自动识别项目类型（Vue / React / uni-app / 小程序），走对应的解析策略
-   自动读取 `tsconfig.json` / `jsconfig.json` 中的路径别名（`@/`、`~/`），依赖分析不走偏
-   双模式分析：快速模式用正则，精确模式用 `@babel/parser` AST 解析

### 一次配好，随处可用

配置一次 MCP，在任何 AI 编辑器（CodeBuddy、Claude Desktop、Cursor、VS Code Continue）里都能用。日常对话中 AI 会自动判断何时调用，无需手动干预。

## 功能速览

| 工具 | 一句话 | 典型场景 |
|------|--------|---------|
| `analyze_project` | 项目全景扫描 | "这个项目是干什么的"、"有哪些页面" |
| `get_module_detail` | 查看文件源码 | "给我看看这个组件的代码" |
| `analyze_dependency` | 追踪引用关系 | "改这个文件会影响哪些地方" |
| `find_dead_code` | 检测未用代码 | "项目里哪些代码可以删掉" |
| `analyze_styles` | 搜索 CSS 类名 | "这个样式在哪定义的" |

## 快速开始

```bash
npm install
npm run build
# 入口文件: dist/index.js
```

### 配置到你的 MCP 客户端

在 MCP 配置的 `mcpServers` 中添加：

```json
{
  "mcpServers": {
    "project-analyzer": {
      "command": "node",
      "args": ["/你的绝对路径/mcp-project-analyzer/dist/index.js"]
    }
  }
}
```

> **不同客户端配置位置：**
>
> | 客户端 | 配置位置 |
> |--------|---------|
> | CodeBuddy | 设置 → MCP 服务器 → 添加 |
> | Claude Desktop | `claude_desktop_config.json` |
> | VS Code（Continue） | `.continuerc.json` |
> | Cursor | 设置 → Features → MCP Servers |
> | 其他 MCP 客户端 | 格式相同，文件位置参考客户端文档 |

## 工具说明

### 1. `analyze_project` — 项目全景分析

返回完整的 Markdown 报告，包含项目概览、目录树、模块汇总、路由结构、状态管理方案、核心依赖。

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `projectPath` | string | 自动检测 | 项目根目录路径 |
| `useAst` | boolean | false | AST 模式（更精确但首次稍慢） |
| `deepAnalysis` | boolean | false | 深度分析：依赖图 + 死代码 + 样式统计 |
| `summary` | boolean | false | 精简模式：跳过目录树和模块列表，只返回统计摘要 |

### 2. `get_module_detail` — 查看文件源码

查看指定文件的完整代码和分析结果（导入/导出/Props/Emits），支持可调节截断行数。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `files` | string[] | **是** | 文件路径列表（相对于项目根目录） |
| `useAst` | boolean | false | AST 模式 |
| `maxLines` | number | 300 | 最大展示行数，超出的截断。设为 0 则不截断 |

### 3. `analyze_dependency` — 依赖关系追踪

查文件引用了谁、被谁引用，支持递归展开和循环依赖检测。

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `filePath` | string | — | 要分析的文件路径（不传则返回全图统计） |
| `direction` | `import` / `importedBy` / `both` | `both` | 方向 |
| `depth` | number | 1 | 递归深度 |
| `detectCycles` | boolean | true | 检测循环依赖 |
| `listIsolated` | boolean | false | 列出孤立文件 |

### 4. `find_dead_code` — 死代码检测

检测未使用的导出。优先使用 knip 引擎，不可用时自动降级到内置检测，检测结果会二次验证过滤误报。

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `category` | string | 全部 | 按分类过滤（如 `component`、`util`） |

### 5. `analyze_styles` — 样式分析

搜索 CSS 类名的定义和使用位置（含行号按频率排序），或统计全部样式文件。

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `searchClassName` | string | — | 要搜索的 CSS 类名（返回 `文件:行号`） |
| `useRegex` | boolean | false | 将 searchClassName 当作正则匹配（如 `.btn.*`） |
| `listAll` | boolean | false | 列出所有样式文件的详细信息 |

## 性能

| 场景 | 耗时 | 说明 |
|------|------|------|
| 首次运行（正则） | ~180ms | 扫描 + 分析 + 格式化（85 个文件） |
| 第二次运行（缓存） | <10ms | 全部命中缓存 |
| 首次运行（AST） | ~600ms | 含 parser 加载 |
| 深度分析（deepAnalysis） | +200~500ms | 依赖图 + 死代码 + 样式 |
| knip 死代码检测 | ~200ms | 本地二进制，零冷启动 |

## 技术栈

| 包 | 用途 |
|------|------|
| `@modelcontextprotocol/sdk` | MCP 协议实现 |
| `@babel/parser` + `@vue/compiler-sfc` | JS/TS/Vue 的 AST 解析 |
| `css-tree` | CSS AST 解析 |
| `dependency-cruiser` | 依赖关系图（支持 CSS @import、动态 import 追踪） |
| `enhanced-resolve` | webpack 同款路径解析器（降级备用） |
| `fast-glob` | 高性能文件扫描 |
| `knip` | 生产级死代码检测 |

## 贡献

欢迎提交 PR，见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 作者

**yyl** — [850156593@qq.com](mailto:850156593@qq.com)

## License

MIT
