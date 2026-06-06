// ============================================================
// formatter.ts — LLM 友好输出格式化器
// 功能：将扫描和分析结果转换为高度结构化、易理解的文本
// 针对大模型上下文窗口优化：重要信息前置、重复信息精简
// ============================================================

import type {
  ProjectSummary,
  ModuleGroup,
  ComponentInfo,
  RouteInfo,
  FileCategory,
  AnalysisResult,
} from './types.js';

/** 分类标签映射（用于输出显示） */
const CATEGORY_LABELS: Record<FileCategory, string> = {
  component: '📦 组件',
  page: '📄 页面',
  store: '🗄️ 状态管理',
  api: '🌐 API 接口',
  route: '🧭 路由',
  hook: '🎣 Hooks/Composables',
  util: '🔧 工具函数',
  style: '🎨 样式',
  config: '⚙️ 配置',
  type: '📝 类型定义',
  plugin: '🔌 插件',
  middleware: '🛡️ 中间件',
  layout: '📐 布局',
  asset: '🖼️ 静态资源',
  locale: '🌍 国际化',
  directive: '⚡ 指令',
  other: '📁 其他',
};

/**
 * 格式化为 LLM 友好的项目摘要
 * 采用分层 Markdown 结构。
 * @param summary 项目摘要数据
 * @param summaryMode 精简模式：跳过目录树和模块详细列表，只返回概览统计 + 路由 + Store + 依赖
 */
export function formatProjectSummary(summary: ProjectSummary, summaryMode = false): string {
  const lines: string[] = [];
  const divider = '─'.repeat(60);

  // ======== 1. 项目概览 ========
  lines.push(`# 📊 项目分析报告: ${summary.name}`);
  lines.push('');
  lines.push(divider);
  lines.push('## 📋 项目概览');
  lines.push('');
  lines.push(`| 属性 | 值 |`);
  lines.push(`|------|-----|`);
  lines.push(`| 项目名称 | ${summary.name} |`);
  lines.push(`| 项目类型 | ${summary.type} |`);
  if (summary.uiLibraries.length > 0) {
    lines.push(`| UI 库 | ${summary.uiLibraries.join(', ')} |`);
  }
  lines.push(`| 源码文件总数 | ${summary.totalFiles} |`);
  lines.push(`| 已分类文件 | ${summary.categorizedFiles} |`);

  // 各类文件统计
  const categoryStats = Object.entries(summary.fileCounts)
    .filter(([, count]) => count > 0)
    .sort(([, a], [, b]) => b - a);
  for (const [cat, count] of categoryStats) {
    const label = CATEGORY_LABELS[cat as FileCategory] || cat;
    lines.push(`| ${label} | ${count} |`);
  }

  lines.push(`| 分析生成时间 | ${formatTime(summary.generatedAt)} |`);

  // ======== 2. 目录树（精简模式跳过） ========
  if (!summaryMode) {
    lines.push('');
    lines.push(divider);
    lines.push('## 🌳 项目目录结构');
    lines.push('');
    lines.push('```');
    lines.push(summary.structure);
    lines.push('```');
  }

  // ======== 3. 模块汇总（精简模式跳过） ========
  if (!summaryMode) {
    lines.push('');
    lines.push(divider);
    lines.push('## 📂 模块内容汇总');
    lines.push('');

  for (const group of summary.modules) {
    if (group.files.length === 0) continue;

    const label = CATEGORY_LABELS[group.category] || group.category;
    const emoji = label.split(' ')[0];
    lines.push(`### ${emoji} ${group.category.toUpperCase()}（${group.files.length} 个文件）`);
    lines.push('');

    // 同一类文件按重要性排列：有组件名的优先
    const sortedFiles = [...group.files].sort((a, b) => {
      if (a.name && !b.name) return -1;
      if (!a.name && b.name) return 1;
      return 0;
    });

    for (const file of sortedFiles) {
      const nameTag = file.name ? `**${file.name}**` : '';
      const fileLine = nameTag
        ? `- ${nameTag} → \`${file.path}\``
        : `- \`${file.path}\``;
      lines.push(fileLine);
      if (file.summary) {
        lines.push(`  - 📝 ${file.summary}`);
      }
    }
    lines.push('');
    }
  }

  // ======== 4. 路由结构 ========
  if (summary.routes.length > 0) {
    lines.push(divider);
    lines.push('## 🧭 路由结构');
    lines.push('');
    for (const route of summary.routes) {
      formatRoute(lines, route, 0);
    }
    lines.push('');
  }

  // ======== 5. 状态管理 ========
  if (summary.stores.length > 0) {
    lines.push(divider);
    lines.push('## 🗄️ 状态管理');
    lines.push('');
    lines.push(`| Store 名称 | 文件路径 | 方案 |`);
    lines.push(`|-----------|---------|------|`);
    for (const store of summary.stores) {
      lines.push(`| ${store.name} | \`${store.path}\` | ${store.storeType} |`);
    }
    lines.push('');
  }

  // ======== 6. 关键依赖 ========
  if (Object.keys(summary.dependencies).length > 0) {
    lines.push(divider);
    lines.push('## 📦 核心依赖');
    lines.push('');
    const coreDeps = getCoreDependencies(summary.dependencies);
    if (coreDeps.length > 0) {
      lines.push(`| 包名 | 版本 |`);
      lines.push(`|------|------|`);
      for (const [name, ver] of coreDeps) {
        lines.push(`| ${name} | ${ver} |`);
      }
    }
    lines.push('');
  }

  // ======== 7. 分析总结 ========
  lines.push(divider);
  lines.push('## 💡 分析总结');
  lines.push('');
  lines.push(`- **技术栈**: ${summary.type}`);
  lines.push(`- **源码规模**: ${summary.totalFiles} 个文件`);
  lines.push(`- **组件数量**: ${summary.components.length} 个`);
  lines.push(`- **页面数量**: ${summary.pages.length} 个`);
  lines.push(`- **路由数量**: ${summary.routes.length} 条`);
  lines.push(`- **Store 数量**: ${summary.stores.length} 个`);
  if (summary.depGraph) {
    lines.push(`- **引用节点数**: ${summary.depGraph.nodes.size}`);
    lines.push(`- **孤立文件**: ${summary.depGraph.isolatedFiles.length} 个`);
    lines.push(`- **循环依赖**: ${summary.depGraph.cycles.length} 处`);
  }
  if (summary.deadExports && summary.deadExports.length > 0) {
    lines.push(`- **潜在死代码**: ${summary.deadExports.length} 处`);
  }
  if (summary.styleStats) {
    lines.push(`- **CSS 类名总数**: ${summary.styleStats.totalClassNames}`);
    lines.push(`- **CSS 变量总数**: ${summary.styleStats.totalCssVariables}`);
    lines.push(`- **含动画文件**: ${summary.styleStats.filesWithAnimations} 个`);
  }
  if (summary.analysisTimeMs) {
    lines.push(`- **分析耗时**: ${(summary.analysisTimeMs / 1000).toFixed(1)}s`);
  }
  if (summary.components.length > 0) {
    lines.push(`- **核心组件**: ${summary.components.slice(0, 10).map((c) => c.name).join(', ')}${summary.components.length > 10 ? '...' : ''}`);
  }
  lines.push('');
  lines.push('> 💡 提示：如需查看依赖关系、死代码或样式详情，可调用 `analyze_dependency`、`find_dead_code` 或 `analyze_styles` 工具。');

  lines.push('');

  return lines.join('\n');
}

