// ============================================================
// analyzer.ts — 文件内容分析器（双模式）
// 模式 A：正则轻量分析（默认，极速）
// 模式 B：AST 精确分析（useAst=true，借助缓存一次加载终身受益）
// ============================================================

import fs from 'node:fs';
import path from 'node:path';
import { analysisCache } from './cache.js';
import type { FileInfo, AnalysisResult, FileCategory } from './types.js';

/** 单次分析最多读取的字符数 */
const MAX_READ_CHARS = 50 * 1024; // 50KB

/** 是否启用 AST 模式（惰性标记） */
let astModeGlobally = false;

/**
 * 设置全局分析模式
 */
export function setAnalysisMode(useAst: boolean): void {
  astModeGlobally = useAst;
}

/**
 * 分析单个文件
 * @param fileInfo 文件信息
 * @param readContent 可选预读内容
 * @param useAst 是否使用 AST 精确分析
 */
export async function analyzeFile(
  fileInfo: FileInfo,
  readContent?: string,
  useAst?: boolean
): Promise<AnalysisResult> {
  const effectiveAst = useAst ?? astModeGlobally;

  const cached = analysisCache.get(fileInfo.path, fileInfo.mtimeMs);
  if (cached) return cached;

  let content: string;
  if (readContent !== undefined) {
    content = readContent;
  } else {
    try {
      const buffer = await fs.promises.readFile(fileInfo.path, 'utf-8');
      content = effectiveAst ? buffer : buffer.slice(0, MAX_READ_CHARS);
    } catch {
      content = '';
    }
  }

  let result: AnalysisResult;

  if (effectiveAst) {
    const { analyzeWithAST } = await import('./ast-analyzer.js');
    result = await analyzeWithAST(content, fileInfo.relativePath, fileInfo.category);
  } else {
    result = parseContentWithRegex(content, fileInfo.relativePath, fileInfo.category);
  }

  analysisCache.set(fileInfo.path, fileInfo.mtimeMs, result);
  return result;
}

/**
 * 批量分析文件（并行处理）
 */
export async function analyzeFiles(
  files: FileInfo[],
  useAst?: boolean
): Promise<Map<string, AnalysisResult>> {
  const results = new Map<string, AnalysisResult>();
  const promises = files.map(async (file) => {
    try {
      const result = await analyzeFile(file, undefined, useAst);
      results.set(file.relativePath, result);
    } catch {
      // 失败文件跳过
    }
  });
  await Promise.all(promises);
  return results;
}

// ============================================================
// 以下为正则模式实现
// ============================================================

function parseContentWithRegex(
  content: string,
  relativePath: string,
  category: FileCategory
): AnalysisResult {
  if (!content.trim()) {
    return {
      imports: [], localImports: [], exports: [],
      summary: '（空文件）', isComponent: false, isPage: false,
      hasStyle: false, dependencies: [],
    };
  }

  const ext = path.extname(relativePath).toLowerCase();
  // 去掉注释再提取导入，避免把注释掉的 import 计入
  const codeOnly = stripComments(content);
  const imports = extractImports(codeOnly);
  const localImports = imports.filter(
    (i) => i.startsWith('.') || i.startsWith('/') || i.startsWith('@/') || i.startsWith('~/')
  );
  const allDeps = imports.filter(
    (i) => !i.startsWith('.') && !i.startsWith('/') && !i.startsWith('@/') && !i.startsWith('~/')
  );

  const exports = extractExports(content);
  const componentName = extractComponentName(content, ext, relativePath);
  const hasStyle = hasStyles(content, ext);
  const isComponent = category === 'component' || category === 'page';
  const isPage = category === 'page';
  const summary = generateSummary(content, componentName, ext, relativePath);

  // Vue components 注册检测：从 components: { Xxx } 中提取引用的组件
  let componentReferences: string[] | undefined;
  if (ext === '.vue') {
    const resolvedRefs = extractComponentReferences(content, imports, relativePath);
    if (resolvedRefs.length > 0) componentReferences = resolvedRefs;
  }

  return { imports, localImports, exports, componentName, summary, isComponent, isPage, hasStyle, dependencies: allDeps, componentReferences };
}

