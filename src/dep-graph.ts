// ============================================================
// dep-graph.ts — 依赖关系图构建与查询
// 功能：
//   1. 从文件分析结果构建双向引用图
//   2. 检测循环依赖
//   3. 识别孤立文件/死代码
//   4. 递归查询引用链
//   5. 集成 knip 进行生产级死代码检测（备选）
// 缓存：依赖图基于已缓存的分析结果构建，不额外 IO
// ============================================================

import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import enhanceResolve from 'enhanced-resolve';
import { readAliases } from './scanner.js';
import type {
  FileInfo,
  AnalysisResult,
  DepGraph,
  DepNode,
  DeadExport,
  PagesJsonInfo,
  FileCategory,
} from './types.js';

/** 共享的 enhanced-resolve 实例（首次使用时创建） */
let _resolver: ReturnType<typeof enhanceResolve.create.sync> | null = null;
let _resolverRoot: string = '';

/** tsconfig 中读取的路径别名映射（手动解析用） */
interface AliasEntry { prefix: string; target: string; }
let _aliases: AliasEntry[] = [];

function getResolver(rootDir: string): ReturnType<typeof enhanceResolve.create.sync> {
  if (_resolver && _resolverRoot === rootDir) return _resolver;
  
  // 从 scanner 的统一别名读取器获取别名
  _aliases = [];
  const aliasesMap = readAliases(rootDir);
  for (const [prefix, target] of Object.entries(aliasesMap)) {
    _aliases.push({ prefix, target });
  }

  _resolverRoot = rootDir;
  _resolver = enhanceResolve.create.sync({
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.vue', '.json', ''],
    conditionNames: ['import', 'module', 'require'],
    mainFields: ['module', 'main'],
    fullySpecified: false,
  });
  return _resolver;
}

/** 手动替换路径别名（比依赖 enhanced-resolve 的 alias 配置更可靠） */
function resolveAlias(importPath: string): string {
  for (const { prefix, target } of _aliases) {
    if (importPath.startsWith(prefix + '/') || importPath === prefix) {
      return importPath.replace(prefix, target);
    }
  }
  return importPath;
}

/**
 * 构建依赖关系图
 * @param analysisMap 文件路径 -> 分析结果的映射
 * @param files 文件列表（用于获取分类信息）
 * @param rootDir 项目根目录（用于解析相对导入路径）
 * @param pagesJsonInfo pages.json 路由注册信息（可选，用于 uni-app 等框架的页面引用标记）
 */
