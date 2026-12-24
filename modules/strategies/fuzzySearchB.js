// @ts-check
/**
 * 策略 B（预留占位）：本地模糊搜索（BM25 / Fuse）初筛 + 辅助模型精排
 * 保持与 Strategy 接口完全一致，后续迭代只需填充本模块无需改动主流程。
 */

/**
 * @returns {import('./baseStrategy.js').Strategy}
 */
export function createFuzzySearchStrategyB() {
  return {
    id: 'fuzzy_search_b',

    async retrieve(_context, _entries, _config, _options) {
      return {
        status: 'skipped',
        reason: 'strategy_b_not_implemented',
      };
    },

    invalidateIndex(_sourceKeyPrefix) {
      // 预留：清理本地 BM25 / 倒排分词缓存
    },
  };
}
