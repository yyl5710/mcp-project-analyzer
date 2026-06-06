// ============================================================
// scanner.ts — 项目文件扫描器
// 功能：递归扫描目录、遵守 .gitignore、文件分类、元数据收集
// 性能优化：使用 parallel 异步遍历、跳过无关目录
// ============================================================

import fs from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';

import type { FileInfo, FileCategory, PagesJsonInfo, ProjectFramework, RouteSystem } from './types.js';

/** 默认忽略的目录和文件（glob 模式） */
const DEFAULT_IGNORE = [
  '**/node_modules/**',
  '**/.git/**',
  '**/.svn/**',
  '**/.hg/**',
  '**/dist/**',
  '**/.next/**',
  '**/.nuxt/**',
  '**/out/**',
  '**/build/**',
  '**/.cache/**',
  '**/coverage/**',
  '**/.nyc_output/**',
  '**/*.log',
  '**/*.lock',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/.DS_Store',
  '**/Thumbs.db',
];

/** 按目录名分类的映射 */
const DIRECTORY_CATEGORIES: Record<string, FileCategory> = {
  components: 'component',
  pages: 'page',
  views: 'page',
  store: 'store',
  stores: 'store',
  vuex: 'store',
  pinia: 'store',
  redux: 'store',
  mobx: 'store',
  zustand: 'store',
  api: 'api',
  apis: 'api',
  service: 'api',
  services: 'api',
  router: 'route',
  route: 'route',
  routes: 'route',
  hooks: 'hook',
  composables: 'hook',
  utils: 'util',
  helpers: 'util',
  lib: 'util',
  utilities: 'util',
  types: 'type',
  interfaces: 'type',
  plugin: 'plugin',
  plugins: 'plugin',
  middleware: 'middleware',
  middlewares: 'middleware',
  layouts: 'layout',
  layout: 'layout',
  assets: 'asset',
  public: 'asset',
  static: 'asset',
  locales: 'locale',
  i18n: 'locale',
  directives: 'directive',
  styles: 'style',
  css: 'style',
  scss: 'style',
  less: 'style',
};

/** 按文件扩展名分类 */
const EXTENSION_CATEGORIES: Record<string, FileCategory> = {
  '.vue': 'component',
  '.tsx': 'component',
  '.jsx': 'component',
};

/** 源码文件扩展名 */
const SOURCE_EXTENSIONS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.vue',
  '.css', '.scss', '.sass', '.less', '.styl',
  '.json', '.yaml', '.yml', '.toml',
  '.md', '.html',
]);

/**
 * 扫描项目目录（基于 fast-glob，自动遵守 .gitignore）
 * @param rootDir 项目根目录
 * @param maxDepth 最大递归深度，默认 20
 */
export async function scanProject(
  rootDir: string,
  maxDepth = 20
): Promise<{ files: FileInfo[]; fileGroups: Map<FileCategory, FileInfo[]> }> {
  const files: FileInfo[] = [];
  const fileGroups = new Map<FileCategory, FileInfo[]>();

  // 构建 glob 模式（源码扩展名）
  const patterns = [
    '**/*.js', '**/*.jsx', '**/*.ts', '**/*.tsx', '**/*.vue',
    '**/*.css', '**/*.scss', '**/*.sass', '**/*.less', '**/*.styl',
    '**/*.json', '**/*.yaml', '**/*.yml', '**/*.toml',
    '**/*.md', '**/*.html',
  ];

  // 加载 .gitignore 附加忽略
  const ignorePatterns = [...DEFAULT_IGNORE];
  try {
    const gitignorePath = path.join(rootDir, '.gitignore');
    const gitignoreContent = await fs.promises.readFile(gitignorePath, 'utf-8');
    const gitPatterns = gitignoreContent
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    // prepend **/ to gitignore patterns to make them recursive
    for (const p of gitPatterns) {
      ignorePatterns.push(p.startsWith('/') ? `**${p}` : `**/${p}`);
    }
  } catch {
    // 没有 .gitignore 不影响
  }

  // fast-glob 快速扫描
  const entries = await fg(patterns, {
    cwd: rootDir,
    ignore: ignorePatterns,
    deep: maxDepth,
    onlyFiles: true,
    absolute: false,
    dot: false,
    stats: true,
  });

  // 转换为 FileInfo
  for (const entry of entries) {
    const relativePath = entry.path.replace(/\\/g, '/');
    const absPath = path.resolve(rootDir, relativePath);
    const fileName = path.basename(relativePath);
    const stats = entry.stats!;

    files.push({
      path: absPath,
      relativePath,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      category: categorizeFile(relativePath, fileName),
    });
  }

  // 分组
  for (const file of files) {
    const group = fileGroups.get(file.category) ?? [];
    group.push(file);
    fileGroups.set(file.category, group);
  }

  return { files, fileGroups };
}

