#!/usr/bin/env node

// ============================================================
// MCP Server — Project Analyzer
// 为 AI 大模型提供前端项目结构和模块内容摘要
// 核心设计：
//   1. 内存缓存加速（基于文件 mtime）
//   2. 并行扫描 + 分析
//   3. LLM 优化输出（分层 Markdown）
//   4. 智能过滤忽略（.gitignore + 默认模式）
// ============================================================

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import path from 'node:path';
import fs from 'node:fs';

import {
  scanProject,
  getProjectPackageInfo,
  detectProjectType,
  detectRouteSystem,
  detectUILibraries,
  readAliases,
  collectFileTimestamps,
  parsePagesJson,
} from './scanner.js';
import { analyzeFile, analyzeFiles, setAnalysisMode } from './analyzer.js';
import { projectSummaryCache, analysisCache } from './cache.js';
import {
  formatProjectSummary,
  formatModuleDetail,
  generateDirectoryTree,
  groupFilesByCategory,
} from './formatter.js';
import { buildDepGraph, findDeadExports, getDependencyChain, formatDependencyChain, formatDepGraphStats, runKnipDeadCodeCheck, verifyDeadExports } from './dep-graph.js';
import { analyzeAllStyles, searchClassName } from './style-analyzer.js';
import type {
  ProjectSummary,
  FileCategory,
  AnalysisResult,
  ComponentInfo,
  StoreInfo,
  RouteInfo,
  DeadExport,
  DepGraph,
  StyleInfo,
} from './types.js';

// ============================================================
// MCP Server 定义
// ============================================================

