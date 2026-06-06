// ============================================================
// ast-analyzer.ts — AST 精确分析模块
// 使用 @babel/parser 和 @vue/compiler-sfc 进行精确源码分析
// 懒加载 parser，仅 useAst=true 时引入
// ============================================================

import path from 'node:path';
import type { AnalysisResult, FileCategory, PropInfo, StoreInfo } from './types.js';

// 使用 any 类型避免复杂的类型推导问题
// 这些 parser 在运行时才懒加载，类型安全依靠测试保证
/* eslint-disable @typescript-eslint/no-explicit-any */

let babelParser: any = null;
let babelTraverse: any = null;
let vueCompilerSfc: any = null;

/** 懒加载所有 parser */
async function ensureParsers(): Promise<void> {
  if (!babelParser) {
    const [bp, btModule, vcs] = await Promise.all([
      import('@babel/parser'),
      import('@babel/traverse'),
      import('@vue/compiler-sfc'),
    ]);
    babelParser = bp;
    // @babel/traverse 在 ESM 上下文中动态导入时导出结构复杂：
    //   btModule.default = object (含 Hub, NodePath)
    //   btModule.default.default = function ✅ (真正的 traverse)
    // 兜底探测所有常见模式
    babelTraverse = resolveBabelTraverse(btModule);
    vueCompilerSfc = vcs;
  }
}

/** 从不同导入形态中解析出 @babel/traverse 的实际函数 */
function resolveBabelTraverse(module: any): any {
  // 候选列表：按可能性从高到低
  const candidates = [
    module?.default?.default,   // CJS → ESM 动态导入: { default: { default: fn } }
    module?.default,            // 原生 ESM: { default: fn }
    module?.traverse,           // 命名导出
    module,                     // 函数本身
  ];
  for (const c of candidates) {
    if (typeof c === 'function') return c;
  }
  console.error('[ast-analyzer] 无法解析 @babel/traverse 导出，AST 模式不可用');
  return null;
}

/**
 * 使用 AST 分析文件内容
 * @param content 文件完整内容
 * @param relativePath 相对路径
 * @param category 文件分类
 */
export async function analyzeWithAST(
  content: string,
  relativePath: string,
  category: FileCategory
): Promise<AnalysisResult> {
  await ensureParsers();

  if (!content.trim()) {
    return emptyResult();
  }

  const ext = path.extname(relativePath).toLowerCase();

  if (ext === '.vue') {
    return analyzeVueSFC(content, relativePath, category);
  }

  return analyzeScript(content, ext, relativePath, category);
}

// ============================================================
// Vue SFC 分析
// ============================================================

