// ============================================================
// mcp-project-analyzer — 类型定义
// ============================================================

/** 文件分类 */
export type FileCategory =
  | 'component'    // Vue SFC / React 组件
  | 'page'         // 页面 (pages/, views/)
  | 'store'        // 状态管理
  | 'api'          // API 接口
  | 'route'        // 路由定义
  | 'hook'         // Hooks / Composables
  | 'util'         // 工具函数
  | 'style'        // 样式文件
  | 'config'       // 配置文件
  | 'type'         // 类型定义
  | 'plugin'       // 插件
  | 'middleware'   // 中间件
  | 'layout'       // 布局组件
  | 'asset'        // 静态资源
  | 'locale'       // 国际化
  | 'directive'    // 自定义指令
  | 'other';       // 其他

/** 原始文件信息 */
export interface FileInfo {
  path: string;
  relativePath: string;
  size: number;
  mtimeMs: number;
  category: FileCategory;
}

/** 单文件分析结果（已缓存） */
export interface AnalysisResult {
  imports: string[];
  localImports: string[]; // 项目内相对/绝对导入
  exports: string[];
  componentName?: string;
  summary: string;
  isComponent: boolean;
  isPage: boolean;
  hasStyle: boolean;
  dependencies: string[];
  // ---- 增强字段 ----
  /** Vue Props 定义（组件名 -> 类型） */
  props?: PropInfo[];
  /** Vue Emits 定义 */
  emits?: string[];
  /** 使用的 CSS 类名列表（从 template 中提取） */
  cssClassNames?: string[];
  /** 引用的其他项目文件（解析后的绝对/相对路径） */
  resolvedLocalImports?: string[];
  /** Vue components 注册的组件文件路径（components: { Xxx } → 映射到的 .vue 文件） */
  componentReferences?: string[];
}

/** 组件 Props 信息 */
export interface PropInfo {
  name: string;
  type?: string;
  required?: boolean;
  default?: string;
  description?: string;
}

/** 缓存条目 */
export interface CacheEntry {
  result: AnalysisResult;
  mtimeMs: number;
}

/** 组件信息 */
export interface ComponentInfo {
  name: string;
  path: string;
  category: FileCategory;
  summary: string;
}

/** 项目类型 */
export type ProjectFramework = 'vue' | 'react' | 'nuxt' | 'next' | 'uni-app' | 'mini-program' | 'unknown';

/** 路由系统类型 */
export type RouteSystem = 'vue-router' | 'react-router' | 'pages-json' | 'app-json' | 'none';

/** 路由信息 */
export interface RouteInfo {
  path: string;
  component: string;
  name?: string;
  children?: RouteInfo[];
}

/** 状态管理信息 */
export interface StoreInfo {
  name: string;
  path: string;
  storeType: string; // pinia, vuex, redux, zustand, etc.
  // ---- 新增 ----
  /** Store 中的状态字段 */
  stateKeys?: string[];
  /** Store 中的 getters */
  getters?: string[];
  /** Store 中的 actions/mutations */
  actions?: string[];
}

/** 页面信息 */
export interface PageInfo {
  name: string;
  path: string;
  route?: string;
}

// ============================================================
// 新增：依赖关系图类型
// ============================================================

/** 单个节点的引用信息 */
export interface DepNode {
  /** 文件相对路径 */
  path: string;
  /** 此文件导入的其他项目文件 */
  imports: string[];
  /** 哪些文件导入了此文件 */
  importedBy: string[];
  /** 文件分类 */
  category: FileCategory;
  /** 组件名（若有） */
  componentName?: string;
}

/** 完整的依赖关系图 */
export interface DepGraph {
  /** 节点映射：relativePath -> DepNode */
  nodes: Map<string, DepNode>;
  /** 孤立文件（没有被任何文件引用，也不引用其他文件） */
  isolatedFiles: string[];
  /** 循环依赖列表 */
  cycles: string[][];
}

/** pages.json 路由注册信息（uni-app / 小程序） */
export interface PagesJsonInfo {
  /** 页面路径列表（如 ["pages/index/index", "pages/user/detail"]） */
  pages: string[];
  /** subPackages 中的页面路径 */
  subPages: string[];
  /** 所有页面路径（pages + subPages）的完整列表 */
  allPages: string[];
}

// ============================================================
// 新增：样式分析类型
// ============================================================