/**
 * 格式化路由树
 */
function formatRoute(lines: string[], route: RouteInfo, depth: number): void {
  const indent = '  '.repeat(depth);
  const prefix = depth === 0 ? '📍 ' : '└─ ';
  const nameTag = route.name ? ` [${route.name}]` : '';
  lines.push(`${indent}${prefix}${route.path}${nameTag} → \`${route.component || '(懒加载)'}\``);
  if (route.children) {
    for (const child of route.children) {
      formatRoute(lines, child, depth + 1);
    }
  }
}

/**
 * 获取核心依赖（前端框架相关）
 */
function getCoreDependencies(
  deps: Record<string, string>
): Array<[string, string]> {
  const corePackages = [
    'vue', 'vue-router', 'pinia', 'vuex',
    'react', 'react-dom', 'react-router', 'react-router-dom',
    'next', 'nuxt', 'nuxt3',
    'axios', 'vue-query', 'react-query', '@tanstack/react-query',
    'element-plus', 'ant-design-vue', 'antd', '@arco-design',
    'vite', 'webpack', 'swc',
    'tailwindcss', 'sass', 'less',
    'typescript', 'eslint', 'prettier',
    'zustand', 'mobx', 'redux', '@reduxjs/toolkit',
    'pinia', 'vuex',
    'echarts', 'd3', 'chart.js',
    'unocss', 'windicss', 'naive-ui', 'vuetify',
    'i18n', 'vue-i18n', 'react-i18next',
    'vee-validate', 'formik', 'react-hook-form',
    'dayjs', 'moment', 'lodash', 'lodash-es',
    'es-toolkit', '@vueuse/core', '@vueuse/components',
  ];

  const result: Array<[string, string]> = [];
  for (const name of corePackages) {
    const version = deps[name];
    if (version) {
      result.push([name, version]);
    }
  }
  return result;
}

/**
 * 格式化时间戳
 */
