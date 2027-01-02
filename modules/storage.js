// @ts-check
/**
 * ST-SmartRetriever v1.5.1 大文档持久化适配层 (storage.js)
 * - TauriTavern 优先使用 window.__TAURITAVERN__.api.extension.store
 * - SillyTavern 回退使用按账户隔离的 IndexedDB（可逆无碰撞编码 + 归属确认式安全迁移 P2-13）
 * - 按 docId 串行提交写入/删除，防止删除与在途写入竞争
 * - 维护统一数据版本号与未来策略 B/C 索引失效钩子
 */

/**
 * ==================== R5 不可变存储架构契约（永不漂移 · 防废档红线） ====================
 * 以下数据库名、对象仓库名、空间键盐值与聊天元数据挂接键为永久性持久化契约：
 * - 任何未来功能升级严禁修改下列常量字符串，否则将导致老存档仍留存在 IndexedDB 中却无法定位。
 * - 如需新增字段，一律遵循 Additive-Only 向前兼容迁移（带 schemaVersion 与未知字段透传）。
 */
const STORE_NAMESPACE = 'st-smart-retriever';
const DOCS_TABLE = 'markdown_docs';
const MEMORY_TABLE = 'memory_spaces';
const IDB_STORE_NAME = 'markdown_docs';
const IDB_MEMORY_STORE_NAME = 'memory_spaces';
const IDB_SCHEMA_VERSION = 2;
const IDB_V2_PREFIX = 'ST_SmartRetriever_v2_';
const IDB_LEGACY_PREFIX = 'ST_SmartRetriever_';
const MEMORY_BOOK_DB_NAME = 'ST_SmartRetriever_memory_books_v1';
const IDB_MEMORY_BOOK_STORE_NAME = 'memory_books';
const MEMORY_BOOK_DB_VERSION = 1;

export const STORAGE_CONTRACT = Object.freeze({
  MEMORY_BOOK_DB_NAME,
  MEMORY_BOOK_STORE_NAME: IDB_MEMORY_BOOK_STORE_NAME,
  MEMORY_BOOK_DB_VERSION,
  ACCOUNT_IDB_V2_PREFIX: IDB_V2_PREFIX,
  ACCOUNT_IDB_DOCS_STORE_NAME: IDB_STORE_NAME,
  ACCOUNT_IDB_MEMORY_STORE_NAME: IDB_MEMORY_STORE_NAME,
  ACCOUNT_IDB_SCHEMA_VERSION: IDB_SCHEMA_VERSION,
  CHAT_METADATA_SPACE_ID_KEY: 'st_sr_memory_space_id',
  SPACE_ID_HASH_SALTS: Object.freeze(['sr_mem_v2_a::', 'sr_mem_v2_b::']),
});

let dataVersion = 1;

/** @type {Map<string, Promise<any>>} */
const serialDocQueues = new Map();

/** @type {Map<string, Map<string, Record<string, any>>>} 仅当 TT store 与 IndexedDB 均不可用（如纯 Node 离线测试）时使用的按账户内存回退存储 */
const memoryFallbackStoreByAccount = new Map();

/** @type {Map<string, Record<string, any>>} 插件独立记忆书库在无 IndexedDB 环境的离线回退表（按 spaceId 隔离） */
const memoryBookFallbackStore = new Map();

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
 * 可逆无碰撞账户作用域编码（P2-13）
 * 将所有非 [A-Za-z0-9-] 字符（包括 `_`、`/`、`.`、中文等）编码为 `_x<hex>_`，保证双射无碰撞。
 * @param {string} rawHandle
 * @returns {string}
 */
export function encodeAccountScope(rawHandle) {
  const input = String(rawHandle || 'default-user');
  const bytes =
    typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(input)
      : Uint8Array.from(Buffer.from(input, 'utf8'));
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    const isSafeAscii =
      (b >= 0x30 && b <= 0x39) || // 0-9
      (b >= 0x41 && b <= 0x5a) || // A-Z
      (b >= 0x61 && b <= 0x7a) || // a-z
      b === 0x2d; // -
    if (isSafeAscii) {
      out += String.fromCharCode(b);
    } else {
      out += `_x${b.toString(16).padStart(2, '0')}_`;
    }
  }
  return out || 'default-user';
}