function analyzeVueSFC(
  content: string,
  relativePath: string,
  category: FileCategory
): AnalysisResult {
  const parsed = vueCompilerSfc.parse(content);
  const { descriptor } = parsed;

  const imports: string[] = [];
  const localImports: string[] = [];
  const exports: string[] = [];
  const dependencies: string[] = [];
  let componentName: string | undefined;
  let hasStyle = !!descriptor.styles.length;
  const props: PropInfo[] = [];
  const emits: string[] = [];
  const cssClassNames: string[] = [];
  let componentReferences: string[] | undefined;

  // 从 template 中提取 CSS 类名
  if (descriptor.template?.content) {
    const templateContent = descriptor.template.content;
    // class="xxx" 和 :class="xxx"
    const classAttrRegex = /(?:\sclass=|\s:class=)["'{]([^"'}\s]+)["'}]\s/g;
    let cm: RegExpExecArray | null;
    while ((cm = classAttrRegex.exec(templateContent)) !== null) {
      if (cm[1] && !cm[1].startsWith('{') && !cm[1].includes('?')) {
        const names = cm[1].split(/\s+/);
        for (const n of names) {
          if (n && !n.includes('(') && !n.includes('.')) cssClassNames.push(n);
        }
      }
    }
  }

  // 分析 <script> 或 <script setup>
  const scriptContent = descriptor.script?.content || descriptor.scriptSetup?.content || '';

  if (scriptContent) {
    const parsedScript = babelParser.parse(scriptContent, {
      sourceType: 'module',
      plugins: [
        'typescript',
        descriptor.scriptSetup ? 'decorators' : undefined,
      ].filter(Boolean),
    });

    const scopeImports = new Set<string>();
    const scopeLocalImports = new Set<string>();
    const scopeDeps = new Set<string>();
    const scopeExports = new Set<string>();

    if (typeof babelTraverse !== 'function') {
      throw new Error('@babel/traverse 加载失败，AST 模式不可用');
    }

    babelTraverse(parsedScript, {
      // Import 声明
      ImportDeclaration(nodePath: any) {
        const source = nodePath.node.source.value;
        if (typeof source === 'string') {
          scopeImports.add(source);
          if (source.startsWith('.') || source.startsWith('/') || source.startsWith('@/') || source.startsWith('~/')) {
            scopeLocalImports.add(source);
          } else {
            scopeDeps.add(source);
          }
        }
      },
      // export 声明
      ExportNamedDeclaration(nodePath: any) {
        const node = nodePath.node;
        if (node.declaration) {
          if (node.declaration.type === 'VariableDeclaration') {
            for (const decl of node.declaration.declarations) {
              if (decl.id.type === 'Identifier') {
                scopeExports.add(decl.id.name);
              }
            }
          } else if (
            node.declaration.type === 'FunctionDeclaration' ||
            node.declaration.type === 'ClassDeclaration'
          ) {
            if (node.declaration.id?.name) {
              scopeExports.add(node.declaration.id.name);
            }
          } else if (
            node.declaration.type === 'TSInterfaceDeclaration' ||
            node.declaration.type === 'TSTypeAliasDeclaration'
          ) {
            if (node.declaration.id.name) {
              scopeExports.add(node.declaration.id.name);
            }
          }
        }
        // export { ... }
        if (node.specifiers) {
          for (const spec of node.specifiers) {
            if (spec.exported.type === 'Identifier') {
              scopeExports.add(spec.exported.name);
            }
          }
        }
      },
      // export default → vue options / defineComponent
      ExportDefaultDeclaration(nodePath: any) {
        const node = nodePath.node;
        // defineComponent({ name: 'xxx' })
        if (
          node.declaration.type === 'CallExpression' &&
          (node.declaration.callee as { name?: string }).name === 'defineComponent'
        ) {
          const arg = node.declaration.arguments[0];
          if (arg?.type === 'ObjectExpression') {
            for (const prop of arg.properties) {
              if (prop.type === 'ObjectProperty') {
                const keyName = (prop.key as { name?: string }).name;
                if (keyName === 'name' && prop.value.type === 'StringLiteral') {
                  componentName = prop.value.value;
                }
                // props 提取（Options API）
                if (keyName === 'props' && prop.value.type === 'ObjectExpression') {
                  for (const p of prop.value.properties) {
                    if (p.type === 'ObjectProperty') {
                      const pName = (p.key as { name?: string }).name;
                      if (pName && p.value.type === 'ObjectExpression') {
                        const info: PropInfo = { name: pName };
                        for (const attr of p.value.properties) {
                          const attrKey = (attr.key as { name?: string }).name;
                          if (attrKey === 'type' && attr.value.type === 'Identifier') info.type = attr.value.name;
                          if (attrKey === 'required' && attr.value.type === 'BooleanLiteral') info.required = attr.value.value;
                          if (attrKey === 'default') info.default = extractLiteralValue(attr.value);
                        }
                        props.push(info);
                      }
                    }
                  }
                }
                // emits 提取（Options API）
                if (keyName === 'emits' && prop.value.type === 'ArrayExpression') {
                  for (const el of prop.value.elements) {
                    if (el?.type === 'StringLiteral') emits.push(el.value);
                  }
                }
              }
            }
          }
        }
        scopeExports.add('default');
      },
    });

      // script setup: 提取 defineProps / defineEmits
    if (descriptor.scriptSetup) {
      // defineProps<{ ... }>() 或 defineProps({ ... })
      const definePropsMatch = scriptContent.match(/defineProps\s*[<({]\s*\{([\s\S]*?)\}\s*[)>]/);
      if (definePropsMatch) {
        const propsBlock = definePropsMatch[1]!;
        const propDeclRegex = /(\w+)\s*[?:]\s*([^;\n]+?)(?:\s*[,}\n]|$)/g;
        let pm: RegExpExecArray | null;
        while ((pm = propDeclRegex.exec(propsBlock)) !== null) {
          const pName = pm[1]!;
          const pType = pm[2]!.trim().split('//')[0]!.trim();
          if (pName && pName !== '//') {
            props.push({ name: pName, type: pType || undefined });
          }
        }
      }
      // defineEmits<{ ... }>() 或 defineEmits(['...'])
      const defineEmitsMatch = scriptContent.match(/defineEmits\s*\(\s*\[([\s\S]*?)\]\s*\)/);
      if (defineEmitsMatch) {
        const emitItems = defineEmitsMatch[1]!;
        const emitRegex = /['"](\w+)['"]/g;
        let em: RegExpExecArray | null;
        while ((em = emitRegex.exec(emitItems)) !== null) {
          if (em[1]) emits.push(em[1]);
        }
      }
    }

    // components: {} 注册检测
    const componentsMatch = scriptContent.match(/components\s*:\s*\{([^}]+)\}/);
    if (componentsMatch) {
      const compNames = componentsMatch[1]!
        .split(',')
        .map((s: string) => s.trim().split(/\s*:\s*/)?.[1]?.trim() || s.trim())
        .filter(Boolean);
      if (compNames.length > 0) {
        // 建立 符号名→模块路径 映射
        const importMap = new Map<string, string>();
        for (const imp of imports) {
          // 反向查找 import 语句中的映射关系（已从 AST 中收集的 import）
          // localImports 和 scopeImports 都不含符号名，需要用正则从原文提取
        }
        // 用和 regex 模式相同的方法从原文提取
        const impRegex = /import\s+(?:\{\s*([^}]+)\s*\}|(\w+))\s+from\s+['"]([^'"]+)['"]/g;
        let im: RegExpExecArray | null;
        while ((im = impRegex.exec(scriptContent)) !== null) {
          const src = im[3]!;
          if (im[1]) {
            for (const spec of im[1].split(',')) {
              const localName = spec.trim().split(/\s+as\s+/)[0]!.trim();
              importMap.set(localName, src);
            }
          } else if (im[2]) {
            importMap.set(im[2], src);
          }
        }
        const refs: string[] = [];
        for (const name of compNames) {
          const importPath = importMap.get(name);
          if (importPath && (importPath.startsWith('.') || importPath.startsWith('@/') || importPath.startsWith('~/'))) {
            refs.push(importPath);
          }
        }
        if (refs.length > 0) componentReferences = refs;
      }
    }

    // 收集结果
    scopeImports.forEach((i) => imports.push(i));
    scopeLocalImports.forEach((i) => localImports.push(i));
    scopeDeps.forEach((d) => dependencies.push(d));
    scopeExports.forEach((e) => exports.push(e));
  }

  if (!componentName) {
    const baseName = path.basename(relativePath, '.vue');
    componentName = toPascalCase(baseName);
  }

  const isComponent = category === 'component' || category === 'page';
  const isPage = category === 'page';
  const summary = generateSummary(scriptContent, componentName, '.vue', relativePath);

  return {
    imports,
    localImports,
    exports,
    componentName,
    summary,
    isComponent,
    isPage,
    hasStyle,
    dependencies,
    props: props.length > 0 ? props : undefined,
    emits: emits.length > 0 ? emits : undefined,
    cssClassNames: cssClassNames.length > 0 ? [...new Set(cssClassNames)] : undefined,
    componentReferences: componentReferences && componentReferences.length > 0 ? componentReferences : undefined,
  };
}