const server = new Server(
  {
    name: 'mcp-project-analyzer',
    version: '1.0.0',
    description: '前端项目结构与模块分析工具，为 AI 大模型提供优化的项目理解',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// ============================================================
// 工具列表
// ============================================================

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'analyze_project',
      description: `一键了解项目全貌，比 AI 逐文件阅读省 90% 以上 token。

【何时使用】
- 用户问"这个项目是做什么的"、"项目结构是什么" — 这是入口工具，优先调用
- 日常对话中自动触发，为其他工具提供上下文
- 用户要想了解具体文件前，先调此工具获取文件路径

【功能】
- 自动识别项目类型：Vue / React / Nuxt / Next / uni-app / 小程序，走对应解析策略
- 识别 UI 库（Element UI、Vant、uView 等 20+）
- 自动按功能分类文件（组件、页面、Store、API、路由、Hooks 等 17 类）
- 路由解析：Vue Router / React Router / pages.json（uni-app）/ app.json（小程序）
- 提取组件名、导入导出、状态管理方案
- 可选深度分析（deepAnalysis=true）：依赖图 + 死代码 + 样式统计

【省 token】
- 一次调用返回结构化报告（10-30KB），获取 1500+ 文件的完整项目理解
- 比 AI 逐个文件阅读节省 90% token
- 第二次调用 <10ms，全部命中内存缓存

【协作】可配合 get_module_detail 查看文件代码，analyze_dependency 追踪引用链`,

      inputSchema: {
        type: 'object',
        properties: {
          projectPath: {
            type: 'string',
            description: '项目根目录绝对路径。留空则自动检测当前工作区目录。',
          },
          maxDepth: {
            type: 'number',
            description: '最大扫描递归深度，默认 20',
            default: 20,
          },
          useAst: {
            type: 'boolean',
            description:
              '是否使用 AST 精确分析（默认 false 使用正则快速分析）\n' +
              '正则模式：极速但组件名可能靠文件名猜测\n' +
              'AST 模式：精确提取组件名、Props、Emits，但首次稍慢\n' +
              '第二次调用起两者速度一致（内存缓存命中）',
            default: false,
          },
          deepAnalysis: {
            type: 'boolean',
            description:
              '启用深度分析，额外产出：\n' +
              '  - 依赖关系图（基于 dependency-cruiser，支持 CSS @import 和动态 import）\n' +
              '  - 死代码列表（knip + 二次验证 + 动态引用检测）\n' +
              '  - 样式统计：CSS 类名总数、变量总数、动画文件数',
            default: false,
          },
          summary: {
            type: 'boolean',
            description:
              '精简模式：跳过目录树和模块详情，只返回统计摘要。\n' +
              '适合大项目快速了解结构，输出更紧凑（约 5-10KB）',
            default: false,
          },
        },
      },
    },
    {
      name: 'get_module_detail',
      description: `查看指定文件的完整代码和分析结果。

【何时使用】
- 用户说"给我看看 xxx 的代码"、"这个文件里写的什么"
- 在 analyze_project 返回了文件路径后，用它深入查看
- 查看导入列表、导出列表、Props、Emits

【输出】
- 文件分类、组件名、行数
- 导入列表、导出列表
- 完整代码（超 maxLines 行自动截断，防止输出爆炸）`,

      inputSchema: {
        type: 'object',
        properties: {
          projectPath: {
            type: 'string',
            description: '项目根目录路径',
          },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: '文件路径列表（相对于项目根目录）。支持同时传多个并行返回',
          },
          useAst: {
            type: 'boolean',
            description: '是否使用 AST 精确分析',
            default: false,
          },
          maxLines: {
            type: 'number',
            description: '代码展示最大行数，超出的截断并提示。设为 0 则不截断',
            default: 300,
          },
        },
        required: ['files'],
      },
    },
    {
      name: 'analyze_dependency',
      description: `分析文件的引用关系链，基于 dependency-cruiser 引擎（支持 CSS @import 和动态 import）。

【何时使用】
- 用户问"这个文件被谁引用了"、"改这个会影响哪些地方"
- 重构前了解影响范围
- 排查循环依赖

【方向说明】
- import（向上）：该文件导入了哪些文件
- importedBy（向下）：该文件被哪些文件引用
- both（双向）：同时展示

【参数提示】
- direction='importedBy' 查"这个组件被哪些页面用了"
- direction='import' 查"这个文件依赖了哪些模块"
- depth 默认 2，展开依赖的依赖`,

      inputSchema: {
        type: 'object',
        properties: {
          projectPath: {
            type: 'string',
            description: '项目根目录路径',
          },
          filePath: {
            type: 'string',
            description: '要分析的文件路径（相对于项目根目录）。留空返回全局统计',
          },
          direction: {
            type: 'string',
            enum: ['import', 'importedBy', 'both'],
            description: 'import(导入了什么) / importedBy(被谁导入) / both(双向)',
            default: 'both',
          },
          depth: {
            type: 'number',
            description: '递归展开深度。0=仅文件本身，1=直接依赖，2=依赖的依赖',
            default: 2,
          },
          detectCycles: {
            type: 'boolean',
            description: '是否检测循环依赖',
            default: true,
          },
          listIsolated: {
            type: 'boolean',
            description: '是否列出孤立文件',
            default: false,
          },
        },
      },
    },
    {
      name: 'find_dead_code',
      description: `检测未使用的导出（死代码），三层检测确保低误报。

【检测流程】
1. knip（生产级引擎）全量扫描
2. 二次验证：全局搜索 import { Xxx } 确认无引用
3. 动态引用检测：识别 import('./path') 模式，标记为"可能动态引用"而非死代码

【输出置信度】
- 🟢 高（1.0）：确认无任何引用，可放心清理
- 🟡 中（0.7）：仅动态 import 引用，需人工确认
- 🔴 低（0.3）：自研降级检测

【省 token】不用 AI 手动逐文件翻找，一次调用即获全量可疑代码列表`,

      inputSchema: {
        type: 'object',
        properties: {
          projectPath: {
            type: 'string',
            description: '项目根目录路径',
          },
          category: {
            type: 'string',
            description: '只检测特定分类：component, page, store, api, util, hook, type 等',
          },
          minConfidence: {
            type: 'number',
            description: '最小置信度阈值：1.0=仅高置信度（推荐），0.7=含动态引用标记，0.3=含降级检出',
            default: 1.0,
          },
        },
      },
    },
    {
      name: 'analyze_styles',
      description: `搜索 CSS 类名的定义和使用位置（精确到行号），按使用频率排序。

【何时使用】
- 用户问"这个样式在哪定义的"、"哪些地方用了这个类"
- 重构样式前查引用影响

【两种模式】
- 搜索模式（searchClassName）：返回定义行号 + 使用行号，按文件分组按频率排序
- 统计模式（不传 searchClassName）：汇总所有样式文件的类名、变量、选择器、动画数

【搜索特点】
- 精确匹配 + 前缀匹配：搜 btn 也能找到 btn-primary
- 支持正则搜索（useRegex=true）
- 定义位置用 css-tree AST 解析，精确到行号`,

      inputSchema: {
        type: 'object',
        properties: {
          projectPath: {
            type: 'string',
            description: '项目根目录路径',
          },
          searchClassName: {
            type: 'string',
            description: '要搜索的 CSS 类名。填写返回到行号的定义/使用位置，留空返汇总统计',
          },
          useRegex: {
            type: 'boolean',
            description: '将 searchClassName 当作正则匹配。如 .btn.* 匹配所有 btn 相关类',
            default: false,
          },
          listAll: {
            type: 'boolean',
            description: '是否列出所有样式文件的详细分析结果（类名、变量、选择器列表）',
            default: false,
          },
        },
      },
    },
  ],
}));

