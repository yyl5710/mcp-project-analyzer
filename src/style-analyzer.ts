// ============================================================
// style-analyzer.ts — 样式文件分析器
// 功能：
//   1. 解析 CSS/SCSS/Less 文件的类名、变量、选择器
//   2. 从 Vue SFC 的 <style> 块提取样式信息
//   3. CSS-in-JS 检测与提取
//   4. 按类名搜索定义和使用位置
// 性能：纯正则解析，无 AST 开销，内存缓存复用 analyzer 的缓存
// ============================================================

import fs from 'node:fs';
import path from 'node:path';
import * as csstree from 'css-tree';
import type { FileInfo, StyleInfo, StyleSearchResult, AnalysisResult } from './types.js';

/**
 * 分析单个样式文件或源码文件中的样式
 */
export async function analyzeStyles(
  fileInfo: FileInfo,
  content?: string
): Promise<StyleInfo> {
  let fileContent = content;
  if (fileContent === undefined) {
    try {
      fileContent = await fs.promises.readFile(fileInfo.path, 'utf-8');
    } catch {
      fileContent = '';
    }
  }

  const ext = path.extname(fileInfo.relativePath).toLowerCase();

  // 纯样式文件
  if (['.css', '.scss', '.less', '.sass', '.styl'].includes(ext)) {
    return extractStyleSheetInfo(fileContent, fileInfo);
  }

  // Vue SFC
  if (ext === '.vue') {
    return extractVueStyleInfo(fileContent, fileInfo);
  }

  // JSX/TSX (CSS-in-JS)
  if (ext === '.tsx' || ext === '.jsx') {
    return extractCssInJsInfo(fileContent, fileInfo);
  }

  return {
    filePath: fileInfo.relativePath,
    classNames: [],
    cssVariables: [],
    selectors: [],
    category: fileInfo.category,
    hasAnimations: false,
    hasMediaQueries: false,
  };
}

// ============================================================
// CSS/SCSS/Less 文件解析
// ============================================================

function extractStyleSheetInfo(
  content: string,
  fileInfo: FileInfo
): StyleInfo {
  const classNames = extractClassNames(content);
  const cssVariables = extractCssVariables(content);
  const selectors = extractSelectors(content);
  const hasAnimations = /@keyframes\s+\w+/.test(content);
  const hasMediaQueries = /@media\s/.test(content);

  return {
    filePath: fileInfo.relativePath,
    classNames,
    cssVariables,
    selectors,
    category: fileInfo.category,
    hasAnimations,
    hasMediaQueries,
  };
}

// ============================================================
// Vue SFC 样式提取
// ============================================================

function extractVueStyleInfo(
  content: string,
  fileInfo: FileInfo
): StyleInfo {
  // 提取所有 <style> 块的内容
  const styleBlocks: string[] = [];
  const styleRegex = /<style[^>]*>([\s\S]*?)<\/style>/g;
  let match: RegExpExecArray | null;

  while ((match = styleRegex.exec(content)) !== null) {
    if (match[1]) styleBlocks.push(match[1]);
  }

  const combinedContent = styleBlocks.join('\n');

  if (!combinedContent.trim()) {
    return {
      filePath: fileInfo.relativePath,
      classNames: [],
      cssVariables: [],
      selectors: [],
      category: fileInfo.category,
      hasAnimations: false,
      hasMediaQueries: false,
    };
  }

  const classNames = extractClassNames(combinedContent);
  const cssVariables = extractCssVariables(combinedContent);
  const selectors = extractSelectors(combinedContent);
  const hasAnimations = /@keyframes\s+\w+/.test(combinedContent);
  const hasMediaQueries = /@media\s/.test(combinedContent);

  return {
    filePath: fileInfo.relativePath,
    classNames,
    cssVariables,
    selectors,
    category: fileInfo.category,
    hasAnimations,
    hasMediaQueries,
  };
}

// ============================================================
// CSS-in-JS 检测
// ============================================================

