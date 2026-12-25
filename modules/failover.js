// @ts-check
/**
 * ST-SmartRetriever v1.5 低频防风控跨渠道故障转移与冷却熔断调度器 (failover.js)
 *
 * 严格遵循 v1.5 §2.4：
 * 1. 仅在 VPN 波动 / 网络断开 / 超时 / HTTP 503 / 429 / 502 / 504 时触发故障转移与冷却熔断
 * 2. 最小切换间隔 minSwitchIntervalMs = 1500ms（防止短时间高频撞接口触发异常风控）
 * 3. 单渠道失败后自动进入 5 分钟 (300000ms) 冷却期，冷却期内的新对话请求直接跳过该渠道
 * 4. 单轮检索最多顺延尝试 2 个备用渠道；全部失败时优雅降级跳过（0 tok 放行主对话）
 * 5. 提供一键重置所有渠道冷却状态接口，供 VPN 恢复后恢复主渠道优先级
 */

import {
  CHANNEL_PRESETS,
  FAILOVER_COOLDOWN_MS,
  FAILOVER_MAX_BACKUP_ATTEMPTS,
} from './constants.js';
import { getChannelReadiness } from './config.js';

/**
 * @typedef {Object} ChannelCooldownRecord
 * @property {string} providerId
 * @property {number} failedAt
 * @property {number} until
 * @property {string} reason
 * @property {number | null} httpStatus
 */

/** @type {Map<string, ChannelCooldownRecord>} */
const channelCooldownMap = new Map();

/** @type {Set<() => void>} */
const cooldownListeners = new Set();

function notifyCooldownListeners() {
  for (const fn of cooldownListeners) {
    try {
      fn();
    } catch {
      // 隔离 UI 监听器异常
    }
  }
}

/**
 * 订阅渠道冷却状态变化（供 UI 实时展示冷却倒计时与重置按钮状态）
 * @param {() => void} listener
 * @returns {() => void}
 */
export function subscribeCooldownState(listener) {
  cooldownListeners.add(listener);
  return () => cooldownListeners.delete(listener);
}

/**
 * 判定本次失败是否属于允许触发跨渠道故障转移与冷却熔断的故障类别 (v1.5 §2.4)
 * 仅触发于：VPN 波动 / 网络断开 / 超时 / HTTP 503 / 429 / 502 / 504
 *
 * @param {string} reason
 * @param {number | null | undefined} httpStatus
 * @returns {boolean}
 */
export function isFailoverTriggerError(reason, httpStatus) {
  if (httpStatus === 400 || httpStatus === 401 || httpStatus === 403 || httpStatus === 404) {
    return false;
  }
  if (
    httpStatus === 503 ||
    httpStatus === 429 ||
    httpStatus === 502 ||
    httpStatus === 504 ||
    httpStatus === 408
  ) {
    return true;
  }
  return (
    reason === 'network_error' ||
    reason === 'vertex_token_network_error' ||
    reason === 'timeout' ||
    reason === 'attempt_timeout' ||
    reason === 'deadline_exceeded' ||
    reason === 'http_503' ||
    reason === 'http_429' ||
    reason === 'http_502' ||
    reason === 'http_504'
  );
}

/**
 * 清理已到期的冷却记录
 * @param {number} [now]
 */
function pruneExpiredCooldowns(now = Date.now()) {
  let removed = false;
  for (const [key, rec] of channelCooldownMap.entries()) {
    if (rec.until <= now) {
      channelCooldownMap.delete(key);
      removed = true;
    }
  }
  if (removed) {
    notifyCooldownListeners();
  }
}

/**
 * 查询单个渠道是否处于冷却熔断期
 * @param {string} providerId
 * @param {number} [now]
 * @returns {boolean}
 */
export function isChannelInCooldown(providerId, now = Date.now()) {
  const rec = channelCooldownMap.get(providerId);
  if (!rec) return false;
  if (rec.until <= now) {
    channelCooldownMap.delete(providerId);
    return false;
  }
  return true;
}

/**
 * 获取单个渠道的冷却详情（未冷却返回 null）
 * @param {string} providerId
 * @param {number} [now]
 * @returns {{
 *   providerId: string;
 *   remainingMs: number;
 *   remainingSec: number;
 *   reason: string;
 *   httpStatus: number | null;
 *   until: number;
 * } | null}
 */
export function getChannelCooldownInfo(providerId, now = Date.now()) {
  const rec = channelCooldownMap.get(providerId);
  if (!rec) return null;
  const remainingMs = rec.until - now;
  if (remainingMs <= 0) {
    channelCooldownMap.delete(providerId);
    return null;
  }
  return {
    providerId: rec.providerId,
    remainingMs,
    remainingSec: Math.ceil(remainingMs / 1000),
    reason: rec.reason,
    httpStatus: rec.httpStatus,
    until: rec.until,
  };
}

/**
 * 将单个失败渠道写入冷却熔断表（默认 5 分钟 / 300000ms）
 * @param {string} providerId
 * @param {{ reason: string; httpStatus?: number | null; cooldownMs?: number; now?: number }} info
 */