// ============================================================
// JS/TS/JSX/TSX 分析
// ============================================================

function analyzeScript(
  content: string,
  ext: string,
  relativePath: string,
  category: FileCategory
): AnalysisResult {
  const isJSX = ext === '.jsx' || ext === '.tsx';
  const plugins: string[] = [
    'typescript',
    'decorator-legacy',
    'importAssertions',
  ];
  if (isJSX) plugins.push('jsx');

  let ast: any;
  try {
    ast = babelParser.parse(content, {
      sourceType: 'unambiguous',
      plugins,
      errorRecovery: true,
    });
  } catch {
    // AST 解析失败，退回到文件名推断
    const base = path.basename(relativePath, ext);
    return {
      imports: [],
      localImports: [],
      exports: [],
      componentName: base !== 'index' ? toPascalCase(base) : undefined,
      summary: `文件 ${relativePath}`,
      isComponent: category === 'component' || category === 'page',
      isPage: category === 'page',
      hasStyle: false,
      dependencies: [],
    };
  }

  const imports: string[] = [];
  const localImports: string[] = [];
  const dependencies: string[] = [];
  const exports: string[] = [];
  const componentNames: string[] = [];
  const hookNames: string[] = [];
  let hasStyle = false;

  if (typeof babelTraverse !== 'function') {
    throw new Error('@babel/traverse 加载失败，AST 模式不可用');
  }

  babelTraverse(ast, {
    // 导入
    ImportDeclaration(nodePath: any) {
      const source = nodePath.node.source.value;
      if (typeof source === 'string') {
        imports.push(source);
        if (source.startsWith('.') || source.startsWith('/') || source.startsWith('@/') || source.startsWith('~/')) {
          localImports.push(source);
        } else {
          dependencies.push(source);
          // 样式导入检测
          if (/\.(css|scss|less|sass|styl)$/i.test(source)) {
            hasStyle = true;
          }
        }
      }
    },
    // require 调用
    CallExpression(nodePath: any) {
      if (
        nodePath.node.callee.type === 'Identifier' &&
        nodePath.node.callee.name === 'require' &&
        nodePath.node.arguments[0]?.type === 'StringLiteral'
      ) {
        const source = nodePath.node.arguments[0].value;
        imports.push(source);
        if (/\.(css|scss|less|sass|styl)$/i.test(source)) {
          hasStyle = true;
        }
      }
    },
    // 导出
    ExportNamedDeclaration(nodePath: any) {
      const node = nodePath.node;
      if (node.declaration) {
        extractNamesFromDeclaration(node.declaration, exports, componentNames, hookNames);
      }
      if (node.specifiers) {
        for (const spec of node.specifiers) {
          if (spec.exported.type === 'Identifier') {
            exports.push(spec.exported.name);
          }
        }
      }
    },
    ExportDefaultDeclaration(nodePath: any) {
      exports.push('default');
      if (nodePath.node.declaration.type === 'CallExpression' || nodePath.node.declaration.type === 'Identifier') {
        extractComponentFromDefaultExport(nodePath.node.declaration as any, componentNames);
      }
    },
    // 识别 React FC / 函数组件
    VariableDeclarator(nodePath: any) {
      const node = nodePath.node;
      const idName = node.id.type === 'Identifier' ? node.id.name : '';

      if (!idName) return;

      // const Comp: React.FC = (...) => JSX
      // const Comp = (...) => <JSX>
      if (node.init) {
        // 箭头函数
        if (
          node.init.type === 'ArrowFunctionExpression' ||
          node.init.type === 'FunctionExpression'
        ) {
          const body = node.init.body;
          if (
            (body.type === 'JSXElement' || body.type === 'JSXFragment') ||
            (body.type === 'BlockStatement' && containsJSX(body))
          ) {
            componentNames.push(idName);
          }
        }
        // memo(Comp)
        if (
          node.init.type === 'CallExpression' &&
          (node.init.callee as { name?: string }).name === 'memo'
        ) {
          componentNames.push(idName);
        }
        // forwardRef
        if (
          node.init.type === 'CallExpression' &&
          (node.init.callee as { name?: string }).name === 'forwardRef'
        ) {
          componentNames.push(idName);
        }
      }

      // hooks: useXxx
      if (idName.startsWith('use') && /^[A-Z]/.test(idName[3] ?? '')) {
        hookNames.push(idName);
      }
    },
    // FunctionDeclaration: function Comp() { return <JSX> }
    FunctionDeclaration(nodePath: any) {
      const node = nodePath.node;
      if (node.id?.name) {
        const body = node.body;
        if (body.type === 'BlockStatement' && containsJSX(body)) {
          componentNames.push(node.id.name);
        }
      }
    },
  });

  // 如果没找到组件名，用文件名推断
  let componentName: string | undefined;
  if (componentNames.length > 0) {
    componentName = componentNames[0]; // 主组件
  } else {
    const baseName = path.basename(relativePath, ext);
    if (baseName !== 'index') {
      componentName = toPascalCase(baseName);
    }
  }

  const isComponent = componentNames.length > 0 || category === 'component' || category === 'page';
  const isPage = category === 'page';

  // 检测 CSS-in-JS（styled-components, emotion, CSS modules）
  if (
    /styled\.\w+\s*`/.test(content) ||
    /css`/.test(content) ||
    /\bStyleSheet\.create\b/.test(content)
  ) {
    hasStyle = true;
  }

  // 从 JSX 中提取 CSS 类名
  const cssClassNames: string[] = [];
  const classAttrRegex = /className\s*=\s*["'\{]([^"'\}\s]+)["'\}]/g;
  let cm: RegExpExecArray | null;
  while ((cm = classAttrRegex.exec(content)) !== null) {
    if (cm[1] && !cm[1].startsWith('{') && !cm[1].includes('?')) {
      const names = cm[1].split(/\s+/);
      for (const n of names) {
        if (n && !n.includes('(') && !n.includes('.')) cssClassNames.push(n);
      }
    }
  }

  const summary = generateSummary(content, componentName, ext, relativePath);

  return {
    imports: [...new Set(imports)],
    localImports: [...new Set(localImports)],
    exports: [...new Set(exports)],
    componentName,
    summary,
    isComponent,
    isPage,
    hasStyle,
    dependencies: [...new Set(dependencies)],
    cssClassNames: cssClassNames.length > 0 ? [...new Set(cssClassNames)] : undefined,
  };
}