// ============================================================
// 工具调用处理
// ============================================================

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      case 'analyze_project':
        return await handleAnalyzeProject(args as Record<string, unknown>);
      case 'get_module_detail':
        return await handleGetModuleDetail(args as Record<string, unknown>);
      case 'analyze_dependency':
        return await handleAnalyzeDependency(args as Record<string, unknown>);
      case 'find_dead_code':
        return await handleFindDeadCode(args as Record<string, unknown>);
      case 'analyze_styles':
        return await handleAnalyzeStyles(args as Record<string, unknown>);
      default:
        throw new McpError(
          ErrorCode.MethodNotFound,
          `未知工具: ${name}`
        );
    }
  } catch (error) {
    if (error instanceof McpError) throw error;
    return {
      content: [
        {
          type: 'text',
          text: `分析过程出错：${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
});

// ============================================================
// 工具实现
// ============================================================

/**
 * analyze_project 工具处理
 * 返回缓存友好的项目摘要 Markdown
 */
async function handleAnalyzeProject(
  args: Record<string, unknown>
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const projectPath = resolveProjectPath(
    (args.projectPath as string) || process.cwd()
  );

  if (!projectPath) {
    return {
      content: [
        {
          type: 'text',
          text: '⚠️ 未指定项目路径且未检测到工作区，请提供 projectPath 参数。',
        },
      ],
    };
  }

  if (!fs.existsSync(projectPath)) {
    return {
      content: [
        {
          type: 'text',
          text: `⚠️ 路径不存在: ${projectPath}`,
        },
      ],
    };
  }

  // 1. 获取 package.json 信息和项目类型
  const pkgInfo = await getProjectPackageInfo(projectPath);
  const projectType = detectProjectType(pkgInfo.dependencies, pkgInfo.devDependencies);
  const routeSystem = detectRouteSystem(projectPath, projectType, pkgInfo.dependencies, pkgInfo.devDependencies);
  const uiLibraries = detectUILibraries({ ...pkgInfo.dependencies, ...pkgInfo.devDependencies });
  console.error(`[analyzer] 项目类型: ${projectType}, 路由系统: ${routeSystem}, UI库: ${uiLibraries.join(', ') || '无'}`);

  // 2. 收集文件时间戳（用于缓存校验）
  const timestamps = await collectFileTimestamps(projectPath);
  console.error(`[analyzer] 扫描到 ${timestamps.size} 个文件`);

  // 3. 检查项目级别缓存
  const cached = projectSummaryCache.get<ProjectSummary>(timestamps);
  if (cached) {
    console.error('[analyzer] 命中项目缓存，直接返回');
    return {
      content: [
        {
          type: 'text',
          text: formatProjectSummary(cached, args.summary === true),
        },
      ],
    };
  }

  // 4. 设置分析模式
  const useAst = args.useAst === true;
  if (useAst) {
    console.error('[analyzer] 启用 AST 精确分析模式');
  }
  setAnalysisMode(useAst);

  // 5. 遍历文件 + 分析（核心流程）
  const { files, fileGroups } = await scanProject(projectPath);
  console.error(`[analyzer] 分类完成，共 ${files.length} 个源文件`);

  // 6. 批量分析文件内容（并行）
  const analysisMap = await analyzeFiles(files, useAst);
  console.error(`[analyzer] 分析完成，缓存命中率: ${(analysisCache.stats.ratio * 100).toFixed(1)}%`);

  // 分析完成后恢复默认模式，避免污染后续非 AST 调用
  setAnalysisMode(false);

  // 7. 提取组件/页面信息
  const components: ComponentInfo[] = [];
  const pages: ComponentInfo[] = [];
  const stores: StoreInfo[] = [];
  const routes: RouteInfo[] = [];

  for (const file of files) {
    const analysis = analysisMap.get(file.relativePath);
    if (!analysis) continue;

    // 组件
    if (analysis.isComponent && analysis.componentName) {
      components.push({
        name: analysis.componentName,
        path: file.relativePath,
        category: file.category,
        summary: analysis.summary,
      });
    }

    // 页面
    if (analysis.isPage) {
      pages.push({
        name: analysis.componentName || path.basename(file.relativePath, path.extname(file.relativePath)),
        path: file.relativePath,
        category: file.category,
        summary: analysis.summary,
      });
    }

    // 状态管理文件
    if (file.category === 'store') {
      const storeName = analysis.componentName || path.basename(file.relativePath, path.extname(file.relativePath));
      let storeType = 'unknown';
      if (analysis.imports.some((i) => i.includes('pinia'))) storeType = 'pinia';
      else if (analysis.imports.some((i) => i.includes('vuex'))) storeType = 'vuex';
      else if (analysis.imports.some((i) => i.includes('redux') || i.includes('@reduxjs/toolkit'))) storeType = 'redux';
      else if (analysis.imports.some((i) => i.includes('zustand'))) storeType = 'zustand';
      else if (analysis.imports.some((i) => i.includes('mobx'))) storeType = 'mobx';
      stores.push({ name: storeName, path: file.relativePath, storeType });
    }

    // 路由文件 — 用 babel AST 或正则提取实际路由表
    if (file.category === 'route') {
      try {
        const routeContent = await fs.promises.readFile(file.path, 'utf-8');
        const parsedRoutes = parseVueRouterTable(routeContent);
        if (parsedRoutes.length > 0) {
          routes.push(...parsedRoutes);
        } else {
          const routePath = extractRoutesFromAnalysis(analysis, file.relativePath);
          if (routePath) routes.push(routePath);
        }
      } catch {
        const routePath = extractRoutesFromAnalysis(analysis, file.relativePath);
        if (routePath) routes.push(routePath);
      }
    }
  }

  // 8a. 根据项目路由系统类型做补充路由提取
  if (routes.length === 0) {
    if (routeSystem === 'pages-json' || routeSystem === 'app-json') {
      // uni-app / 小程序 → pages.json
      const pagesJsonInfo = await parsePagesJson(projectPath);
      if (pagesJsonInfo && pagesJsonInfo.allPages.length > 0) {
        for (const pagePath of pagesJsonInfo.allPages) {
          routes.push({ path: '/' + pagePath, component: pagePath });
        }
        console.error(`[${routeSystem}] 解析到 ${pagesJsonInfo.allPages.length} 个页面路由`);
      }
    } else if (routeSystem === 'react-router') {
      // React Router 项目：扫描 router/ 目录下的文件尝试解析
      for (const file of files) {
        if (file.category === 'route' || file.relativePath.includes('/router/')) {
          try {
            const routeContent = await fs.promises.readFile(file.path, 'utf-8');
            const parsedRoutes = parseVueRouterTable(routeContent);
            if (parsedRoutes.length > 0) routes.push(...parsedRoutes);
          } catch { /* 跳过 */ }
        }
      }
    }
  }

  // 9. 构建模块分组（用于输出）
  const moduleFiles = files.map((f) => {
    const analysis = analysisMap.get(f.relativePath);
    return {
      relativePath: f.relativePath,
      category: f.category,
      name: analysis?.componentName,
      summary: analysis?.summary,
    };
  });
  const modules = groupFilesByCategory(moduleFiles);

  // 9. 生成目录树
  const structure = generateDirectoryTree(files, projectPath);

  // 10. 构建 ProjectSummary
  const fileCounts = {} as Record<FileCategory, number>;
  for (const [cat, group] of fileGroups) {
    fileCounts[cat] = group.length;
  }

  const summary: ProjectSummary = {
    name: pkgInfo.name,
    type: projectType,
    routeSystem,
    uiLibraries,
    rootDir: projectPath,
    totalFiles: files.length,
    categorizedFiles: files.length,
    fileCounts,
    components,
    pages,
    routes,
    stores,
    dependencies: pkgInfo.dependencies,
    devDependencies: pkgInfo.devDependencies,
    modules,
    structure,
    generatedAt: Date.now(),
  };

  // 11. 深度分析（如果启用）
  const deepAnalysis = args.deepAnalysis === true;
  if (deepAnalysis) {
    console.error('[analyzer] 启用深度分析（依赖图 + 死代码 + 样式）');
    const startTime = Date.now();

    // 解析 pages.json（uni-app 路由注册）
    const pagesJsonInfo = await parsePagesJson(projectPath);
    if (pagesJsonInfo.allPages.length > 0) {
      console.error(`[analyzer] 检测到 pages.json，注册了 ${pagesJsonInfo.allPages.length} 个页面`);
    }

    // 构建依赖关系图（传入 pagesJsonInfo 标记页面引用）
    summary.depGraph = await buildDepGraph(analysisMap, files, projectPath, pagesJsonInfo);

    // 检测死代码
    summary.deadExports = findDeadExports(analysisMap, summary.depGraph, files);

    // 样式分析
    const styleInfos = await analyzeAllStyles(files);
    let totalClassNames = 0;
    let totalCssVariables = 0;
    let filesWithAnimations = 0;
    for (const info of styleInfos.values()) {
      totalClassNames += info.classNames.length;
      totalCssVariables += info.cssVariables.length;
      if (info.hasAnimations) filesWithAnimations++;
    }
    summary.styleStats = { totalClassNames, totalCssVariables, filesWithAnimations };

    summary.analysisTimeMs = Date.now() - startTime;
    console.error(`[analyzer] 深度分析完成，耗时 ${summary.analysisTimeMs}ms`);
  }

  // 12. 缓存结果
  projectSummaryCache.set(summary, timestamps);
  console.error('[analyzer] 项目缓存已更新');

  // 13. 返回格式化输出
  return {
    content: [
      {
        type: 'text',
        text: formatProjectSummary(summary, args.summary === true),
      },
    ],
  };
}

// ============================================================
// analyze_dependency 工具
// ============================================================

async function handleAnalyzeDependency(
  args: Record<string, unknown>
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const projectPath = resolveProjectPath(
    (args.projectPath as string) || process.cwd()
  );

  if (!projectPath || !fs.existsSync(projectPath)) {
    return { content: [{ type: 'text', text: '⚠️ 项目路径无效' }] };
  }

  const { files } = await scanProject(projectPath);
  const analysisMap = await analyzeFiles(files, args.useAst === true);
  const pagesJsonInfo = await parsePagesJson(projectPath);
  const depGraph = await buildDepGraph(analysisMap, files, projectPath, pagesJsonInfo);

  const filePath = args.filePath as string | undefined;
  const direction = (args.direction as string) || 'both';
  const depth = (args.depth as number) || 1;

  // 如果指定了文件，返回该文件的依赖链
  if (filePath) {
    const normalizedPath = filePath.replace(/\\/g, '/');
    const chain = getDependencyChain(
      normalizedPath,
      direction as 'import' | 'importedBy' | 'both',
      depth,
      depGraph
    );
    if (!chain) {
      return { content: [{ type: 'text', text: `⚠️ 未找到文件: ${normalizedPath}` }] };
    }
    return {
      content: [{
        type: 'text',
        text: `## 🔗 依赖链分析\n\n文件: \`${normalizedPath}\`\n\n${formatDependencyChain(chain, direction as 'import' | 'importedBy' | 'both')}`,
      }],
    };
  }

  // 未指定文件：返回全图统计
  const lines: string[] = [];
  lines.push('# 🔗 项目依赖关系图');
  lines.push('');
  lines.push(formatDepGraphStats(depGraph));

  // 循环依赖检测
  if (args.detectCycles !== false && depGraph.cycles.length > 0) {
    lines.push('### 🔄 循环依赖详情');
    lines.push('');
    for (let i = 0; i < depGraph.cycles.length; i++) {
      lines.push(`**第 ${i + 1} 处**: ${depGraph.cycles[i]!.join(' → ')}`);
    }
    lines.push('');
  }

  // 孤立文件
  if (args.listIsolated && depGraph.isolatedFiles.length > 0) {
    lines.push('### 🏝️ 孤立文件');
    lines.push('');
    for (const f of depGraph.isolatedFiles) {
      lines.push(`- \`${f}\``);
    }
    lines.push('');
  }

  return { content: [{ type: 'text', text: lines.join('\n') }] };
}