/**
 * 根据路径和文件名分类文件
 */
function categorizeFile(relativePath: string, fileName: string): FileCategory {
  const parts = relativePath.replace(/\\/g, '/').split('/');

  // 按文件扩展名分类
  const ext = path.extname(fileName).toLowerCase();
  const extCategory = EXTENSION_CATEGORIES[ext];
  if (extCategory) return extCategory;

  // 按目录名分类（从最深目录开始匹配）
  for (let i = parts.length - 1; i >= 0; i--) {
    const dir = parts[i]?.toLowerCase();
    if (dir && DIRECTORY_CATEGORIES[dir]) {
      return DIRECTORY_CATEGORIES[dir]!;
    }
  }

  // 按文件名模式分类
  const lowerName = fileName.toLowerCase();
  if (lowerName.endsWith('.config.ts') || lowerName.endsWith('.config.js') ||
      lowerName.endsWith('.config.json') || lowerName.startsWith('env.') ||
      lowerName === '.env' || lowerName.includes('.config.')) {
    return 'config';
  }
  if (lowerName.endsWith('.d.ts')) return 'type';
  if (lowerName.endsWith('.css') || lowerName.endsWith('.scss') ||
      lowerName.endsWith('.less') || lowerName.endsWith('.sass') ||
      lowerName.endsWith('.styl')) {
    return 'style';
  }

  return 'other';
}

/**
 * 获取项目的 package.json 信息
 */
export async function getProjectPackageInfo(rootDir: string): Promise<{
  name: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
}> {
  try {
    const pkgPath = path.join(rootDir, 'package.json');
    const content = await fs.promises.readFile(pkgPath, 'utf-8');
    const pkg = JSON.parse(content);
    return {
      name: pkg.name || path.basename(rootDir),
      dependencies: pkg.dependencies || {},
      devDependencies: pkg.devDependencies || {},
    };
  } catch {
    return {
      name: path.basename(rootDir),
      dependencies: {},
      devDependencies: {},
    };
  }
}

/**
 * 根据依赖判断项目类型（增强版：区分 uni-app、小程序）
 */
export function detectProjectType(
  dependencies: Record<string, string>,
  devDependencies: Record<string, string>
): ProjectFramework {
  const all = { ...dependencies, ...devDependencies };
  // uni-app 优先检测
  if (all['@dcloudio/uni-app'] || all['@dcloudio/uni-mp-weixin'] || all['uni-app']) return 'uni-app';
  if (all['nuxt'] || all['@nuxt/core']) return 'nuxt';
  if (all['next']) return 'next';
  if (all['vue'] || all['vue-router']) return 'vue';
  if (all['react'] || all['react-dom'] || all['@react']) return 'react';
  return 'unknown';
}

/**
 * 检测项目使用的路由系统
 */
export function detectRouteSystem(
  rootDir: string,
  framework: ProjectFramework,
  dependencies: Record<string, string>,
  devDependencies: Record<string, string>
): RouteSystem {
  const all = { ...dependencies, ...devDependencies };

  // uni-app / 小程序 → pages.json
  if (framework === 'uni-app') return 'pages-json';
  if (fs.existsSync(path.join(rootDir, 'src', 'pages.json')) ||
      fs.existsSync(path.join(rootDir, 'pages.json'))) {
    return 'pages-json';
  }
  // 微信小程序 → app.json
  if (framework === 'mini-program' ||
      fs.existsSync(path.join(rootDir, 'app.json')) ||
      fs.existsSync(path.join(rootDir, 'src', 'app.json'))) {
    return 'app-json';
  }
  // Vue 项目
  if (all['vue-router']) return 'vue-router';
  if (framework === 'vue' || framework === 'nuxt') return 'vue-router';
  // React 项目
  if (all['react-router'] || all['react-router-dom']) return 'react-router';
  if (framework === 'react' || framework === 'next') return 'react-router';
  // 根据目录名推测
  if (fs.existsSync(path.join(rootDir, 'src', 'router')) ||
      fs.existsSync(path.join(rootDir, 'router'))) {
    return 'vue-router';
  }

  return 'none';
}

/**
 * 常见 UI 库列表，用于技术栈展示
 */