// ============================================================
// AST 遍历辅助函数
// ============================================================

/** 从声明节点提取导出名和组件名 */
function extractNamesFromDeclaration(
  declaration: any,
  exports: string[],
  components: string[],
  hooks: string[]
): void {
  switch (declaration.type) {
    case 'FunctionDeclaration':
    case 'ClassDeclaration':
      if (declaration.id?.name) {
        exports.push(declaration.id.name);
        if (declaration.type === 'FunctionDeclaration') {
          components.push(declaration.id.name);
        }
      }
      break;
    case 'VariableDeclaration':
      for (const declarator of declaration.declarations) {
        if (declarator.id.type === 'Identifier') {
          const name = declarator.id.name;
          exports.push(name);
        }
      }
      break;
    case 'TSInterfaceDeclaration':
    case 'TSTypeAliasDeclaration':
      if (declaration.id.name) exports.push(declaration.id.name);
      break;
    case 'ExportNamedDeclaration':
      // 递归处理嵌套
      if (declaration.declaration) {
        extractNamesFromDeclaration(declaration.declaration, exports, components, hooks);
      }
      break;
  }
}

/** 从 export default 表达式中提取组件名 */
function extractComponentFromDefaultExport(
  expr: any,
  components: string[]
): void {
  // export default defineComponent({ ... })
  // export default React.memo(Comp)
  if (expr.type === 'CallExpression') {
    const callee = expr.callee;
    if (callee.type === 'Identifier' && callee.name === 'defineComponent') {
      const options = expr.arguments[0];
      if (options?.type === 'ObjectExpression') {
        for (const prop of options.properties) {
          if (
            prop.type === 'ObjectProperty' &&
            'name' in prop.key &&
            (prop.key as { name: string }).name === 'name' &&
            prop.value.type === 'StringLiteral'
          ) {
            components.push(prop.value.value);
          }
        }
      }
    }
  }
}