/**
 * 解码可逆账户作用域编码（P2-13）
 * @param {string} encoded
 * @returns {string}
 */
export function decodeAccountScope(encoded) {
  const bytes = [];
  const str = String(encoded || '');
  for (let i = 0; i < str.length; ) {
    if (str.slice(i, i + 2) === '_x' && str[i + 4] === '_') {
      const hex = str.slice(i + 2, i + 4);
      const val = Number.parseInt(hex, 16);
      if (Number.isFinite(val)) {
        bytes.push(val);
        i += 5;
        continue;
      }
    }
    bytes.push(str.charCodeAt(i));
    i += 1;
  }
  return typeof TextDecoder !== 'undefined'
    ? new TextDecoder().decode(new Uint8Array(bytes))
    : Buffer.from(bytes).toString('utf8');
}

/**
 * 计算 v2 无碰撞 IndexedDB 名称与 v1 旧版名称
 * @param {string} accountHandle
 * @returns {{ v2DbName: string; legacyDbName: string; legacyAmbiguous: boolean }}
 */
export function resolveAccountDatabaseNames(accountHandle) {
  const raw = String(accountHandle || 'default-user').trim() || 'default-user';
  const v2DbName = `${IDB_V2_PREFIX}${encodeAccountScope(raw)}`;
  const legacySanitized = raw.replace(/[^A-Za-z0-9_.-]/g, '_');
  const legacyDbName = `${IDB_LEGACY_PREFIX}${legacySanitized}`;
  // 若账户名包含旧版会折叠为 `_` 的字符（或原本即含 `_` 易与其他账户碰撞），则视为归属需版本核验
  const legacyAmbiguous = legacySanitized !== raw || raw.includes('_');
  return { v2DbName, legacyDbName, legacyAmbiguous };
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
 * 按指定名称打开 IndexedDB 数据库
 * @param {string} dbName
 * @returns {Promise<IDBDatabase>}
 */
function openNamedIndexedDB(dbName) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(dbName, IDB_SCHEMA_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
        db.createObjectStore(IDB_STORE_NAME, { keyPath: 'docId' });
      }
      if (!db.objectStoreNames.contains(IDB_MEMORY_STORE_NAME)) {
        db.createObjectStore(IDB_MEMORY_STORE_NAME, { keyPath: 'recordKey' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

/**
 * 打开新版本可逆编码隔离的 IndexedDB
 * @param {string} accountHandle
 * @returns {Promise<IDBDatabase>}
 */
function openAccountIndexedDB(accountHandle) {
  const { v2DbName } = resolveAccountDatabaseNames(accountHandle);
  return openNamedIndexedDB(v2DbName);
}

/**
 * 从指定 IndexedDB 读取单条文档
 * @param {string} dbName
 * @param {string} docId
 * @returns {Promise<Record<string, any> | null>}
 */
async function readDocFromNamedDb(dbName, docId) {
  const db = await openNamedIndexedDB(dbName);
  try {
    return await new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
        resolve(null);
        return;
      }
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
 * 将文档写入指定 IndexedDB
 * @param {string} dbName
 * @param {string} docId
 * @param {Record<string, any>} docPayload
 * @returns {Promise<void>}
 */
async function writeDocToNamedDb(dbName, docId, docPayload) {
  const db = await openNamedIndexedDB(dbName);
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

/**
 * 检查浏览器是否已存在指定名称的旧库（避免盲目 open 创建空旧库）
 * @param {string} dbName
 * @returns {Promise<boolean>}
 */
async function indexedDbExists(dbName) {
  if (typeof indexedDB === 'undefined') return false;
  if (typeof indexedDB.databases === 'function') {
    try {
      const list = await indexedDB.databases();
      if (Array.isArray(list)) {
        return list.some((info) => info && info.name === dbName);
      }
    } catch {
      // fallback below
    }
  }
  return true;
}

/**
 * 保存拆分后的 Markdown 文档记录
 * @param {string} docId 仅含 [A-Za-z0-9_.-]
 * @param {Record<string, any>} docPayload
 * @param {{ accountHandle?: string; accountConfirmed?: boolean }} [options]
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
    const handle = options.accountHandle || 'default-user';
    const { v2DbName } = resolveAccountDatabaseNames(handle);
    await writeDocToNamedDb(v2DbName, docId, {
      ...docPayload,
      ownerHandle: handle,
    });
  }
  bumpDataVersion('markdown_doc_saved', `md:${docId}:`);
}

export function saveMarkdownDocument(docId, docPayload, options = {}) {
  return runSerialDocTask(docId, () => writeMarkdownDocumentRaw(docId, docPayload, options));
}

/**
 * 读取指定 Markdown 文档记录（含 P2-13 归属核验式旧库安全迁移）
 * @param {string} docId
 * @param {{ accountHandle?: string; accountConfirmed?: boolean; expectedVersion?: string }} [options]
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

  const handle = options.accountHandle || 'default-user';
  const { v2DbName, legacyDbName, legacyAmbiguous } = resolveAccountDatabaseNames(handle);

  const primary = await readDocFromNamedDb(v2DbName, docId);
  if (primary) {
    return primary;
  }

  // 安全迁移：仅当旧库确实存在，且能够确认归属（匹配 docId 且满足版本核验或无歧义旧库名）时迁移至 v2 新库
  const hasLegacy = await indexedDbExists(legacyDbName);
  if (!hasLegacy) {
    return null;
  }

  let legacyRecord = null;
  try {
    legacyRecord = await readDocFromNamedDb(legacyDbName, docId);
  } catch {
    return null;
  }
  if (!legacyRecord || legacyRecord.docId !== docId) {
    return null;
  }

  // 若旧库名存在潜在碰撞歧义，必须提供且严格命中当前账户元数据中的 expectedVersion 才确认归属；
  // 归属不明时保留原库不迁移，返回 null 交由上层提示重新导入，绝不误跨账户读取。
  if (legacyAmbiguous) {
    if (!options.expectedVersion || legacyRecord.version !== options.expectedVersion) {
      return null;
    }
  } else if (options.expectedVersion && legacyRecord.version !== options.expectedVersion) {
    return null;
  }

  try {
    await writeDocToNamedDb(v2DbName, docId, { ...legacyRecord, ownerHandle: handle });
    const verified = await readDocFromNamedDb(v2DbName, docId);
    if (verified && verified.docId === docId && verified.version === legacyRecord.version) {
      return verified;
    }
  } catch {
    // 迁移写入或核验失败时保留原库不切换
  }
  return null;
}

/**
 * 删除指定 Markdown 文档记录
 * @param {string} docId
 * @param {{ accountHandle?: string; accountConfirmed?: boolean }} [options]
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

/**
 * 获取指定账户的内存回退表（仅在既无 TauriTavern store 又无 IndexedDB 时使用）
 * @param {string} accountHandle
 * @returns {Map<string, Record<string, any>>}
 */
function getFallbackMemoryMap(accountHandle) {
  const key = encodeAccountScope(accountHandle || 'default-user');
  let bucket = memoryFallbackStoreByAccount.get(key);
  if (!bucket) {
    bucket = new Map();
    memoryFallbackStoreByAccount.set(key, bucket);
  }
  return bucket;
}

/**
 * 保存前尘记忆空间/待核对提案等本机持久化记录（按账户隔离 + 串行排队，v2.0 Batch 1A §2.2）
 * @param {string} recordKey 仅含 [A-Za-z0-9_.-]
 * @param {Record<string, any>} payload
 * @param {{ accountHandle?: string; bumpVersion?: boolean }} [options]
 * @returns {Promise<void>}
 */
export function saveMemoryRecord(recordKey, payload, options = {}) {
  const safeKey = String(recordKey || '').trim();
  if (!safeKey) {
    return Promise.reject(new Error('Invalid memory recordKey'));
  }
  return runSerialDocTask(`memrec:${safeKey}`, async () => {
    const cloned = JSON.parse(JSON.stringify(payload || {}));
    const ttStore = await resolveTauriExtensionStore();
    if (ttStore && typeof ttStore.setJson === 'function') {
      await ttStore.setJson({
        namespace: STORE_NAMESPACE,
        table: MEMORY_TABLE,
        key: safeKey,
        value: cloned,
      });
    } else if (typeof indexedDB !== 'undefined') {
      const handle = options.accountHandle || 'default-user';
      const db = await openAccountIndexedDB(handle);
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(IDB_MEMORY_STORE_NAME, 'readwrite');
          tx.objectStore(IDB_MEMORY_STORE_NAME).put({
            ...cloned,
            recordKey: safeKey,
            ownerHandle: handle,
          });
          tx.oncomplete = () => resolve(undefined);
          tx.onerror = () => reject(tx.error || new Error('IDB memory put failed'));
        });
      } finally {
        db.close();
      }
    } else {
      const handle = options.accountHandle || 'default-user';
      getFallbackMemoryMap(handle).set(safeKey, {
        ...cloned,
        recordKey: safeKey,
        ownerHandle: handle,
      });
    }
    if (options.bumpVersion !== false) {
      bumpDataVersion('memory_record_saved', `mem:${safeKey}`);
    }
  });
}

/**
 * 读取前尘记忆空间/待核对提案等本机持久化记录
 * @param {string} recordKey
 * @param {{ accountHandle?: string }} [options]
 * @returns {Promise<Record<string, any> | null>}
 */
export async function loadMemoryRecord(recordKey, options = {}) {
  const safeKey = String(recordKey || '').trim();
  if (!safeKey) return null;

  const ttStore = await resolveTauriExtensionStore();
  if (ttStore && typeof ttStore.tryGetJson === 'function') {
    const res = await ttStore.tryGetJson({
      namespace: STORE_NAMESPACE,
      table: MEMORY_TABLE,
      key: safeKey,
    });
    return res?.found && res.value && typeof res.value === 'object'
      ? JSON.parse(JSON.stringify(res.value))
      : null;
  }

  if (typeof indexedDB !== 'undefined') {
    const handle = options.accountHandle || 'default-user';
    const db = await openAccountIndexedDB(handle);
    try {
      const rec = await new Promise((resolve, reject) => {
        if (!db.objectStoreNames.contains(IDB_MEMORY_STORE_NAME)) {
          resolve(null);
          return;
        }
        const tx = db.transaction(IDB_MEMORY_STORE_NAME, 'readonly');
        const req = tx.objectStore(IDB_MEMORY_STORE_NAME).get(safeKey);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error || new Error('IDB memory get failed'));
      });
      return rec && typeof rec === 'object' ? JSON.parse(JSON.stringify(rec)) : null;
    } finally {
      db.close();
    }
  }

  const handle = options.accountHandle || 'default-user';
  const hit = getFallbackMemoryMap(handle).get(safeKey);
  return hit ? JSON.parse(JSON.stringify(hit)) : null;
}

/**
 * 删除指定前尘持久化记录
 * @param {string} recordKey
 * @param {{ accountHandle?: string; bumpVersion?: boolean }} [options]
 * @returns {Promise<void>}
 */
export function deleteMemoryRecord(recordKey, options = {}) {
  const safeKey = String(recordKey || '').trim();
  if (!safeKey) return Promise.resolve();

  return runSerialDocTask(`memrec:${safeKey}`, async () => {
    const ttStore = await resolveTauriExtensionStore();
    if (ttStore && typeof ttStore.deleteJson === 'function') {
      await ttStore.deleteJson({
        namespace: STORE_NAMESPACE,
        table: MEMORY_TABLE,
        key: safeKey,
      });
    } else if (typeof indexedDB !== 'undefined') {
      const handle = options.accountHandle || 'default-user';
      const db = await openAccountIndexedDB(handle);
      try {
        await new Promise((resolve, reject) => {
          if (!db.objectStoreNames.contains(IDB_MEMORY_STORE_NAME)) {
            resolve(undefined);
            return;
          }
          const tx = db.transaction(IDB_MEMORY_STORE_NAME, 'readwrite');
          tx.objectStore(IDB_MEMORY_STORE_NAME).delete(safeKey);
          tx.oncomplete = () => resolve(undefined);
          tx.onerror = () => reject(tx.error || new Error('IDB memory delete failed'));
        });
      } finally {
        db.close();
      }
    } else {
      const handle = options.accountHandle || 'default-user';
      getFallbackMemoryMap(handle).delete(safeKey);
    }
    if (options.bumpVersion !== false) {
      bumpDataVersion('memory_record_deleted', `mem:${safeKey}`);
    }
  });
}

/**
 * 清理纯内存回退存储（仅用于离线测试环境隔离）
 * @param {string} [accountHandle]
 */
export function clearMemoryFallbackStore(accountHandle) {
  if (typeof accountHandle === 'string' && accountHandle.trim()) {
    memoryFallbackStoreByAccount.delete(encodeAccountScope(accountHandle.trim()));
  } else {
    memoryFallbackStoreByAccount.clear();
  }
}

/**
 * 打开插件独立托管「记忆书库」IndexedDB（全局独立数据库，记录按 spaceId 唯一隔离）
 * @returns {Promise<IDBDatabase>}
 */
function openMemoryBookIndexedDB() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    let req;
    try {
      req = indexedDB.open(MEMORY_BOOK_DB_NAME, MEMORY_BOOK_DB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_MEMORY_BOOK_STORE_NAME)) {
        db.createObjectStore(IDB_MEMORY_BOOK_STORE_NAME, { keyPath: 'spaceId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open memory_books IndexedDB'));
    req.onblocked = () => reject(new Error('memory_books IndexedDB open blocked'));
  });
}