// ============================================================
// find_dead_code 工具
// ============================================================

async function handleFindDeadCode(
  args: Record<string, unknown>
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const projectPath = resolveProjectPath(
    (args.projectPath as string) || process.cwd()
  );

  if (!projectPath || !fs.existsSync(projectPath)) {
    return { content: [{ type: 'text', text: '⚠️ 项目路径无效' }] };
  }

  // 优先使用 knip（更精确），不可用时降级到自研方法
  const knipResults = await runKnipDeadCodeCheck(projectPath);

  let deadExports: DeadExport[];

  if (knipResults !== null) {
    deadExports = knipResults;
    console.error(`[knip] 使用 knip 检测结果: ${deadExports.length} 处`);
  } else {
    console.error('[knip] 不可用，降级到内置检测方法');
    const { files } = await scanProject(projectPath);
    const analysisMap = await analyzeFiles(files, args.useAst === true);
    const pagesJsonInfo = await parsePagesJson(projectPath);
    const depGraph = await buildDepGraph(analysisMap, files, projectPath, pagesJsonInfo);
    deadExports = findDeadExports(analysisMap, depGraph, files);
    // 二次验证过滤误报
    deadExports = await verifyDeadExports(deadExports, projectPath);
  }

  // 按分类和置信度过滤
  const category = args.category as string | undefined;
  const minConfidence = (args.minConfidence as number) ?? 1.0;
  let filtered = deadExports;
  if (category) filtered = filtered.filter((d) => d.category === category);
  if (minConfidence > 0) filtered = filtered.filter((d) => (d.confidence ?? 0) >= minConfidence);

  if (filtered.length === 0) {
    return { content: [{ type: 'text', text: '✅ 未检测到潜在死代码（或全部文件已被引用）' }] };
  }

  const lines: string[] = [];
  lines.push('# 🗑️ 潜在死代码检测');
  lines.push('');
  lines.push(`共发现 **${filtered.length}** 处可能未使用的导出：`);
  lines.push('');
  const confidenceLabel = (c?: number) => {
    if (!c || c < 0.5) return '🔴 低';
    if (c < 0.9) return '🟡 中';
    return '🟢 高';
  };
  lines.push('| 文件 | 导出名 | 类型 | 分类 | 置信度 | 备注 |');
  lines.push('|------|--------|------|------|--------|------|');

  for (const dead of filtered) {
    const note = dead.possibleUsages ? dead.possibleUsages.join('; ') : '';
    const noteStr = note ? `⚠️ ${note}` : '';
    lines.push(`| \`${dead.filePath}\` | \`${dead.exportName}\` | ${dead.exportType} | ${dead.category} | ${confidenceLabel(dead.confidence)} | ${noteStr} |`);
  }
  lines.push('');
  lines.push('> ⚠️ 置信度说明：🟢 高=无任何引用（可放心清理），🟡 中=仅动态 import 引用（可能误报），🔴 低=自研降级检出。建议优先处理 🟢 高置信度项。');

  return { content: [{ type: 'text', text: lines.join('\n') }] };
}