/** 判断 BlockStatement 中是否包含 JSX */
function containsJSX(body: any): boolean {
  for (const stmt of body.body) {
    if (stmt.type === 'ReturnStatement' && stmt.argument) {
      if (stmt.argument.type === 'JSXElement' || stmt.argument.type === 'JSXFragment') {
        return true;
      }
    }
  }
  return false;
}

// ============================================================
// 摘要生成（复用于 AST 模式）
// ============================================================

function generateSummary(
  content: string,
  componentName: string | undefined,
  ext: string,
  relativePath: string
): string {
  const commentMatch = content.match(
    /\/\*\*[\s\S]*?\*\/|<!--[\s\S]*?-->|\/\/.*$|#.*$/m
  );
  const comment = commentMatch?.[0]
    ?.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|\/\/|#/g, '')
    ?.trim()
    ?.slice(0, 150);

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

  if (/\b(?:request|axios|fetch|http)\b/i.test(content) && /\b(?:get|post|put|delete)\b/i.test(content)) {
    parts.push('| API 接口模块');
  }
  if (/\bcreateRouter|createBrowserRouter|Routes\b/.test(content)) {
    parts.push('| 路由配置');
  }
  if (/\b(?:createStore|defineStore|useStore|createSlice|configureStore)\b/.test(content)) {
    parts.push('| 状态管理');
  }
  if (/\b(?:useEffect|onMounted|computed|watch)\b/.test(content)) {
    parts.push('| Hooks/Composables');
  }
  if (/\b(?:type|interface)\s+\w+/.test(content) && /\b(?:Props|Emits|State)\b/.test(content)) {
    parts.push('| 类型定义');
  }

  if (comment && !comment.includes(componentName ?? '')) {
    parts.push(comment.slice(0, 100));
  }

  const summary = parts.join(' ').trim().slice(0, 200);
  return summary || `文件 ${relativePath}`;
}

function toPascalCase(str: string): string {
  return str
    .replace(/[-_./\\]/g, ' ')
    .split(/\s+/)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join('');
}

function emptyResult(): AnalysisResult {
  return {
    imports: [],
    localImports: [],
    exports: [],
    summary: '（空文件）',
    isComponent: false,
    isPage: false,
    hasStyle: false,
    dependencies: [],
  };
}

/**
 * 提取字面量的字符串表示（用于 props.default 等）
 */
function extractLiteralValue(node: any): string | undefined {
  switch (node.type) {
    case 'StringLiteral': return `'${node.value}'`;
    case 'NumericLiteral': return String(node.value);
    case 'BooleanLiteral': return String(node.value);
    case 'Identifier': return node.name;
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return '(function)';
    case 'ArrayExpression':
      return `[${node.elements.map((e: any) => extractLiteralValue(e)).filter(Boolean).join(', ')}]`;
    case 'ObjectExpression':
      return '{...}';
    case 'NullLiteral': return 'null';
    default: return undefined;
  }
}