function extractImports(content: string): string[] {
  const imports: string[] = [];
  const patterns = [
    /import\s+(?:\{[^}]*\}|[^;{]+?)\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\/\/\/\s*<reference\s+types\s*=\s*"([^"]+)"/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      if (match[1] && !imports.includes(match[1])) imports.push(match[1]);
    }
  }
  return imports;
}

function extractExports(content: string): string[] {
  const exports: string[] = [];
  const patterns = [
    /export\s+default\s+(?:function\s+)?(\w+)/,
    /export\s+const\s+(\w+)/,
    /export\s+function\s+(\w+)/,
    /export\s+class\s+(\w+)/,
    /export\s+interface\s+(\w+)/,
    /export\s+type\s+(\w+)/,
    /export\s+enum\s+(\w+)/,
    /export\s+\{[^}]+\}/g,
  ];
  for (const pattern of patterns) {
    if (pattern instanceof RegExp && pattern.flags.includes('g')) {
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(content)) !== null) {
        if (match[1]) exports.push(match[1]);
      }
    } else {
      const match = pattern.exec(content);
      if (match?.[1]) exports.push(match[1]);
    }
  }
  return [...new Set(exports)];
}

function extractComponentName(content: string, ext: string, relativePath: string): string | undefined {
  if (ext === '.vue') {
    const nameMatch = content.match(/(?:defineComponent|defineOptions)\s*\(\s*\{[^}]*?\bname\s*:\s*['"](\w+)['"]/);
    if (nameMatch) return nameMatch[1];
    return toPascalCase(path.basename(relativePath, '.vue'));
  }
  if (ext === '.tsx' || ext === '.jsx') {
    const arrowMatch = content.match(/(?:export\s+default\s+)?(?:const|let|var)\s+(\w+)\s*[=:]\s*(?:React\.)?memo\s*\(?\s*(?:\([^)]*\)\s*=>|\([^)]*\)\s*:\s*(?:React\.)?FC)/);
    if (arrowMatch) return arrowMatch[1];
    const funcMatch = content.match(/(?:export\s+default\s+)?function\s+(\w+)\s*(?:<[^>]*>\s*)?\(/);
    if (funcMatch) return funcMatch[1];
    const constMatch = content.match(/(?:export\s+)?(?:const|let|var)\s+(\w+)\s*[=:]\s*(?:\([^)]*\)|(?:[a-zA-Z]\w*))\s*(?::\s*(?:React\.)?(?:FC|FunctionComponent)[^=]*)?=>/);
    if (constMatch) return constMatch[1];
    return toPascalCase(path.basename(relativePath, ext));
  }
  const defaultExport = content.match(/export\s+default\s+(\w+)/);
  if (defaultExport) return defaultExport[1];
  const baseName = path.basename(relativePath, ext);
  if (baseName !== 'index') return toPascalCase(baseName);
  return undefined;
}

function hasStyles(content: string, ext: string): boolean {
  if (['.css', '.scss', '.less', '.sass', '.styl'].includes(ext)) return true;
  if (ext === '.vue') return /<style[^>]*>/.test(content);
  if (ext === '.tsx' || ext === '.jsx') {
    return /\.module\.(css|scss|less)/.test(content) || /styled\.\w+`/.test(content) || /css`/.test(content) || /StyleSheet\.create/.test(content) || /styles?\.(css|scss)/.test(content);
  }
  return false;
}

function generateSummary(content: string, componentName: string | undefined, ext: string, relativePath: string): string {
  const commentMatch = content.match(/\/\*\*[\s\S]*?\*\/|<!--[\s\S]*?-->|\/\/.*$|#.*$/m);
  const comment = commentMatch?.[0]?.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|\/\/|#/g, '')?.trim()?.slice(0, 150);
  const parts: string[] = [];
  if (componentName) {
    if (ext === '.vue') parts.push(`Vue 组件「${componentName}」`);
    else if (ext === '.tsx' || ext === '.jsx') parts.push(`React 组件「${componentName}」`);
    else parts.push(`模块「${componentName}」`);
  }
  const baseName = path.basename(relativePath, ext);
  if (!componentName) {
    if (baseName === 'index' || baseName === 'main') {
      const parentDir = path.basename(path.dirname(relativePath));
      parts.push(parentDir ? `「${parentDir}」入口文件` : '入口文件');
    } else {
      parts.push(`模块「${toPascalCase(baseName)}」`);
    }
  }
  if (/\b(?:request|axios|fetch|http)\b/i.test(content) && /\b(?:get|post|put|delete)\b/i.test(content)) parts.push('| API 接口模块');
  if (/\b(?:router|route|routes)\b/.test(content) && /\bcreateRouter|createBrowserRouter|Routes\b/.test(content)) parts.push('| 路由配置');
  if (/\b(?:state|store|reducer|action|mutation)\b/.test(content) && /\b(?:createStore|defineStore|useStore|createSlice)\b/.test(content)) parts.push('| 状态管理');
  if (/\b(?:useEffect|useState|onMounted|computed|watch)\b/.test(content)) parts.push('| Hooks/Composables');
  if (/\b(?:type|interface)\s+\w+/.test(content) && /\b(?:Props|Emits|State)\b/.test(content)) parts.push('| 类型定义');
  if (comment && !comment.includes(componentName ?? '')) parts.push(comment.slice(0, 100));
  const summary = parts.join(' ').trim().slice(0, 200);
  return summary || `文件 ${relativePath}`;
}

function toPascalCase(str: string): string {
  return str.replace(/[-_./\\]/g, ' ').split(/\s+/).map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join('');
}

/**
 * 去掉 JS/TS/Vue 中的注释内容，避免注释掉的 import/export 被误提取
 * 支持：
 *   - 单行注释 // ...
 *   - 多行注释 /* ... *​/
 *   - Vue SFC 的 HTML 注释 <!-- ... -->
 */
function stripComments(content: string): string {
  return content
    // 多行注释
    .replace(/\/\*[\s\S]*?\*\//g, '')
    // 单行注释（不包括 # 开头的，以免误伤 shebang）
    .replace(/\/\/.*$/gm, '')
    // HTML 注释（Vue template 中）
    .replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * 从 Vue SFC 中提取 components 注册的组件引用
 * 解析 components: { Xxx, Yyy } 并将组件名映射回 import 语句找到对应文件
 */
function extractComponentReferences(
  content: string,
  imports: string[],
  relativePath: string
): string[] {
  const refs: string[] = [];

  // 提取 components: { ... } 块中的组件名
  const componentsMatch = content.match(/components\s*:\s*\{([^}]+)\}/);
  if (!componentsMatch) return refs;

  const componentNames = componentsMatch[1]!
    .split(',')
    .map((s) => s.trim().split(/\s*:\s*/)?.[1]?.trim() || s.trim())
    .filter(Boolean);

  if (componentNames.length === 0) return refs;

  // 从 content 中提取 import 语句，建立 符号名 → 模块路径 的映射
  const importMap = new Map<string, string>();
  const importRegex = /import\s+(?:\{\s*([^}]+)\s*\}|(\w+))\s+from\s+['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = importRegex.exec(content)) !== null) {
    const source = m[3]!;
    if (m[1]) {
      // 命名导入: import { Foo, Bar as Baz } from './xxx'
      for (const spec of m[1].split(',')) {
        const parts = spec.trim().split(/\s+as\s+/);
        const localName = parts[0]!.trim();
        importMap.set(localName, source);
      }
    } else if (m[2]) {
      // 默认导入: import Foo from './xxx'
      importMap.set(m[2], source);
    }
  }

  // 尝试将组件名映射到本地文件路径
  for (const name of componentNames) {
    const importPath = importMap.get(name);
    if (!importPath) continue;

    // 只保留本地引用（相对路径或别名）
    if (importPath.startsWith('.') || importPath.startsWith('@/') || importPath.startsWith('~/')) {
      refs.push(importPath);
    }
  }

  return refs;
}
