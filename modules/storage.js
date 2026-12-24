// @ts-check
/**
 * ST-SmartRetriever 大文档持久化适配层
 * - TauriTavern 优先使用 window.__TAURITAVERN__.api.extension.store
 * - SillyTavern 回退使用按账户隔离的 IndexedDB
 * - 按 docId 串行提交写入/删除，防止删除与在途写入竞争
 * - 维护统一数据版本号与未来策略 B/C 索引失效钩子
 */

const STORE_NAMESPACE = 'st-smart-retriever';
const DOCS_TABLE = 'markdown_docs';
const IDB_STORE_NAME = 'markdown_docs';

let dataVersion = 1;

/** @type {Map<string, Promise<any>>} */
const serialDocQueues = new Map();

/** @type {Set<(event: { dataVersion: number; reason: string; sourceKeyPrefix?: string }) => void>} */
const invalidationListeners = new Set();

/**
 * 获取当前数据源版本号（用于拦截期多点校验与缓存失效）
 * @returns {number}
 */
export function getDataVersion() {
  return dataVersion;
}

/**
 * 触发数据版本递增与索引失效通知（供文档增删改及策略 B/C 索引监听）
 * @param {string} reason
 * @param {string} [sourceKeyPrefix]
 * @returns {number}
 */
export function bumpDataVersion(reason, sourceKeyPrefix) {
  dataVersion += 1;
  const event = sourceKeyPrefix
    ? { dataVersion, reason, sourceKeyPrefix }
    : { dataVersion, reason };
  for (const fn of invalidationListeners) {
    try {
      fn(event);
    } catch {
      // 忽略单个监听器错误
    }
  }
  return dataVersion;
}

/**
 * 订阅数据源/索引失效钩子（为策略 B/C 预留）
 * @param {(event: { dataVersion: number; reason: string; sourceKeyPrefix?: string }) => void} listener
 * @returns {() => void}
 */
export function subscribeDataInvalidation(listener) {
  invalidationListeners.add(listener);
  return () => invalidationListeners.delete(listener);
}

/**
 * 按文档 ID 串行排队执行异步操作，防止删除与在途写入/元数据更新竞争
 * @template T
 * @param {string} docId
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export function runSerialDocTask(docId, task) {
  const safeKey = String(docId || '__global__');
  const prev = serialDocQueues.get(safeKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => task());
  const tracked = next.finally(() => {
    if (serialDocQueues.get(safeKey) === tracked) {
      serialDocQueues.delete(safeKey);
    }
  });
  serialDocQueues.set(safeKey, tracked);
  return next;
}

/**
 * 解析 TauriTavern extension.store（若在 TT 宿主中）
 * @returns {Promise<any | null>}
 */
async function resolveTauriExtensionStore() {
  const g = /** @type {any} */ (globalThis);
  const readyPromise = g.__TAURITAVERN__?.ready ?? g.__TAURITAVERN_MAIN_READY__;
  if (readyPromise && typeof readyPromise.then === 'function') {
    try {
      await readyPromise;
    } catch {
      return null;
    }
  }
  return g.__TAURITAVERN__?.api?.extension?.store ?? null;
}

/**
 * 打开按账户隔离的 IndexedDB（SillyTavern 回退存储）
 * @param {string} accountHandle
 * @returns {Promise<IDBDatabase>}
 */
function openAccountIndexedDB(accountHandle) {
  const safeAccount = String(accountHandle || 'default-user').replace(/[^A-Za-z0-9_.-]/g, '_');
  const dbName = `ST_SmartRetriever_${safeAccount}`;
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
        db.createObjectStore(IDB_STORE_NAME, { keyPath: 'docId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

/**
 * 保存拆分后的 Markdown 文档记录
 * @param {string} docId 仅含 [A-Za-z0-9_.-]
 * @param {Record<string, any>} docPayload
 * @param {{ accountHandle?: string }} [options]
 * @returns {Promise<void>}
 */
export async function writeMarkdownDocumentRaw(docId, docPayload, options = {}) {
  const ttStore = await resolveTauriExtensionStore();
  if (ttStore && typeof ttStore.setJson === 'function') {
    await ttStore.setJson({
      namespace: STORE_NAMESPACE,
      table: DOCS_TABLE,
      key: docId,
      value: docPayload,
    });
  } else {
    const db = await openAccountIndexedDB(options.accountHandle || 'default-user');
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
        tx.objectStore(IDB_STORE_NAME).put({ ...docPayload, docId });
        tx.oncomplete = () => resolve(undefined);
        tx.onerror = () => reject(tx.error || new Error('IDB put failed'));
      });
    } finally {
      db.close();
    }
  }
  bumpDataVersion('markdown_doc_saved', `md:${docId}:`);
}

export function saveMarkdownDocument(docId, docPayload, options = {}) {
  return runSerialDocTask(docId, () => writeMarkdownDocumentRaw(docId, docPayload, options));
}

/**
 * 读取指定 Markdown 文档记录
 * @param {string} docId
 * @param {{ accountHandle?: string }} [options]
 * @returns {Promise<Record<string, any> | null>}
 */
export async function loadMarkdownDocument(docId, options = {}) {
  const ttStore = await resolveTauriExtensionStore();
  if (ttStore && typeof ttStore.tryGetJson === 'function') {
    const res = await ttStore.tryGetJson({
      namespace: STORE_NAMESPACE,
      table: DOCS_TABLE,
      key: docId,
    });
    return res?.found ? res.value : null;
  }
  const db = await openAccountIndexedDB(options.accountHandle || 'default-user');
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE_NAME, 'readonly');
      const req = tx.objectStore(IDB_STORE_NAME).get(docId);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error || new Error('IDB get failed'));
    });
  } finally {
    db.close();
  }
}

/**
 * 删除指定 Markdown 文档记录
 * @param {string} docId
 * @param {{ accountHandle?: string }} [options]
 * @returns {Promise<void>}
 */
export async function deleteMarkdownDocumentRaw(docId, options = {}) {
  const ttStore = await resolveTauriExtensionStore();
  if (ttStore && typeof ttStore.deleteJson === 'function') {
    await ttStore.deleteJson({
      namespace: STORE_NAMESPACE,
      table: DOCS_TABLE,
      key: docId,
    });
  } else {
    const db = await openAccountIndexedDB(options.accountHandle || 'default-user');
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
        tx.objectStore(IDB_STORE_NAME).delete(docId);
        tx.oncomplete = () => resolve(undefined);
        tx.onerror = () => reject(tx.error || new Error('IDB delete failed'));
      });
    } finally {
      db.close();
    }
  }
  bumpDataVersion('markdown_doc_deleted', `md:${docId}:`);
}

export function deleteMarkdownDocument(docId, options = {}) {
  return runSerialDocTask(docId, () => deleteMarkdownDocumentRaw(docId, options));
}