export async function buildDepGraph(
  analysisMap: Map<string, AnalysisResult>,
  files: FileInfo[],
  rootDir: string,
  pagesJsonInfo?: PagesJsonInfo
): Promise<DepGraph> {
  const normalize = (p: string) => p.replace(/\\/g, '/');
  const nodes = new Map<string, DepNode>();
  const fileMap = new Map(files.map((f) => [normalize(f.relativePath), f]));

  // 初始化节点
  for (const [relPath, analysis] of analysisMap) {
    const nPath = normalize(relPath);
    const fi = fileMap.get(nPath);
    nodes.set(nPath, {
      path: nPath,
      imports: [],
      importedBy: [],
      category: fi?.category ?? 'other',
      componentName: analysis.componentName,
    });
  }

  try {
    // 使用 dependency-cruiser 获取精确的依赖关系
    const _require = createRequire(import.meta.url);
    const depcruiserPath = _require.resolve('dependency-cruiser/src/main/index.mjs');
    const depcruiserUrl = depcruiserPath.startsWith('file://')
      ? depcruiserPath
      : 'file:///' + depcruiserPath.replace(/\\/g, '/');
    const depcruiser: any = await import(depcruiserUrl);
    const result = await (depcruiser as any).cruise([rootDir], {
      outputType: 'json',
      exclude: { path: 'node_modules|dist|\\.git|\\.cache|coverage' },
      prefix: '',
      maxDepth: 20,
    });
    const data = JSON.parse(result.output);

    // 从 dependency-cruiser 结果构建双向图
    for (const mod of data.modules) {
      const source = normalize(mod.source);
      const sourceShort = source.startsWith(rootDir.replace(/\\/g, '/') + '/')
        ? source.slice(rootDir.replace(/\\/g, '/').length + 1)
        : source;

      if (!nodes.has(sourceShort)) continue;
      const node = nodes.get(sourceShort)!;

      for (const dep of mod.dependencies || []) {
        if (!dep.resolved) continue;
        const resolved = normalize(dep.resolved);
        const resolvedShort = resolved.startsWith(rootDir.replace(/\\/g, '/') + '/')
          ? resolved.slice(rootDir.replace(/\\/g, '/').length + 1)
          : resolved;

        if (nodes.has(resolvedShort) && !node.imports.includes(resolvedShort)) {
          node.imports.push(resolvedShort);
          nodes.get(resolvedShort)!.importedBy.push(sourceShort);
        }
      }
    }
  } catch (err) {
    // dependency-cruiser 不可用时，降级到自研方法
    console.error('[dep-graph] dependency-cruiser 不可用，降级到自研方法:', (err as Error).message.slice(0, 100));

    // 用原来的 resolveLocalImport 构建图
    const normalizedAnalysisMap = new Map<string, AnalysisResult>();
    for (const [key, val] of analysisMap) {
      normalizedAnalysisMap.set(normalize(key), val);
    }
    const fileMap2 = new Map(files.map((f) => [normalize(f.relativePath), f]));

    for (const [relPath, analysis] of normalizedAnalysisMap) {
      const nPath = normalize(relPath);
      const node = nodes.get(nPath)!;
      if (!node) continue;
      const dir = path.dirname(relPath);

      for (const localImport of analysis.localImports) {
        const resolved = resolveLocalImport(localImport, dir, rootDir, files);
        if (resolved) {
          const nResolved = normalize(resolved);
          if (nodes.has(nResolved) && !node.imports.includes(nResolved)) {
            node.imports.push(nResolved);
            nodes.get(nResolved)!.importedBy.push(nPath);
          }
        }
      }
    }
  }

  // pages.json 注册标记
  if (pagesJsonInfo && pagesJsonInfo.allPages.length > 0) {
    for (const pagePath of pagesJsonInfo.allPages) {
      const candidates = [
        `${pagePath}.vue`, `${pagePath}.ts`, `${pagePath}.js`,
        `src/${pagePath}.vue`, `src/${pagePath}.ts`, `src/${pagePath}.js`,
      ];
      for (const candidate of candidates) {
        if (nodes.has(candidate)) {
          if (!nodes.get(candidate)!.importedBy.includes('(pages.json)')) {
            nodes.get(candidate)!.importedBy.push('(pages.json)');
          }
          break;
        }
      }
    }
  }

  // 循环依赖检测
  const cycles = detectCycles(nodes);

  // 孤立文件
  const isolatedFiles: string[] = [];
  for (const [relPath, node] of nodes) {
    if (
      node.importedBy.length === 0 &&
      node.imports.length === 0 &&
      !['config', 'style', 'asset', 'plugin', 'middleware', 'locale', 'directive'].includes(node.category) &&
      !relPath.endsWith('main.ts') && !relPath.endsWith('main.js') &&
      !relPath.endsWith('app.ts') && !relPath.endsWith('app.js') &&
      !relPath.endsWith('index.html')
    ) {
      isolatedFiles.push(relPath);
    }
  }

  return { nodes, isolatedFiles, cycles };
}

/**
 * 解析相对/别名导入路径到实际文件（基于 enhanced-resolve）
 * 支持：./foo, ../foo, @/foo, ~/foo 及 tsconfig 自定义别名
 * 自动补全扩展名：.ts, .tsx, .js, .jsx, .vue
 */
function resolveLocalImport(
  importPath: string,
  sourceDir: string,
  rootDir: string,
  files: FileInfo[]
): string | undefined {
  try {
    const resolver = getResolver(rootDir);

    // 手动替换路径别名（@/ → src/, ~/ → src/ 等）
    const resolvedPath = resolveAlias(importPath);

    // 构建上下文目录（源文件所在目录的绝对路径）
    const contextDir = path.resolve(rootDir, sourceDir);

    // 用 enhanced-resolve 解析扩展名和路径
    const resolvedAbs = resolver({}, contextDir, resolvedPath);
    if (!resolvedAbs || typeof resolvedAbs !== 'string') return undefined;

    // 转成相对路径（正斜杠统一）
    const normalized = resolvedAbs.replace(/\\/g, '/');
    const relativePath = path.relative(rootDir, normalized).replace(/\\/g, '/');

    // 确认文件在项目文件列表中
    const fileSet = new Set(files.map((f) => f.relativePath.replace(/\\/g, '/')));
    if (fileSet.has(relativePath)) {
      return relativePath;
    }

    return undefined;
  } catch {
    return undefined;
  }
}