/** 提取的样式信息 */
export interface StyleInfo {
  /** 文件路径 */
  filePath: string;
  /** 定义的 CSS 类名 */
  classNames: string[];
  /** CSS 自定义属性（变量） */
  cssVariables: string[];
  /** CSS 选择器 */
  selectors: string[];
  /** 文件分类 */
  category: FileCategory;
  /** 是否包含动画/keyframes */
  hasAnimations: boolean;
  /** 是否包含媒体查询 */
  hasMediaQueries: boolean;
}

/** 样式搜索结果 */
export interface StyleSearchResult {
  className: string;
  /** 定义此 class 的文件（含行号） */
  definitions: Array<{ file: string; line: number }>;
  /** 使用此 class 的文件（含行号） */
  usages: Array<{ file: string; line: number }>;
}

// ============================================================
// 新增：配置文件分析
// ============================================================

/** 项目配置摘要 */
export interface ConfigSummary {
  /** 技术栈配置 */
  framework?: Record<string, string>;
  /** 构建工具配置 */
  buildTool?: Record<string, string>;
  /** 代码规范 */
  lintConfig?: Record<string, string>;
  /** 环境变量 */
  envVars?: string[];
  /** TypeScript 配置关键字段 */
  tsConfig?: {
    strict: boolean;
    target: string;
    module: string;
    paths?: Record<string, string[]>;
  };
}

// ============================================================
// 新增：死代码检测
// ============================================================

/** 潜在的未使用导出 */
export interface DeadExport {
  /** 文件路径 */
  filePath: string;
  /** 导出名称 */
  exportName: string;
  /** 导出类型（default / named） */
  exportType: 'default' | 'named';
  /** 文件分类 */
  category: FileCategory;
  /** 置信度：1.0=高（已过二次验证确认无引用）, 0.7=中（knip 检测但未验证）, 0.3=低（自研降级检测） */
  confidence?: number;
  /** 可能的使用（跨文件模糊匹配） */
  possibleUsages?: string[];
}

// ============================================================
// 项目摘要（扩展）
// ============================================================

/** 项目摘要 */
export interface ProjectSummary {
  name: string;
  type: ProjectFramework;
  routeSystem: RouteSystem;
  uiLibraries: string[];
  rootDir: string;
  totalFiles: number;
  categorizedFiles: number;
  fileCounts: Record<FileCategory, number>;
  components: ComponentInfo[];
  pages: PageInfo[];
  routes: RouteInfo[];
  stores: StoreInfo[];
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  modules: ModuleGroup[];
  structure: string; // 目录树文本
  generatedAt: number;
  // ---- 新增 ----
  /** 依赖图 */
  depGraph?: DepGraph;
  /** 死代码列表 */
  deadExports?: DeadExport[];
  /** 配置摘要 */
  configSummary?: ConfigSummary;
  /** 样式汇总统计 */
  styleStats?: {
    totalClassNames: number;
    totalCssVariables: number;
    filesWithAnimations: number;
  };
  /** 分析耗时（毫秒） */
  analysisTimeMs?: number;
}

/** 模块分组 */
export interface ModuleGroup {
  category: FileCategory;
  files: ComponentInfo[];
}

/** 详细模块信息 */
export interface ModuleDetail {
  relativePath: string;
  category: FileCategory;
  content: string;
  analysis: AnalysisResult;
}

/** MCP 工具参数 */
export interface AnalyzeProjectParams {
  projectPath?: string;
  maxDepth?: number;
  useAst?: boolean;
  /** 是否启用深度分析（引用图、死代码检测等），默认 false */
  deepAnalysis?: boolean;
}

/** MCP 工具参数：分析特定文件 */
export interface AnalyzeSpecificParams {
  projectPath?: string;
  files: string[];
  useAst?: boolean;
}

/** MCP 工具参数：分析依赖 */
export interface AnalyzeDependencyParams {
  projectPath?: string;
  /** 要分析的文件路径（相对于项目根目录） */
  filePath?: string;
  /** 查询方向：import(导入了什么) / importedBy(被谁导入) / both(双向) */
  direction?: 'import' | 'importedBy' | 'both';
  /** 递归深度，默认 1 */
  depth?: number;
  /** 是否检测循环依赖 */
  detectCycles?: boolean;
  /** 是否列出孤立文件 */
  listIsolated?: boolean;
}

/** MCP 工具参数：死代码检测 */
export interface FindDeadCodeParams {
  projectPath?: string;
  /** 只检测特定分类 */
  category?: FileCategory;
  /** 最小置信度阈值 */
  minConfidence?: number;
}

/** MCP 工具参数：样式分析 */
export interface AnalyzeStylesParams {
  projectPath?: string;
  /** 要搜索的 CSS 类名 */
  searchClassName?: string;
  /** 是否列出所有样式文件 */
  listAll?: boolean;
}
