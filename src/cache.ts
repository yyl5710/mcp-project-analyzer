// ============================================================
// cache.ts — 内存缓存加速模块
// 使用文件 mtime 做增量缓存，相同文件不重复分析
// ============================================================

import type { CacheEntry, AnalysisResult } from './types.js';

/**
 * 基于 mtime 的内存缓存
 * - 存储文件分析结果
 * - 通过 mtime 验证缓存是否过期
 * - 支持批量失效和全量清理
 */
export class AnalysisCache {
  /** 内存缓存存储 */
  private store = new Map<string, CacheEntry>();

  /** 缓存统计 */
  private hits = 0;
  private misses = 0;

  /**
   * 根据文件路径和 mtime 获取缓存
   * @returns 如果缓存命中且有效，返回分析结果；否则返回 undefined
   */
  get(filePath: string, mtimeMs: number): AnalysisResult | undefined {
    const entry = this.store.get(filePath);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    if (entry.mtimeMs !== mtimeMs) {
      // 文件已修改，缓存失效
      this.store.delete(filePath);
      this.misses++;
      return undefined;
    }
    this.hits++;
    return entry.result;
  }

  /** 写入缓存 */
  set(filePath: string, mtimeMs: number, result: AnalysisResult): void {
    this.store.set(filePath, { result, mtimeMs });
  }

  /** 移除特定缓存的缓存 */
  invalidate(filePath: string): void {
    this.store.delete(filePath);
  }

  /** 清空所有缓存 */
  clear(): void {
    this.store.clear();
    this.hits = 0;
    this.misses = 0;
  }

  /** 当前缓存条目数 */
  get size(): number {
    return this.store.size;
  }

  /** 缓存命中率统计 */
  get stats(): { hits: number; misses: number; ratio: number } {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      ratio: total > 0 ? this.hits / total : 0,
    };
  }

  /** 批量删除不存在的文件路径 */
  syncWithExistingFiles(existingFiles: Set<string>): number {
    let removed = 0;
    for (const key of this.store.keys()) {
      if (!existingFiles.has(key)) {
        this.store.delete(key);
        removed++;
      }
    }
    return removed;
  }
}

/** 全局单例 */
export const analysisCache = new AnalysisCache();

/**
 * 项目级别缓存：缓存完整的 ProjectSummary
 * 只有当有文件变更时才重新分析
 */
export class ProjectSummaryCache {
  private cached:
    | { result: unknown; fileTimestamps: Map<string, number> }
    | undefined;

  /**
   * 获取缓存的项目摘要（如果所有文件 mtime 都匹配）
   */
  get<T>(fileTimestamps: Map<string, number>): T | undefined {
    if (!this.cached) return undefined;

    // 比较所有文件的 mtime
    const cached = this.cached;
    if (cached.fileTimestamps.size !== fileTimestamps.size) return undefined;

    for (const [file, mtime] of fileTimestamps) {
      const cachedMtime = cached.fileTimestamps.get(file);
      if (cachedMtime === undefined || cachedMtime !== mtime) {
        return undefined;
      }
    }

    return cached.result as T;
  }

  /** 缓存项目摘要 */
  set<T>(result: T, fileTimestamps: Map<string, number>): void {
    this.cached = { result, fileTimestamps: new Map(fileTimestamps) };
  }

  /** 清空缓存 */
  clear(): void {
    this.cached = undefined;
  }
}

export const projectSummaryCache = new ProjectSummaryCache();