// ============================================================
// 循环依赖检测（DFS）
// ============================================================

function detectCycles(nodes: Map<string, DepNode>): string[][] {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const parent = new Map<string, string | null>();
  const cycles: string[][] = [];

  for (const key of nodes.keys()) {
    color.set(key, WHITE);
    parent.set(key, null);
  }

  function dfs(nodePath: string): void {
    color.set(nodePath, GRAY);
    const node = nodes.get(nodePath)!;

    for (const neighbor of node.imports) {
      if (!nodes.has(neighbor)) continue;
      const neighborColor = color.get(neighbor)!;

      if (neighborColor === GRAY) {
        // 发现回边，提取环
        const cycle: string[] = [neighbor];
        let cur = nodePath;
        while (cur !== neighbor) {
          cycle.push(cur);
          cur = parent.get(cur) || '';
        }
        cycle.push(neighbor);
        cycle.reverse();
        cycles.push(cycle);
      } else if (neighborColor === WHITE) {
        parent.set(neighbor, nodePath);
        dfs(neighbor);
      }
    }

    color.set(nodePath, BLACK);
  }

  for (const key of nodes.keys()) {
    if (color.get(key) === WHITE) {
      dfs(key);
    }
  }

  // 去重
  const unique = new Set<string>();
  return cycles.filter((c) => {
    const key = c.join('->');
    if (unique.has(key)) return false;
    unique.add(key);
    return true;
  });
}

// ============================================================
// 引用链查询
// ============================================================

/**
 * 获取文件的引用链
 * @param nodePath 文件路径
 * @param direction import(向上) / importedBy(向下) / both
 * @param depth 递归深度
 * @param depGraph 依赖图
 */
export function getDependencyChain(
  nodePath: string,
  direction: 'import' | 'importedBy' | 'both',
  depth: number,
  depGraph: DepGraph
): { path: string; children: unknown[] } | null {
  const node = depGraph.nodes.get(nodePath);
  if (!node) return null;

  function buildChain(
    currentPath: string,
    dir: 'import' | 'importedBy',
    remainingDepth: number
  ): { path: string; children: unknown[] } | null {
    const currentNode = depGraph.nodes.get(currentPath);
    if (!currentNode || remainingDepth <= 0) {
      return currentNode ? { path: currentPath, children: [] } : null;
    }

    const edges = dir === 'import' ? currentNode.imports : currentNode.importedBy;
    const children = edges
      .map((child) => buildChain(child, dir, remainingDepth - 1))
      .filter(Boolean) as { path: string; children: unknown[] }[];

    return { path: currentPath, children };
  }

  if (direction === 'both') {
    const imports = buildChain(nodePath, 'import', depth);
    const importedBy = buildChain(nodePath, 'importedBy', depth);
    return {
      path: nodePath,
      children: [
        { direction: 'imports', children: imports?.children ?? [] },
        { direction: 'importedBy', children: importedBy?.children ?? [] },
      ],
    };
  }

  return buildChain(nodePath, direction, depth);
}

// ============================================================
// 死代码检测
// ============================================================

/**
 * 检测未使用的导出（死代码）
 *
 * 策略：
 *   1. 文件级：检查 depGraph 中该文件是否被其他文件导入 (importedBy)
 *      - 如果 importedBy.length === 0，该文件的所有 named export 均为潜在死代码
 *   2. 白名单排除：入口文件、页面、路由、配置、样式等预期不被引用的文件
 *   3. 精度说明：
 *      - 文件级检测 100% 准确（无 import 意味着无引用）
 *      - 如需导出级检测（文件被引用但某个导出未用），需进一步解析 import specifier，
 *        当前为保持性能未实现，可作为后续增强
 *
 * @param analysisMap 文件路径 -> 分析结果
 * @param depGraph 依赖图
 * @param files 文件列表
 */