/**
 * 深拷贝记忆书记录，避免异步 IDB 结构化克隆与运行缓存共享引用
 * @param {any} value
 * @returns {any}
 */
function cloneMemoryBookJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

/**
 * 按 spaceId 独立读取插件托管记忆书（IndexedDB；无 IDB 的离线测试环境回退到内存 Map）
 * @param {string} spaceId
 * @returns {Promise<Record<string, any> | null>}
 */
export async function loadMemoryBookRecord(spaceId) {
  const cleanId = String(spaceId || '').trim();
  if (!cleanId) return null;
  if (typeof indexedDB === 'undefined') {
    const hit = memoryBookFallbackStore.get(cleanId);
    return hit ? cloneMemoryBookJson(hit) : null;
  }
  const db = await openMemoryBookIndexedDB();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_MEMORY_BOOK_STORE_NAME, 'readonly');
      const req = tx.objectStore(IDB_MEMORY_BOOK_STORE_NAME).get(cleanId);
      req.onsuccess = () => resolve(req.result ? cloneMemoryBookJson(req.result) : null);
      req.onerror = () => reject(req.error || new Error('memory_books get failed'));
    });
  } finally {
    db.close();
  }
}

/**
 * 列出插件托管的全部记忆书（按最近更新时间倒序；不触碰任何宿主世界书）
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function listMemoryBookRecords() {
  let list = [];
  if (typeof indexedDB === 'undefined') {
    list = Array.from(memoryBookFallbackStore.values()).map((v) => cloneMemoryBookJson(v));
  } else {
    const db = await openMemoryBookIndexedDB();
    try {
      list = await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_MEMORY_BOOK_STORE_NAME, 'readonly');
        const req = tx.objectStore(IDB_MEMORY_BOOK_STORE_NAME).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result.map(cloneMemoryBookJson) : []);
        req.onerror = () => reject(req.error || new Error('memory_books getAll failed'));
      });
    } finally {
      db.close();
    }
  }
  return list
    .filter((rec) => rec && !rec._isMetaRecord)
    .sort((a, b) => String(b?.updatedAt || '').localeCompare(String(a?.updatedAt || '')));
}

/**
 * 列出所有覆盖前自动保留的本地备份副本（按备份时间倒序，绝不混入常规记忆书列表与全量导出，v2.0.6 R01）
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function listMemoryBookBackupSnapshots() {
  let list = [];
  if (typeof indexedDB === 'undefined') {
    list = Array.from(memoryBookFallbackStore.values()).map((v) => cloneMemoryBookJson(v));
  } else {
    const db = await openMemoryBookIndexedDB();
    try {
      list = await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_MEMORY_BOOK_STORE_NAME, 'readonly');
        const req = tx.objectStore(IDB_MEMORY_BOOK_STORE_NAME).getAll();
        req.onsuccess = () =>
          resolve(Array.isArray(req.result) ? req.result.map(cloneMemoryBookJson) : []);
        req.onerror = () => reject(req.error || new Error('memory_books backup getAll failed'));
      });
    } finally {
      db.close();
    }
  }
  return list
    .filter((rec) => rec && rec._isMetaRecord === true && rec.kind === 'pre_overwrite_backup' && rec.book)
    .sort((a, b) => String(b?.backedUpAt || b?.updatedAt || '').localeCompare(String(a?.backedUpAt || a?.updatedAt || '')));
}

/**
 * 按 spaceId 写入插件独立记忆书库并在 IndexedDB 写入后立即回读核验（v2.0.3 P0）
 * - 回读必须匹配本次唯一 writeToken / spaceId / updatedAt，防止假成功或旧数据回读；
 * - 任何异常会抛出，由上层保留 pendingBatch 草稿供「仅重试同步」。
 * @param {string} spaceId
 * @param {Record<string, any>} bookRecord
 * @param {{ bumpVersion?: boolean }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export function saveMemoryBookRecord(spaceId, bookRecord, options = {}) {
  const cleanId = String(spaceId || '').trim();
  if (!cleanId) return Promise.reject(new Error('invalid_memory_book_space_id'));
  return runSerialDocTask(`membook:${cleanId}`, async () => {
    if (!bookRecord || typeof bookRecord !== 'object') {
      throw new Error('invalid_memory_book_record');
    }
    if (String(bookRecord.spaceId || '') !== cleanId) {
      throw new Error('memory_book_space_id_mismatch');
    }
    const writeToken = `mbw_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const payload = {
      ...cloneMemoryBookJson(bookRecord),
      spaceId: cleanId,
      _memoryBookWriteToken: writeToken,
      savedAt: new Date().toISOString(),
    };

    if (typeof indexedDB === 'undefined') {
      memoryBookFallbackStore.set(cleanId, cloneMemoryBookJson(payload));
    } else {
      const db = await openMemoryBookIndexedDB();
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(IDB_MEMORY_BOOK_STORE_NAME, 'readwrite');
          tx.objectStore(IDB_MEMORY_BOOK_STORE_NAME).put(payload);
          tx.oncomplete = () => resolve(undefined);
          tx.onerror = () => reject(tx.error || new Error('memory_books put failed'));
          tx.onabort = () => reject(tx.error || new Error('memory_books put aborted'));
        });
      } finally {
        db.close();
      }
    }

    // 立即独立回读核验（毫秒级，不接受仅凭写入事务结束就判成功）
    const verified = await loadMemoryBookRecord(cleanId);
    if (
      !verified ||
      verified.spaceId !== cleanId ||
      verified._memoryBookWriteToken !== writeToken ||
      verified.updatedAt !== payload.updatedAt ||
      String(verified.bookName || '') !== String(payload.bookName || '')
    ) {
      throw new Error('memory_book_readback_verify_failed');
    }
    if (options.bumpVersion !== false) {
      bumpDataVersion('memory_book_saved', `memorybook:${cleanId}:`);
    }
    return cloneMemoryBookJson(verified);
  });
}

/**
 * 删除整本插件托管记忆书并立即回读核验已删除（绝不调用宿主世界书删除）
 * @param {string} spaceId
 * @param {{ bumpVersion?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export function deleteMemoryBookRecord(spaceId, options = {}) {
  const cleanId = String(spaceId || '').trim();
  if (!cleanId) return Promise.resolve(false);
  return runSerialDocTask(`membook:${cleanId}`, async () => {
    if (typeof indexedDB === 'undefined') {
      memoryBookFallbackStore.delete(cleanId);
    } else {
      const db = await openMemoryBookIndexedDB();
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(IDB_MEMORY_BOOK_STORE_NAME, 'readwrite');
          tx.objectStore(IDB_MEMORY_BOOK_STORE_NAME).delete(cleanId);
          tx.oncomplete = () => resolve(undefined);
          tx.onerror = () => reject(tx.error || new Error('memory_books delete failed'));
          tx.onabort = () => reject(tx.error || new Error('memory_books delete aborted'));
        });
      } finally {
        db.close();
      }
    }
    const after = await loadMemoryBookRecord(cleanId);
    if (after) throw new Error('memory_book_delete_verify_failed');
    if (options.bumpVersion !== false) {
      bumpDataVersion('memory_book_deleted', `memorybook:${cleanId}:`);
    }
    return true;
  });
}

/**
 * 在单一 IndexedDB readwrite 事务内原子执行「删除目标记忆书 + 写入持久化墓碑」，
 * 任意一步失败则整事务回滚，保证热缓存与冷读永不分裂（v2.0.6 R06）
 * @param {string} spaceId
 * @param {Record<string, any>} tombstoneRecord
 * @param {{ bumpVersion?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export function deleteMemoryBookRecordWithTombstone(spaceId, tombstoneRecord, options = {}) {
  const cleanId = String(spaceId || '').trim();
  const tombstoneKey = String(tombstoneRecord?.spaceId || '').trim();
  if (!cleanId || !tombstoneKey) return Promise.reject(new Error('invalid_tombstone_delete_args'));
  return runSerialDocTask(`membook:${cleanId}`, async () => {
    const writeToken = `mbw_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const payload = {
      ...cloneMemoryBookJson(tombstoneRecord),
      spaceId: tombstoneKey,
      _isMetaRecord: true,
      _memoryBookWriteToken: writeToken,
      savedAt: new Date().toISOString(),
    };

    if (typeof indexedDB === 'undefined') {
      const prevBook = memoryBookFallbackStore.has(cleanId)
        ? cloneMemoryBookJson(memoryBookFallbackStore.get(cleanId))
        : null;
      const prevTombstone = memoryBookFallbackStore.has(tombstoneKey)
        ? cloneMemoryBookJson(memoryBookFallbackStore.get(tombstoneKey))
        : null;
      try {
        memoryBookFallbackStore.delete(cleanId);
        memoryBookFallbackStore.set(tombstoneKey, cloneMemoryBookJson(payload));
      } catch (err) {
        if (prevBook) memoryBookFallbackStore.set(cleanId, prevBook);
        if (prevTombstone) memoryBookFallbackStore.set(tombstoneKey, prevTombstone);
        else memoryBookFallbackStore.delete(tombstoneKey);
        throw err;
      }
    } else {
      const db = await openMemoryBookIndexedDB();
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(IDB_MEMORY_BOOK_STORE_NAME, 'readwrite');
          let settled = false;
          const fail = (err) => {
            if (settled) return;
            settled = true;
            reject(err);
          };
          tx.oncomplete = () => {
            if (settled) return;
            settled = true;
            resolve(undefined);
          };
          tx.onerror = () => fail(tx.error || new Error('memory_books atomic delete failed'));
          tx.onabort = () => fail(tx.error || new Error('memory_books atomic delete aborted'));
          try {
            const store = tx.objectStore(IDB_MEMORY_BOOK_STORE_NAME);
            store.delete(cleanId);
            store.put(payload);
          } catch (err) {
            try {
              tx.abort();
            } catch {
              // ignore abort error
            }
            fail(err);
          }
        });
      } finally {
        db.close();
      }
    }

    const [afterBook, afterTombstone] = await Promise.all([
      loadMemoryBookRecord(cleanId),
      loadMemoryBookRecord(tombstoneKey),
    ]);
    if (afterBook || !afterTombstone || afterTombstone._memoryBookWriteToken !== writeToken) {
      throw new Error('memory_book_atomic_delete_verify_failed');
    }
    if (options.bumpVersion !== false) {
      bumpDataVersion('memory_book_deleted', `memorybook:${cleanId}:`);
    }
    return true;
  });
}

/**
 * 清理无 IndexedDB 环境的记忆书离线回退表（仅测试隔离）
 */
export function clearMemoryBookFallbackStore() {
  memoryBookFallbackStore.clear();
}
