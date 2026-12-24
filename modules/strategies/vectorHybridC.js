// @ts-check
/**
 * 策略 C（预留占位）：Embedding 向量检索 + 本地模糊混合检索 (RRF)
 * 保持与 Strategy 接口完全一致，预留 sourceKey 增量向量索引失效钩子。
 */

/**
 * @returns {import('./baseStrategy.js').Strategy}
 */
export function createVectorHybridStrategyC() {
  return {
    id: 'vector_hybrid_c',

    async retrieve(_context, _entries, _config, _options) {
      return {
        status: 'skipped',
        reason: 'strategy_c_not_implemented',
      };
    },

    invalidateIndex(_sourceKeyPrefix) {
      // 预留：按 sourceKey 前缀失效对应的持久化 Embedding 向量块
    },
  };
}