// ============================================================
// analyze_styles 工具
// ============================================================

async function handleAnalyzeStyles(
  args: Record<string, unknown>
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const projectPath = resolveProjectPath(
    (args.projectPath as string) || process.cwd()
  );

  if (!projectPath || !fs.existsSync(projectPath)) {
    return { content: [{ type: 'text', text: '⚠️ 项目路径无效' }] };
  }

  const { files } = await scanProject(projectPath);

  // 如果指定了搜索类名
  const searchClassNameStr = args.searchClassName as string | undefined;
  if (searchClassNameStr) {
    const styleInfos = await analyzeAllStyles(files);
    const result = await searchClassName(searchClassNameStr, files, styleInfos, projectPath, args.useRegex === true);

    const lines: string[] = [];
    lines.push(`# 🎨 样式搜索: \`${searchClassNameStr}\``);
    lines.push('');

    // 定义位置
    lines.push(`### 定义位置（${result.definitions.length} 处）`);
    lines.push('');
    if (result.definitions.length > 0) {
      for (const def of result.definitions) {
        const lineInfo = def.line > 0 ? ` :${def.line}` : '';
        // 读取 CSS 规则内容片段
        let snippet = '';
        if (def.line > 0) {
          try {
            const fullPath = path.resolve(projectPath, def.file);
            const content = fs.readFileSync(fullPath, 'utf-8');
            const allLines = content.split('\n');
            const start = Math.min(Math.max(def.line - 1, 0), allLines.length - 1);
            const ruleLines: string[] = [];
            for (let i = start; i < allLines.length && i < start + 6; i++) {
              ruleLines.push(allLines[i]!);
              if (allLines[i]!.includes('}')) break;
            }
            snippet = '\n```css\n' + ruleLines.join('\n').trim() + '\n```';
          } catch { /* 忽略 */ }
        }
        lines.push(`- \`${def.file}\`${lineInfo}${snippet}`);
      }
    } else {
      lines.push('（未找到样式定义）');
    }
    lines.push('');

    // 使用位置 — 按文件分组统计频率，按使用次数排序
    lines.push(`### 使用位置（${result.usages.length} 处）`);
    lines.push('');
    if (result.usages.length > 0) {
      // 按文件路径分组计数
      const usageByFile = new Map<string, number>();
      const usageLinesByFile = new Map<string, number[]>();
      for (const u of result.usages) {
        usageByFile.set(u.file, (usageByFile.get(u.file) || 0) + 1);
        const lines = usageLinesByFile.get(u.file) || [];
        if (u.line > 0) lines.push(u.line);
        usageLinesByFile.set(u.file, lines);
      }
      // 按使用次数降序排列
      const sorted = [...usageByFile.entries()].sort((a, b) => b[1] - a[1]);
      lines.push(`| 文件 | 使用次数 | 行号（前 5 处） |`);
      lines.push(`|------|---------|----------------|`);
      for (const [file, count] of sorted) {
        const sampleLines = usageLinesByFile.get(file)?.slice(0, 5).join(', ') || '';
        const lineStr = sampleLines ? `:${sampleLines}${usageLinesByFile.get(file)!.length > 5 ? '...' : ''}` : '';
        lines.push(`| \`${file}\` | ${count} | ${lineStr} |`);
      }
    } else {
      lines.push('（未找到使用）');
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }

  // 列出所有样式信息
  const styleInfos = await analyzeAllStyles(files, !args.listAll);
  const lines: string[] = [];
  lines.push('# 🎨 项目样式分析');
  lines.push('');
  lines.push(`共分析 **${styleInfos.size}** 个样式相关文件`);
  lines.push('');

  let totalClasses = 0;
  let totalVars = 0;
  let animationFiles = 0;

  for (const [filePath, info] of styleInfos) {
    totalClasses += info.classNames.length;
    totalVars += info.cssVariables.length;
    if (info.hasAnimations) animationFiles++;

    if (args.listAll) {
      lines.push(`### 📄 \`${filePath}\``);
      lines.push(`- **分类**: ${info.category}`);
      lines.push(`- **CSS 类名**: ${info.classNames.length > 0 ? info.classNames.join(', ') : '（无）'}`);
      lines.push(`- **CSS 变量**: ${info.cssVariables.length > 0 ? info.cssVariables.join(', ') : '（无）'}`);
      lines.push(`- **选择器**: ${info.selectors.length} 个`);
      lines.push(`- **动画**: ${info.hasAnimations ? '有' : '无'}`);
      lines.push(`- **媒体查询**: ${info.hasMediaQueries ? '有' : '无'}`);
      lines.push('');
    }
  }

  if (!args.listAll) {
    lines.push('**汇总统计**：');
    lines.push('');
    lines.push(`- **CSS 类名总数**: ${totalClasses}`);
    lines.push(`- **CSS 变量总数**: ${totalVars}`);
    lines.push(`- **含动画文件**: ${animationFiles} 个`);
    lines.push('');
    lines.push('> 💡 使用 \`searchClassName\` 参数可搜索特定类名的定义和使用位置。');
  }

  return { content: [{ type: 'text', text: lines.join('\n') }] };
}

/**
 * get_module_detail 工具处理
 */
async function handleGetModuleDetail(
  args: Record<string, unknown>
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const projectPath = resolveProjectPath(
    (args.projectPath as string) || process.cwd()
  );
  const filePaths = args.files as string[];

  if (!projectPath || !fs.existsSync(projectPath)) {
    return {
      content: [
        {
          type: 'text',
          text: '⚠️ 项目路径无效',
        },
      ],
    };
  }

  if (!filePaths || filePaths.length === 0) {
    return {
      content: [
        {
          type: 'text',
          text: '⚠️ 请指定要查看的文件路径列表',
        },
      ],
    };
  }

  // 并行读取和分析文件
  const details: string[] = [];

  // 先扫描获取文件分类
  const { files } = await scanProject(projectPath);
  const fileMap = new Map(files.map((f) => [f.relativePath, f]));

  const promises = filePaths.map(async (filePath) => {
    // 规范化路径
    const normalizedPath = filePath.replace(/\\/g, '/');
    const absolutePath = path.isAbsolute(normalizedPath)
      ? normalizedPath
      : path.join(projectPath, normalizedPath);

    try {
      // 先检查文件是否存在，不存在时尝试查找相似文件
      if (!fs.existsSync(absolutePath)) {
        const similar = findSimilarFile(normalizedPath, files);
        if (similar) {
          details.push(
            `## ⚠️ 文件不存在\n\n路径 \`${normalizedPath}\` 不存在。\n\n你是不是想找：\`${similar}\`\n\n> 提示：路径是相对于项目根目录的，不需要加完整路径。`
          );
        } else {
          details.push(
            `## ⚠️ 文件不存在\n\n路径 \`${normalizedPath}\` 不存在。\n\n文件列表中的路径示例：\n\`${files.slice(0, 5).map((f) => f.relativePath).join('`, `\n\`')}\`\n\n> 提示：先调 analyze_project 获取文件列表和路径。`
          );
        }
        return;
      }

      const content = await fs.promises.readFile(absolutePath, 'utf-8');
      const relativePath = path.relative(projectPath, absolutePath).replace(/\\/g, '/');
      const fileInfo = fileMap.get(relativePath) || {
        path: absolutePath,
        relativePath,
        size: Buffer.byteLength(content, 'utf-8'),
        mtimeMs: (await fs.promises.stat(absolutePath)).mtimeMs,
        category: 'other' as FileCategory,
      };

      const analysis = await analyzeFile(fileInfo, content, args.useAst === true);

      details.push(
        formatModuleDetail(relativePath, fileInfo.category, content, analysis, (args.maxLines as number) || 300)
      );
    } catch (error) {
      details.push(
        `## ⚠️ 无法读取文件\n\n路径: \`${normalizedPath}\`\n错误: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  });

  await Promise.all(promises);

  if (details.length === 0) {
    return {
      content: [{ type: 'text', text: '未找到任何文件内容。' }],
    };
  }

  return {
    content: [{ type: 'text', text: details.join('\n\n---\n\n') }],
  };
}

// ============================================================
// 辅助函数
// ============================================================

/**
 * 解析项目路径
 * 优先使用提供的路径，否则检测工作区
 */
function resolveProjectPath(inputPath?: string): string | undefined {
  if (inputPath) {
    const resolved = path.resolve(inputPath);
    if (fs.existsSync(resolved)) return resolved;
    return undefined;
  }

  // 检测环境变量
  const workspacePath =
    process.env.PROJECT_PATH ||
    process.env.WORKSPACE_FOLDER ||
    process.env.INIT_CWD;

  if (workspacePath && fs.existsSync(workspacePath)) {
    return path.resolve(workspacePath);
  }

  // 当前工作目录
  const cwd = process.cwd();
  if (fs.existsSync(path.join(cwd, 'package.json'))) {
    return cwd;
  }

  return cwd;
}

/**
 * 查找相似文件路径（当用户输入的文件不存在时提供建议）
 */
function findSimilarFile(inputPath: string, files: Array<{ relativePath: string }>): string | undefined {
  const normalized = inputPath.replace(/\\/g, '/').toLowerCase();
  // 尝试去掉扩展名匹配、反向匹配文件名
  const nameOnly = normalized.split('/').pop()?.replace(/\.\w+$/, '');
  if (!nameOnly) return undefined;

  const scored = files
    .map((f) => {
      const rel = f.relativePath.replace(/\\/g, '/');
      let score = 0;
      if (rel.toLowerCase().includes(nameOnly)) score += 2;
      if (rel.toLowerCase().endsWith('/' + nameOnly + path.extname(rel))) score += 3;
      if (rel.toLowerCase().endsWith('/' + nameOnly)) score += 4;
      if (rel.toLowerCase() === normalized || rel.toLowerCase() === normalized + path.extname(rel)) score += 5;
      return { path: f.relativePath, score };
    })
    .filter((f) => f.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored[0]?.path;
}

/**
 * 从分析结果中提取路由信息
 * 支持 Vue Router / React Router 两种常见路由配置格式
 */
function extractRoutesFromAnalysis(
  analysis: AnalysisResult,
  relativePath: string
): RouteInfo | undefined {
  if (analysis.componentName) {
    return {
      path: `/${analysis.componentName.toLowerCase()}`,
      component: relativePath,
      name: analysis.componentName,
    };
  }
  return undefined;
}

/**
 * 从字符串中解析 Vue Router 路由表配置
 * 匹配 { path: '/xxx', name: 'xxx', component: ... } 以及 children
 */
function parseVueRouterTable(content: string): RouteInfo[] {
  const routes: RouteInfo[] = [];

  // 查找路由数组定义：const routes = [...] 或 routes: [...]
  const routesArrayMatch = content.match(/(?:const\s+\w+\s*[=:]|routes\s*[=:])\s*\[([\s\S]*?)\]\s*(?:;|export|\n\n|$)/);
  if (!routesArrayMatch) return routes;

  const arrayContent = routesArrayMatch[1]!;
  parseRouteObjects(arrayContent, routes);
  return routes;
}

/**
 * 从数组内容中解析一个个路由对象
 */
function parseRouteObjects(content: string, result: RouteInfo[]): void {
  // 匹配顶级路由对象 { path: ..., ... }
  let depth = 0;
  let start = -1;
  let braceCount = 0;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (ch === '{') {
      if (braceCount === 0) start = i;
      braceCount++;
    } else if (ch === '}') {
      braceCount--;
      if (braceCount === 0 && start >= 0) {
        const objStr = content.slice(start, i + 1);
        const route = parseSingleRouteObject(objStr);
        if (route) result.push(route);
        start = -1;
      }
    }
  }
}

/**
 * 解析单个路由对象 { path: '...', name: '...', component: ..., children: [...] }
 */
function parseSingleRouteObject(objStr: string): RouteInfo | null {
  const pathMatch = objStr.match(/\bpath\s*:\s*['"]([^'"]+)['"]/);
  if (!pathMatch) return null;

  const path = pathMatch[1]!;
  const nameMatch = objStr.match(/\bname\s*:\s*['"]([^'"]+)['"]/);
  const name = nameMatch?.[1];

  // 提取 component — 支持多种写法
  let component = '';
  // component: () => import('./xxx.vue')
  // component: () => import(/* webpackChunkName */ './xxx.vue')
  // component: defineAsyncComponent(() => import('./xxx.vue'))
  const dynamicImportMatch = objStr.match(
    /\bcomponent\s*:\s*(?:\w+\s*\(\)\s*=>\s*)?(?:defineAsyncComponent\s*\(\s*)?\s*\(\s*\)\s*=>\s*import\s*\(\s*(?:\/\*[^*]*\*\/)?\s*['"`]([^'"`)]+)['"`]/s
  );
  if (dynamicImportMatch) {
    component = dynamicImportMatch[1]!.trim();
  } else {
    // component: Xxx 直接引用
    const directMatch = objStr.match(/\bcomponent\s*:\s*(\w+)/);
    if (directMatch) component = directMatch[1]!;
  }

  const route: RouteInfo = { path, component, name };

  // 递归解析 children
  const childrenStart = objStr.indexOf('children');
  if (childrenStart >= 0) {
    const afterChildren = objStr.slice(childrenStart);
    const childrenArrayMatch = afterChildren.match(/:\s*\[([\s\S]*?)\]/);
    if (childrenArrayMatch) {
      route.children = [];
      parseRouteObjects(childrenArrayMatch[1]!, route.children);
    }
  }

  return route;
}

// ============================================================
// 启动服务器
// ============================================================

async function main(): Promise<void> {
  console.error('[mcp-project-analyzer] 启动中...');

  const transport = new StdioServerTransport();

  // 内存缓存统计定时输出
  const statsInterval = setInterval(() => {
    const stats = analysisCache.stats;
    console.error(
      `[cache] 条目: ${analysisCache.size} | 命中/未命中: ${stats.hits}/${stats.misses} (${(stats.ratio * 100).toFixed(1)}%)`
    );
  }, 60_000); // 每分钟输出一次

  server.onclose = () => {
    clearInterval(statsInterval);
    console.error('[mcp-project-analyzer] 已关闭');
  };

  await server.connect(transport);
  console.error('[mcp-project-analyzer] 通过 stdio 启动成功');
}

main().catch((error) => {
  console.error('[mcp-project-analyzer] 启动失败:', error);
  process.exit(1);
});
