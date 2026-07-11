// ============================================================
// process-store.js -- 工艺参数库 IndexedDB 持久化层
// ============================================================
// 数据库：cad-projects (与 project-store.js 共用)
// 对象仓库：processes (keyPath = id, DB_VERSION=2 新增)
// 记录结构：
//   {
//     id: string,            // UUID
//     name: string,          // 工艺名称, e.g. "紫铜-T2-标准"
//     material: string,      // 材料大类, e.g. "紫铜", "黄铜", "铝"
//     flatK: number,
//     flatR: number,
//     vertK: number,
//     vertR: number,
//     twistC: number,
//     createdAt: number,
//     updatedAt: number,
//   }
// ============================================================

const DB_NAME = 'cad-projects';
const DB_VERSION = 2;
const STORE = 'processes';

// ============================================================
// 打开数据库（带升级处理）
// ============================================================
function openDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            // v1 已有 projects store (由 project-store.js 创建)
            // v2 新增 processes store
            if (!db.objectStoreNames.contains(STORE)) {
                const store = db.createObjectStore(STORE, { keyPath: 'id' });
                store.createIndex('material', 'material', { unique: false });
                store.createIndex('updatedAt', 'updatedAt', { unique: false });
            }
            // 如果从 v1 升级且 projects store 已存在，确保不破坏
            if (!db.objectStoreNames.contains('projects')) {
                const pstore = db.createObjectStore('projects', { keyPath: 'id' });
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
 * 列出所有工艺参数（按 updatedAt 倒序）
 * @returns {Promise<Array<{id,name,material,flatK,flatR,vertK,vertR,twistC,createdAt,updatedAt}>>}
 */
export async function listAll() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const idx = tx.objectStore(STORE).index('updatedAt');
        const out = [];
        const cursorReq = idx.openCursor(null, 'prev');
        cursorReq.onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
                out.push(cursor.value);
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
 * 获取单条工艺参数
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
 * 写入（新建或覆盖）一条工艺参数记录
 * @param {record} record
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
 * 删除一条工艺参数记录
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

/**
 * 生成 UUID
 * @returns {string}
 */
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