const UI_LIBRARIES: Record<string, string> = {
  'element-ui': 'Element UI',
  'element-plus': 'Element Plus',
  'ant-design-vue': 'Ant Design Vue',
  antd: 'Ant Design',
  '@ant-design': 'Ant Design',
  '@arco-design': 'Arco Design',
  'naive-ui': 'Naive UI',
  vant: 'Vant',
  'vant-weapp': 'Vant Weapp',
  vuetify: 'Vuetify',
  'primevue': 'PrimeVue',
  '@chakra-ui': 'Chakra UI',
  '@mui': 'MUI',
  'material-ui': 'Material UI',
  'react-native-elements': 'React Native Elements',
  'react-vant': 'React Vant',
  'taro-ui': 'Taro UI',
  'uview-ui': 'uView UI',
  'uni-ui': 'uni-ui',
  'colorui': 'ColorUI',
};

/**
 * 检测项目使用的 UI 库
 */
export function detectUILibraries(
  dependencies: Record<string, string>
): string[] {
  const found: string[] = [];
  for (const [pkg, name] of Object.entries(UI_LIBRARIES)) {
    if (Object.keys(dependencies).some((dep) => dep === pkg || dep.startsWith(pkg + '-'))) {
      found.push(name);
    }
  }
  return [...new Set(found)];
}

/**
 * 从所有可能的配置文件中读取路径别名
 * 支持：tsconfig.json、jsconfig.json
 */
export function readAliases(rootDir: string): Record<string, string> {
  const aliases: Record<string, string> = {};

  // 尝试 tsconfig.json 和 jsconfig.json
  for (const configFile of ['tsconfig.json', 'jsconfig.json']) {
    try {
      const cfgPath = path.join(rootDir, configFile);
      if (!fs.existsSync(cfgPath)) continue;
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      const paths = cfg?.compilerOptions?.paths;
      if (!paths) continue;
      for (const [key, targets] of Object.entries(paths)) {
        const aliasKey = key.replace(/\/\*$/, '');
        const aliasTarget = (targets as string[])[0]?.replace(/\/\*$/, '');
        if (aliasKey && aliasTarget) {
          aliases[aliasKey] = path.resolve(rootDir, aliasTarget);
        }
      }
    } catch { /* 跳过 */ }
  }

  return aliases;
}

/**
 * 获取项目中所有文件的时间戳映射（用于缓存校验）
 */
export async function collectFileTimestamps(
  rootDir: string,
): Promise<Map<string, number>> {
  const { files } = await scanProject(rootDir);
  const timestamps = new Map<string, number>();
  for (const file of files) {
    timestamps.set(file.relativePath, file.mtimeMs);
  }
  return timestamps;
}

/**
 * 解析 pages.json（uni-app / 小程序页面注册）
 * 提取所有注册的页面路径，用于判断页面文件是否"被引用"
 */
export async function parsePagesJson(
  rootDir: string
): Promise<PagesJsonInfo> {
  const result: PagesJsonInfo = { pages: [], subPages: [], allPages: [] };

  try {
    const pagesJsonPath = path.join(rootDir, 'src', 'pages.json');
    if (!fs.existsSync(pagesJsonPath)) {
      // 也尝试根目录
      const rootPagesJson = path.join(rootDir, 'pages.json');
      if (!fs.existsSync(rootPagesJson)) return result;
      const content = await fs.promises.readFile(rootPagesJson, 'utf-8');
      return extractPagesFromJson(content, result);
    }
    const content = await fs.promises.readFile(pagesJsonPath, 'utf-8');
    return extractPagesFromJson(content, result);
  } catch {
    return result;
  }
}

function extractPagesFromJson(
  content: string,
  result: PagesJsonInfo
): PagesJsonInfo {
  try {
    const json = JSON.parse(content);

    // 顶层 pages
    if (Array.isArray(json.pages)) {
      for (const page of json.pages) {
        const p = typeof page === 'string' ? page : page.path;
        if (p && typeof p === 'string') {
          result.pages.push(p);
          result.allPages.push(p);
        }
      }
    }

    // subPackages / subpackages
    const subPkgs = json.subPackages || json.subpackages;
    if (Array.isArray(subPkgs)) {
      for (const pkg of subPkgs) {
        if (Array.isArray(pkg.pages)) {
          const root = pkg.root || '';
          for (const page of pkg.pages) {
            const p = typeof page === 'string' ? page : page.path;
            if (p && typeof p === 'string') {
              const fullPath = root ? `${root}/${p}` : p;
              result.subPages.push(fullPath);
              result.allPages.push(fullPath);
            }
          }
        }
      }
    }
  } catch {
    // JSON 解析失败不影响
  }

  return result;
}