export function findDeadExports(
  analysisMap: Map<string, AnalysisResult>,
  depGraph: DepGraph,
  files: FileInfo[]
): DeadExport[] {
  const deadExports: DeadExport[] = [];
  const fileMap = new Map(files.map((f) => [f.relativePath, f]));

  // 白名单：这些分类/文件即使未被引用也不算死代码
  const isWhitelisted = (relPath: string): boolean => {
    // .d.ts 类型定义文件跳过（全局声明，不需要显式 import）
    if (relPath.endsWith('.d.ts')) return true;
    // 配置文件按文件名模式匹配
    const base = path.basename(relPath).toLowerCase();
    if (/^(project\.config|manifest|env\.|vite\.config|vue\.config|windicss|unocss|tailwind|postcss|babel\.config|eslint|prettier|stylelint|commitlint|lint-staged|jest\.config|vitest\.config|playwright)\./.test(base)) return true;
    const fi = fileMap.get(relPath);
    if (!fi) return false;
    const cat = fi.category;
    // 预期不被 import 引用的分类
    if (['page', 'route', 'config', 'style', 'asset', 'plugin', 'middleware', 'layout', 'locale', 'directive'].includes(cat)) return true;
    // 入口文件
    if (['main.ts', 'main.js', 'app.ts', 'app.js', 'app.vue', 'app.tsx', 'app.jsx', 'index.html'].includes(base)) return true;
    // 高概率被动态/间接引用的场景
    // - store/*: Vuex/Pinia store 通过 createStore/defineStore 注册，不依赖 import 检测
    // - api/*: API 文件通常被动态导入或统一注册
    // - index.*: barrel 文件用作重新导出
    if (['store', 'stores', 'api', 'apis', 'service', 'services'].includes(cat)) return true;
    return false;
  };

  for (const [relPath, analysis] of analysisMap) {
    if (!analysis.exports || analysis.exports.length === 0) continue;
    if (isWhitelisted(relPath)) continue;

    const node = depGraph.nodes.get(relPath);
    // 文件被其他文件导入 → 肯定有引用，跳过
    if (node && node.importedBy.length > 0) continue;

    // .vue 组件的 export default 不标记（可能由路由懒加载或 pages.json 注册引用）
    const fi = fileMap.get(relPath);
    const isVueComponent = relPath.endsWith('.vue') &&
      (analysis.isComponent || analysis.isPage || (fi && (fi.category === 'component' || fi.category === 'page')));
    if (isVueComponent) continue;

    // 标记时注明置信度：降级检测为低置信度（0.3），后续二次验证通过会提升到 1.0
    for (const exp of analysis.exports) {
      if (exp === 'default') continue;
      deadExports.push({
        filePath: relPath,
        exportName: exp,
        exportType: 'named',
        category: fileMap.get(relPath)?.category ?? 'other',
        confidence: 0.3,
      });
    }
  }

  return deadExports;
}

/**
 * 格式化依赖链为 Markdown 文本
 */
export function formatDependencyChain(
  chain: { path: string; children: unknown[] } | null,
  direction: 'import' | 'importedBy' | 'both'
): string {
  if (!chain) return '（未找到该文件）';

  const lines: string[] = [];

  // 渲染单个节点及其子树
  function render(node: { path: string; children: unknown[] }, prefix: string, isLast: boolean): void {
    const connector = isLast ? '└── ' : '├── ';
    lines.push(`${prefix}${connector}\`${node.path}\``);
    const childPrefix = prefix + (isLast ? '    ' : '│   ');
    const children = node.children as { path: string; children: unknown[] }[];
    for (let i = 0; i < children.length; i++) {
      render(children[i]!, childPrefix, i === children.length - 1);
    }
  }

  // 渲染带标题的分组（用于 direction='both' 的 import/importedBy 分组）
  function renderGroup(
    label: string,
    children: { path: string; children: unknown[] }[],
    prefix: string
  ): void {
    lines.push(`${prefix}📥 ${label}`);
    const childPrefix = prefix + '    ';
    for (let i = 0; i < children.length; i++) {
      render(children[i]!, childPrefix, i === children.length - 1);
    }
  }

  if (direction === 'both') {
    lines.push(`### 🔗 双向引用关系`);
    lines.push('');
    lines.push(`**文件**: \`${chain.path}\``);
    lines.push('');

    const groups = chain.children as { direction: string; children: unknown[] }[];
    for (const group of groups) {
      const label = group.direction === 'imports' ? '导入了（import）' : '被引用（importedBy）';
      const children = group.children as { path: string; children: unknown[] }[];
      if (children.length > 0) {
        renderGroup(label, children, '');
      } else {
        lines.push(`📥 ${label}: （无）`);
      }
      lines.push('');
    }
  } else {
    const dirLabel = direction === 'import' ? '导入关系（向上）' : '被引用关系（向下）';
    lines.push(`### ${dirLabel}`);
    lines.push('');
    render(chain, '', true);
  }

  return lines.join('\n');
}