function formatTime(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/**
 * 将文件列表转为模块分组
 */
export function groupFilesByCategory(
  files: Array<{ relativePath: string; category: FileCategory; name?: string; summary?: string }>
): ModuleGroup[] {
  const groupMap = new Map<FileCategory, ComponentInfo[]>();

  for (const file of files) {
    const list = groupMap.get(file.category) ?? [];
    list.push({
      name: file.name || '',
      path: file.relativePath,
      category: file.category,
      summary: file.summary || '',
    });
    groupMap.set(file.category, list);
  }

  return Array.from(groupMap.entries()).map(([category, fileList]) => ({
    category,
    files: fileList,
  }));
}

/**
 * 生成目录树文本
 */
export function generateDirectoryTree(
  files: Array<{ relativePath: string }>,
  rootDir: string
): string {
  if (files.length === 0) return '（空目录）';

  // 构建树结构
  const tree: Record<string, unknown> = {};
  for (const file of files) {
    const parts = file.relativePath.replace(/\\/g, '/').split('/');
    let current = tree;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (i === parts.length - 1) {
        current[part] = true; // 标记为文件
      } else {
        if (!current[part] || typeof current[part] !== 'object') {
          current[part] = {};
        }
        current = current[part] as Record<string, unknown>;
      }
    }
  }

  // 排序：目录优先，再按字母序
  function sortKeys(obj: Record<string, unknown>): Record<string, unknown> {
    const sorted: Record<string, unknown> = {};
    const dirs = Object.entries(obj)
      .filter(([, v]) => typeof v === 'object')
      .sort(([a], [b]) => a.localeCompare(b));
    const files = Object.entries(obj)
      .filter(([, v]) => v === true)
      .sort(([a], [b]) => a.localeCompare(b));
    for (const [k, v] of [...dirs, ...files]) {
      sorted[k] = typeof v === 'object' ? sortKeys(v as Record<string, unknown>) : v;
    }
    return sorted;
  }

  const sortedTree = sortKeys(tree);

  const lines: string[] = [];
  const rootName = rootDir.split(/[/\\]/).pop() || 'project';
  lines.push(`${rootName}/`);

  function renderBranch(
    obj: Record<string, unknown>,
    prefix: string
  ): void {
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const isLastItem = i === keys.length - 1;
      const connector = isLastItem ? '└── ' : '├── ';
      const value = obj[key];
      if (value === true) {
        lines.push(`${prefix}${connector}${key}`);
      } else {
        lines.push(`${prefix}${connector}${key}/`);
        const childPrefix = prefix + (isLastItem ? '    ' : '│   ');
        renderBranch(
          value as Record<string, unknown>,
          childPrefix
        );
      }
    }
  }

  renderBranch(sortedTree, '  ');
  return lines.join('\n');
}

/**
 * 将单个文件的分析结果格式化为详细文本
 */
export function formatModuleDetail(
  relativePath: string,
  category: FileCategory,
  content: string,
  analysis: AnalysisResult,
  maxLines = 300
): string {
  const lines: string[] = [];
  const label = CATEGORY_LABELS[category] || category;

  lines.push(`## 📄 ${relativePath}`);
  lines.push('');
  lines.push(`- **分类**: ${label}`);
  if (analysis.componentName) {
    lines.push(`- **组件名**: ${analysis.componentName}`);
  }
  lines.push(`- **行数**: ${content.split('\n').length}`);
  lines.push(`- **含样式**: ${analysis.hasStyle ? '是' : '否'}`);
  if (analysis.props && analysis.props.length > 0) {
    lines.push(`- **Props**: ${analysis.props.map((p) => `${p.name}${p.type ? ': ' + p.type : ''}${p.required ? ' (必填)' : ''}`).join(', ')}`);
  }
  if (analysis.emits && analysis.emits.length > 0) {
    lines.push(`- **Emits**: ${analysis.emits.join(', ')}`);
  }
  lines.push('');
  lines.push('### 导入依赖');
  lines.push('');
  if (analysis.imports.length > 0) {
    for (const imp of analysis.imports) {
      lines.push(`- \`${imp}\``);
    }
  } else {
    lines.push('（无导入）');
  }
  lines.push('');
  lines.push('### 导出');
  lines.push('');
  if (analysis.exports.length > 0) {
    for (const exp of analysis.exports) {
      lines.push(`- \`${exp}\``);
    }
  } else {
    lines.push('（无显式导出）');
  }
  lines.push('');
  const lang = relativePath.endsWith('.vue') ? 'vue' : relativePath.endsWith('.ts') ? 'typescript' : relativePath.endsWith('.tsx') ? 'tsx' : '';
  lines.push('### 代码内容');
  lines.push('');

  // 大文件截断（maxLines=0 时不截断）
  const codeLines = content.split('\n');
  const totalLines = codeLines.length;
  let displayContent = content;
  const effectiveMax = maxLines > 0 ? maxLines : totalLines;

  if (totalLines > effectiveMax) {
    displayContent = codeLines.slice(0, effectiveMax).join('\n');
    lines.push(`> ⚠️ 文件共 ${totalLines} 行，仅展示前 ${effectiveMax} 行。可通过 maxLines 参数调整。`);
    lines.push('');
  }

  lines.push('```' + lang);
  lines.push(displayContent);
  if (totalLines > effectiveMax) {
    lines.push(`// ... 剩余 ${totalLines - effectiveMax} 行已省略`);
  }
  lines.push('```');

  return lines.join('\n');
}