function extractCssInJsInfo(
  content: string,
  fileInfo: FileInfo
): StyleInfo {
  const classNames: string[] = [];
  const cssVariables: string[] = [];
  const selectors: string[] = [];

  // styled-components: styled.div`...`
  const styledRegex = /styled\.\w+\s*`([\s\S]*?)`/g;
  let match: RegExpExecArray | null;
  while ((match = styledRegex.exec(content)) !== null) {
    if (match[1]) {
      classNames.push(...extractClassNames(match[1]));
      cssVariables.push(...extractCssVariables(match[1]));
    }
  }

  // emotion: css`...`
  const cssTagRegex = /(?:css|keyframes)\s*`([\s\S]*?)`/g;
  while ((match = cssTagRegex.exec(content)) !== null) {
    if (match[1]) {
      classNames.push(...extractClassNames(match[1]));
      cssVariables.push(...extractCssVariables(match[1]));
    }
  }

  // StyleSheet.create (React Native)
  const ssCreateRegex = /StyleSheet\.create\s*\(\s*\{([\s\S]*?)\}\s*\)/g;
  while ((match = ssCreateRegex.exec(content)) !== null) {
    if (match[1]) {
      // 提取 key 作为样式名
      const keyRegex = /(\w+)\s*:/g;
      let km: RegExpExecArray | null;
      while ((km = keyRegex.exec(match[1])) !== null) {
        if (km[1]) classNames.push(km[1]);
      }
    }
  }

  const hasAnimations = /keyframes\s*`/.test(content);
  const hasMediaQueries = /@media\s/.test(content);

  return {
    filePath: fileInfo.relativePath,
    classNames: [...new Set(classNames)],
    cssVariables: [...new Set(cssVariables)],
    selectors: [...new Set(selectors)],
    category: fileInfo.category,
    hasAnimations,
    hasMediaQueries,
  };
}

// ============================================================
// 提取辅助函数
// ============================================================

/** 从 CSS 内容中提取类名（使用 css-tree AST 解析，不能解析时降级正则） */
function extractClassNames(content: string): string[] {
  const names = new Set<string>();

  // AST 解析（精确）
  try {
    const ast = csstree.parse(content, { positions: false, context: 'stylesheet' });
    csstree.walk(ast, (node: any) => {
      if (node.type === 'ClassSelector' && node.name && !node.name.startsWith('-') && node.name.length > 1) {
        names.add(node.name);
      }
    });
    return [...names];
  } catch {
    // css-tree 无法解析 SCSS/Less 特殊语法时降级到正则
  }

  // 降级：正则提取（处理 SCSS 语法）
  const classRegex = /\.([\w-]+)\s*(?:\{|,|>|\s|\.|:)/g;
  let match: RegExpExecArray | null;
  while ((match = classRegex.exec(content)) !== null) {
    if (match[1] && !match[1].startsWith('-') && match[1].length > 1) names.add(match[1]);
  }
  const ampersandRegex = /&([\w-]+)\s*(?:\{|\,)/g;
  while ((match = ampersandRegex.exec(content)) !== null) {
    if (match[1] && !match[1].startsWith('-') && match[1].length > 1) names.add(match[1]);
  }
  const extendRegex = /@extend\s+\.([\w-]+)/g;
  while ((match = extendRegex.exec(content)) !== null) {
    if (match[1] && !match[1].startsWith('-')) names.add(match[1]);
  }
  return [...names];
}

/** 提取 CSS 自定义属性（变量） */
function extractCssVariables(content: string): string[] {
  const vars = new Set<string>();

  try {
    const ast = csstree.parse(content, { positions: false, context: 'stylesheet' });
    csstree.walk(ast, (node: any) => {
      if (node.type === 'Declaration' && node.property && node.property.startsWith('--') && !node.property.startsWith('---')) {
        vars.add(node.property);
      }
    });
    if (vars.size > 0) return [...vars];
  } catch { /* 降级到正则 */ }

  const varRegex = /(--[\w-]+)\s*:/g;
  let match: RegExpExecArray | null;
  while ((match = varRegex.exec(content)) !== null) {
    if (match[1]) vars.add(match[1]);
  }
  return [...vars];
}

/** 提取所有 CSS 选择器（简化版） */
function extractSelectors(content: string): string[] {
  const selectors: string[] = [];

  try {
    const ast = csstree.parse(content, { positions: false, context: 'stylesheet' });
    csstree.walk(ast, (node: any) => {
      if (node.type === 'Selector') {
        // 将选择器序列转为文本
        let text = '';
        csstree.walk(node, (child: any) => {
          if (child.type === 'ClassSelector') text += '.' + child.name;
          else if (child.type === 'IdSelector') text += '#' + child.name;
          else if (child.type === 'TypeSelector') text += child.name;
          else if (child.type === 'PseudoClassSelector') text += ':' + child.name;
          else if (child.type === 'PseudoElementSelector') text += '::' + child.name;
          else if (child.type === 'AttributeSelector') text += '[' + child.name + ']';
          else if (child.type === 'Combinator') text += ' ' + child.name + ' ';
          else if (child.type === 'WhiteSpace') text += ' ';
        });
        if (text && text.length < 200) selectors.push(text);
      }
    });
    return [...new Set(selectors)];
  } catch { /* 降级到正则 */ }

  const ruleRegex = /^([^@/\n{]+)\s*\{/gm;
  let rMatch: RegExpExecArray | null;
  while ((rMatch = ruleRegex.exec(content)) !== null) {
    const sel = rMatch[1]?.trim();
    if (sel && sel.length < 200) selectors.push(sel);
  }
  return [...new Set(selectors)];
}

// ============================================================
// 类名搜索
// ============================================================

/**
 * 在项目中搜索某个 CSS 类名的定义和使用位置
 * @param className 要搜索的类名
 * @param allFiles 所有文件列表
 * @param styleInfos 已提取的样式信息
 * @param rootDir 项目根目录（用于读取文件内容精确判断使用）
 */
export async function searchClassName(
  className: string,
  allFiles: FileInfo[],
  styleInfos: Map<string, StyleInfo>,
  rootDir: string,
  useRegex = false
): Promise<StyleSearchResult> {
  const definitions: Array<{ file: string; line: number }> = [];
  const usages: Array<{ file: string; line: number }> = [];
  const escapedName = useRegex ? className : escapeRegex(className);

  // 在样式定义中查找（正则或精确匹配）
  const namePattern = useRegex ? new RegExp(className, 'i') : null;
  for (const [filePath, info] of styleInfos) {
    // 精确模式：先快速过滤 classNames 列表（支持前缀匹配）
    if (!useRegex) {
      const exactMatch = info.classNames.includes(className);
      const prefixMatch = info.classNames.some((n) => n.startsWith(className + '-') || n === className);
      if (!exactMatch && !prefixMatch) continue;
    }
    // 正则模式：扫描文件内容
    if (useRegex && !info.classNames.some((n) => namePattern!.test(n))) continue;

    try {
      const fullPath = path.resolve(rootDir, filePath);
      const content = await fs.promises.readFile(fullPath, 'utf-8');

      const lines = content.split('\n');
      const foundLines = new Set<number>();

      // 尝试 css-tree AST 获取精确行号
      try {
        const ast = csstree.parse(content, { positions: true, context: 'stylesheet' } as any);
        csstree.walk(ast, (node: any) => {
          if (node.type === 'ClassSelector') {
            if (useRegex ? namePattern!.test(node.name) : node.name === className) {
              if (node.loc) foundLines.add(node.loc.start.line);
            }
          }
        });
      } catch {
        for (let i = 0; i < lines.length; i++) {
          if (new RegExp(`\\.${escapedName}(?:\\s|,|>|\\s|\\{|::|\\[)`, 'i').test(lines[i]!)) {
            foundLines.add(i + 1);
          }
        }
      }

      for (const line of foundLines) {
        definitions.push({ file: filePath, line });
      }
    } catch {
      definitions.push({ file: filePath, line: 0 });
    }
  }

  // 在源码文件中精确搜索类名的使用（读文件内容按行匹配）
  const usagePattern = new RegExp(
    `(?:class\\s*[=:]\\s*["'\`{]?[^"'\`}]*${escapedName}[^"'\`}]*["'\`}]?|className\\s*=\\s*["'\`{][^"'\`}]*${escapedName})`,
    'i'
  );

  for (const file of allFiles) {
    const ext = path.extname(file.relativePath).toLowerCase();
    if (['.css', '.scss', '.less', '.sass', '.styl'].includes(ext)) continue;
    if (definitions.some((d) => d.file === file.relativePath)) continue;

    try {
      const content = await fs.promises.readFile(file.path, 'utf-8');
      const lines = content.split('\n');

      for (let i = 0; i < lines.length; i++) {
        if (usagePattern.test(lines[i]!)) {
          usages.push({ file: file.relativePath, line: i + 1 });
        }
      }
    } catch {
      // 无法读取则跳过
    }
  }

  return {
    className,
    definitions,
    usages,
  };
}

/** 转义正则特殊字符 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 批量分析项目中所有样式
 * @param files 文件列表
 * @param styleFilesOnly 是否只分析样式文件
 */
export async function analyzeAllStyles(
  files: FileInfo[],
  styleFilesOnly = false
): Promise<Map<string, StyleInfo>> {
  const results = new Map<string, StyleInfo>();
  const targets = styleFilesOnly
    ? files.filter((f) => {
        const ext = path.extname(f.relativePath).toLowerCase();
        return ['.css', '.scss', '.less', '.sass', '.styl'].includes(ext);
      })
    : files.filter((f) => {
        const ext = path.extname(f.relativePath).toLowerCase();
        return (
          ['.css', '.scss', '.less', '.sass', '.styl', '.vue'].includes(ext) ||
          (['.tsx', '.jsx'].includes(ext))
        );
      });

  const promises = targets.map(async (file) => {
    try {
      const info = await analyzeStyles(file);
      results.set(file.relativePath, info);
    } catch {
      // 跳过分析失败的文件
    }
  });

  await Promise.all(promises);
  return results;
}
