// ============================================================
// project-store.js —— IndexedDB 持久化层
// ============================================================
// 数据库：cad-projects
// 对象仓库：projects（keyPath = id）
// 记录结构：
//   {
//     id: string,            // UUID
//     name: string,          // 工程名
//     createdAt: number,     // 创建时间戳 (ms)
//     updatedAt: number,     // 更新时间戳 (ms)
//     xbfBytes: Uint8Array,  // OCAF .xbf 字节流
//     unfoldParams?: {       // 工艺参数 (展开系数) — v2 新增
//       flatK: number,
//       flatR: number,
//       vertK: number,
//       vertR: number,
//       twistC: number,
//     }
//   }
// 索引：updatedAt（用于按更新时间倒序列出）
// 注：unfoldParams 为普通字段，无需升级 DB schema；旧记录读取时
//     若无此字段，调用方应使用默认值 (见 project-model.js)
// ============================================================

const DB_NAME = 'cad-projects';
const DB_VERSION = 2;
const STORE = 'projects';

// ============================================================
// 打开数据库（带升级处理）
// ============================================================
function openDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            // v1: projects store
            if (!db.objectStoreNames.contains('projects')) {
                const store = db.createObjectStore('projects', { keyPath: 'id' });
                store.createIndex('updatedAt', 'updatedAt', { unique: false });
            }
            // v2: processes store (工艺参数库)
            if (!db.objectStoreNames.contains('processes')) {
                const pstore = db.createObjectStore('processes', { keyPath: 'id' });
                pstore.createIndex('material', 'material', { unique: false });
                pstore.createIndex('updatedAt', 'updatedAt', { unique: false });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

// ============================================================
// 公共 API
// ============================================================

/**
 * 列出所有工程摘要（按 updatedAt 倒序）
 * 不返回 xbfBytes（避免一次性加载所有字节）
 * @returns {Promise<Array<{id, name, createdAt, updatedAt, size}>>}
 */
export async function listAll() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const idx = tx.objectStore(STORE).index('updatedAt');
        const out = [];
        const cursorReq = idx.openCursor(null, 'prev');  // 倒序
        cursorReq.onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
                const v = cursor.value;
                out.push({
                    id: v.id,
                    name: v.name,
                    createdAt: v.createdAt,
                    updatedAt: v.updatedAt,
                    size: v.xbfBytes ? v.xbfBytes.byteLength : 0,
                    processId: v.processId || '',
                    processName: v.processName || '',
                });
                cursor.continue();
            } else {
                db.close();
                resolve(out);
            }
        };
        cursorReq.onerror = () => { db.close(); reject(cursorReq.error); };
    });
}

/**
 * 获取完整记录（含 xbfBytes）
 * @param {string} id
 * @returns {Promise<record | null>}
 */
export async function get(id) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).get(id);
        req.onsuccess = () => { db.close(); resolve(req.result || null); };
        req.onerror = () => { db.close(); reject(req.error); };
    });
}

/**
 * 写入（新建或覆盖）一条工程记录
 * @param {{id, name, createdAt, updatedAt, xbfBytes}} record
 * @returns {Promise<void>}
 */
export async function put(record) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const req = tx.objectStore(STORE).put(record);
        req.onsuccess = () => { db.close(); resolve(); };
        req.onerror = () => { db.close(); reject(req.error); };
    });
}

/**
 * 删除一条工程记录
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function remove(id) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const req = tx.objectStore(STORE).delete(id);
        req.onsuccess = () => { db.close(); resolve(); };
        req.onerror = () => { db.close(); reject(req.error); };
    });
}

// ============================================================
// 工具：生成 UUID（crypto.randomUUID 优先）
// ============================================================
export function uuid() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
        return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}
