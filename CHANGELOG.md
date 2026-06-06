# Changelog

## 1.0.0 (2026-06-06)

- 首次发布
- 5 个 MCP 工具：analyze_project、get_module_detail、analyze_dependency、find_dead_code、analyze_styles
- 支持 Vue 2/3、React、Next.js、Nuxt、uni-app
- 双模式分析：正则（快速） / AST（精确）
- 双级内存缓存（文件级 + 项目级）
- 集成 Knip 死代码检测
- CSS 样式分析（css-tree AST + 降级正则）
- 依赖关系图 + 循环依赖检测 + 孤立文件识别