export function markChannelCooldown(providerId, info) {
  if (!providerId || !CHANNEL_PRESETS[providerId]) return;
  const now = Number.isFinite(Number(info.now)) ? Number(info.now) : Date.now();
  const cooldownMs = Math.max(
    1000,
    Number.isFinite(Number(info.cooldownMs)) ? Number(info.cooldownMs) : FAILOVER_COOLDOWN_MS,
  );

  channelCooldownMap.set(providerId, {
    providerId,
    failedAt: now,
    until: now + cooldownMs,
    reason: info.reason || 'unknown_error',
    httpStatus: info.httpStatus ?? null,
  });
  notifyCooldownListeners();
}

/**
 * 一键重置所有渠道的冷却状态（供 VPN 恢复后立即恢复主渠道优先级）
 * @returns {number} 清除的冷却记录数
 */
export function resetAllChannelCooldowns() {
  const count = channelCooldownMap.size;
  channelCooldownMap.clear();
  notifyCooldownListeners();
  return count;
}

/**
 * 获取当前所有仍处于冷却中的渠道快照（供 UI 展示）
 * @param {number} [now]
 * @returns {Array<{
 *   providerId: string;
 *   label: string;
 *   remainingMs: number;
 *   remainingSec: number;
 *   reason: string;
 *   httpStatus: number | null;
 * }>}
 */
export function getCooldownSnapshot(now = Date.now()) {
  pruneExpiredCooldowns(now);
  /** @type {Array<{ providerId: string; label: string; remainingMs: number; remainingSec: number; reason: string; httpStatus: number | null }>} */
  const list = [];
  for (const rec of channelCooldownMap.values()) {
    const remainingMs = rec.until - now;
    if (remainingMs <= 0) continue;
    list.push({
      providerId: rec.providerId,
      label: CHANNEL_PRESETS[rec.providerId]?.shortName || rec.providerId,
      remainingMs,
      remainingSec: Math.ceil(remainingMs / 1000),
      reason: rec.reason,
      httpStatus: rec.httpStatus,
    });
  }
  return list.sort((a, b) => b.remainingMs - a.remainingMs);
}

/**
 * 为本轮检索构建有序渠道执行计划（主渠道 + 最多 maxBackupAttempts 个未冷却且凭证就绪的备用渠道）
 *
 * @param {Record<string, any>} config
 * @param {number} [now]
 * @returns {{
 *   failoverEnabled: boolean;
 *   primaryProvider: string;
 *   candidates: Array<{ providerId: string; isBackup: boolean }>;
 *   skippedCooldown: string[];
 *   skippedUnconfigured: string[];
 * }}
 */
export function buildFailoverExecutionPlan(config, now = Date.now()) {
  pruneExpiredCooldowns(now);

  const primaryProvider =
    config?.activeProvider && CHANNEL_PRESETS[config.activeProvider]
      ? config.activeProvider
      : 'deepseek';

  const failoverCfg = config?.failover && typeof config.failover === 'object' ? config.failover : {};
  const failoverEnabled = Boolean(failoverCfg.enabled);

  if (!failoverEnabled) {
    return {
      failoverEnabled: false,
      primaryProvider,
      candidates: [{ providerId: primaryProvider, isBackup: false }],
      skippedCooldown: [],
      skippedUnconfigured: [],
    };
  }

  /** @type {Array<{ providerId: string; isBackup: boolean }>} */
  const candidates = [];
  /** @type {string[]} */
  const skippedCooldown = [];
  /** @type {string[]} */
  const skippedUnconfigured = [];

  // 1. 主渠道：若不在冷却期内则作为首选；若在冷却期内直接跳过，直连下一个可用备用渠道
  if (isChannelInCooldown(primaryProvider, now)) {
    skippedCooldown.push(primaryProvider);
  } else {
    candidates.push({ providerId: primaryProvider, isBackup: false });
  }

  // 2. 备用渠道队列：按用户排序顺序筛选凭证就绪且未在冷却期内的渠道，单轮最多顺延尝试 maxBackupAttempts 个（默认 2）
  const maxBackups = Math.max(
    1,
    Math.min(5, Number(failoverCfg.maxBackupAttempts) || FAILOVER_MAX_BACKUP_ATTEMPTS),
  );
  const rawBackups = Array.isArray(failoverCfg.backupProviders) ? failoverCfg.backupProviders : [];

  let addedBackups = 0;
  const seen = new Set([primaryProvider]);

  for (const backupId of rawBackups) {
    if (addedBackups >= maxBackups) break;
    if (typeof backupId !== 'string' || !CHANNEL_PRESETS[backupId] || seen.has(backupId)) {
      continue;
    }
    seen.add(backupId);

    if (isChannelInCooldown(backupId, now)) {
      skippedCooldown.push(backupId);
      continue;
    }

    const readiness = getChannelReadiness(config, backupId);
    if (!readiness.ready) {
      skippedUnconfigured.push(backupId);
      continue;
    }

    candidates.push({ providerId: backupId, isBackup: true });
    addedBackups += 1;
  }

  return {
    failoverEnabled: true,
    primaryProvider,
    candidates,
    skippedCooldown,
    skippedUnconfigured,
  };
}