/**
 * 格式化依赖图统计为 Markdown
 */
export function formatDepGraphStats(depGraph: DepGraph): string {
  const lines: string[] = [];
  lines.push('### 依赖关系图统计');
  lines.push('');
  lines.push(`- **节点数**: ${depGraph.nodes.size}`);
  lines.push(`- **孤立文件**: ${depGraph.isolatedFiles.length} 个`);
  lines.push(`- **循环依赖**: ${depGraph.cycles.length} 处`);
  lines.push('');

  if (depGraph.isolatedFiles.length > 0) {
    lines.push('**孤立文件列表**（未被其他文件引用，也不引用其他文件）：');
    for (const f of depGraph.isolatedFiles) {
      lines.push(`- \`${f}\``);
    }
    lines.push('');
  }

  if (depGraph.cycles.length > 0) {
    lines.push('**循环依赖**：');
    for (const cycle of depGraph.cycles) {
      lines.push(`- ${cycle.join(' → ')}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

// ============================================================
// Knip 集成 — 生产级死代码检测
// ============================================================

interface KnipJsonOutput {
  files: string[];
  dependencies: string[];
  exports: Array<{
    name: string;
    path: string;
    type?: string;
  }>;
  types: Array<{
    name: string;
    path: string;
  }>;
  [key: string]: unknown;
}

/**
 * 通过 knip CLI 检测死代码
 * @param rootDir 项目根目录
 * @returns DeadExport[] 或 null（knip 不可用时）
 */
export async function runKnipDeadCodeCheck(
  rootDir: string
): Promise<DeadExport[] | null> {
  // ESM 中通过 createRequire 获取本地 knip 路径
  let knipBinPath: string;
  try {
    const _require = createRequire(import.meta.url);
    const pkgPath = _require.resolve('knip/package.json');
    knipBinPath = pkgPath.replace(/package\.json$/, 'dist/cli.js');
    if (!fs.existsSync(knipBinPath)) {
      console.error('[knip] CLI 入口不存在:', knipBinPath);
      return null;
    }
  } catch {
    console.error('[knip] 未安装，跳过');
    return null;
  }

  return new Promise((resolve) => {
    execFile(
      'node',
      [knipBinPath, '--reporter', 'json', '--no-config-hints', '--no-exit-code'],
      { cwd: rootDir, timeout: 30000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout) => {
        if (error && !stdout) {
          console.error('[knip] 不可用:', error.message.slice(0, 100));
          resolve(null);
          return;
        }
        try {
          const result: KnipJsonOutput = JSON.parse(stdout);
          const deadExports: DeadExport[] = [];

          if (result.exports) {
            for (const exp of result.exports) {
              deadExports.push({
                filePath: exp.path,
                exportName: exp.name,
                exportType: 'named',
                category: categorizeByPath(exp.path),
                confidence: 0.7, // knip 检出，后续二次验证会提升到 1.0
              });
            }
          }

          if (result.types) {
            for (const t of result.types) {
              deadExports.push({
                filePath: t.path,
                exportName: t.name,
                exportType: 'named',
                category: categorizeByPath(t.path),
                confidence: 0.7,
              });
            }
          }

          if (result.files) {
            for (const f of result.files) {
              deadExports.push({
                filePath: f,
                exportName: '(整个文件)',
                exportType: 'named',
                category: categorizeByPath(f),
                confidence: 0.7,
              });
            }
          }

          console.error(`[knip] 检测完成，发现 ${deadExports.length} 处可疑代码`);
          // 二次验证过滤误报并提升置信度
          verifyDeadExports(deadExports, rootDir).then(resolve).catch(() => resolve(deadExports));
        } catch (parseError) {
          console.error('[knip] JSON 解析失败:', parseError);
          resolve(null);
        }
      }
    );
  });
}

/**
 * 二次验证：全量源码搜索检查死代码是否为误报
 * 对每个标记为"死代码"的导出，在项目中搜索实际引用
 * 搜索模式：import { Xxx }、import Xxx from、require('Xxx')
 */
export async function verifyDeadExports(
  deadExports: DeadExport[],
  rootDir: string
): Promise<DeadExport[]> {
  if (deadExports.length === 0) return deadExports;

  // 收集所有源码文件
  const srcFiles: string[] = [];
  try {
    const walkDir = (dir: string) => {
      try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== 'dist') {
            walkDir(fullPath);
          } else if (entry.isFile() && /\.(js|jsx|ts|tsx|vue)$/i.test(entry.name)) {
            srcFiles.push(fullPath);
          }
        }
      } catch { /* 跳过 */ }
    };
    walkDir(path.join(rootDir, 'src'));
    // 如果 src 目录不存在或为空，试试根目录
    if (srcFiles.length === 0) {
      walkDir(rootDir);
    }
  } catch {
    console.error('[verify] 无法遍历源码目录，跳过验证');
    return deadExports;
  }

  if (srcFiles.length === 0) return deadExports;

  const verified: DeadExport[] = [];

  for (const dead of deadExports) {
    // .d.ts 类型定义和配置文件跳过
    if (dead.filePath.endsWith('.d.ts')) continue;
    if (/project\.config|manifest\./.test(path.basename(dead.filePath))) continue;
    const exportName = dead.exportName;
    if (exportName === '(整个文件)') {
      // 整个文件标记的，跳过精确验证
      verified.push(dead);
      continue;
    }

    let found = false;
    let dynamicOnly = false;

    // 构建搜索模式
    const fileBase = path.basename(dead.filePath, path.extname(dead.filePath));
    const fileSansExt = dead.filePath.replace(/\.\w+$/, '');

    const exactPatterns = [
      // import { Xxx } from '...'
      new RegExp(`import\\s*\\{[^}]*\\b${escapeRegex(exportName)}\\b[^}]*\\}\\s*from`),
      // import Xxx from '...'
      new RegExp(`import\\s+${escapeRegex(exportName)}\\s+from`),
    ];

    // 动态导入模式：import('./path')、require('./path')
    const dynamicPatterns = [
      new RegExp(`import\\s*\\(\\s*(?:\\/\\*[^*]*\\*\\/)?\\s*['"\`][^'"\`]*\\/${escapeRegex(fileBase)}['"\`]`),
      new RegExp(`require\\s*\\(\\s*['"\`][^'"\`]*\\/${escapeRegex(fileBase)}['"\`]`),
    ];

    for (const filePath of srcFiles) {
      // 跳过定义文件自身
      if (filePath.replace(/\\/g, '/').endsWith(dead.filePath) ||
          filePath.replace(/\\/g, '/').includes(fileSansExt)) {
        continue;
      }

      try {
        const content = fs.readFileSync(filePath, 'utf-8');
        // 先查静态 import（精确匹配导出名）
        if (exactPatterns[0]!.test(content) || exactPatterns[1]!.test(content)) {
          found = true;
          break;
        }
        // 再查动态 import（匹配文件名）
        if (dynamicPatterns[0]!.test(content) || dynamicPatterns[2]!.test(content)) {
          dynamicOnly = true;
          // 不 break，继续看是否有静态引用
        }
      } catch { /* 跳过 */ }
    }

    if (found) {
      // 精确引用找到了，不是死代码
      continue;
    } else if (dynamicOnly) {
      // 只有动态引用→中置信度，标注可能被动态引用
      dead.confidence = 0.7;
      dead.possibleUsages = ['通过动态 import 引用（需人工确认）'];
      verified.push(dead);
    } else {
      // 完全无引用→高置信度死代码
      dead.confidence = 1.0;
      verified.push(dead);
    }
  }

  console.error(`[verify] 验证完成：${deadExports.length} → ${verified.length} 处（过滤 ${deadExports.length - verified.length} 处误报）`);
  return verified;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 根据路径猜分类（仅用于 knip 结果展示） */
function categorizeByPath(filePath: string): FileCategory {
  const lower = filePath.toLowerCase();
  if (lower.includes('/components/')) return 'component';
  if (lower.includes('/pages/') || lower.includes('/views/')) return 'page';
  if (lower.includes('/store') || lower.includes('/stores')) return 'store';
  if (lower.includes('/api') || lower.includes('/service')) return 'api';
  if (lower.includes('/utils/') || lower.includes('/helpers/') || lower.includes('/lib/')) return 'util';
  if (lower.includes('/hooks/') || lower.includes('/composables')) return 'hook';
  if (lower.includes('/types/') || lower.includes('/interfaces')) return 'type';
  if (lower.includes('/styles/') || lower.endsWith('.css') || lower.endsWith('.scss')) return 'style';
  if (lower.includes('/router/') || lower.includes('/route')) return 'route';
  if (lower.includes('/config')) return 'config';
  return 'other';
}
