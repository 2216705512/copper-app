// ============================================================
// project-model.js —— Project 协调层
// ============================================================
// 职责：
//   1. 协调 OcafDocument（C++ OCAF 文档）+ ProjectStore（IndexedDB）
//      + AssemblyAdapter（OCAF → AppNode）
//   2. 维护"当前工程"概念（单例：同时只有一个工程打开）
//   3. 暴露事件回调，供 UI 层（index.html）订阅：
//      - onProjectOpened(project)       工程打开后
//      - onProjectClosed(project)       工程关闭后
//      - onAssemblyAdded(project, asm)  装配体添加后（UI 据此渲染 THREE.Group）
//      - onAssemblyRemoved(project, tag) 装配体移除后（UI 据此从场景移除）
//      - onProjectSaved(project)        工程保存后
//
// 内存约定：
//   Project.doc 在会话内常驻；仅在 saveProject / closeProject 时
//   触发 doc.save() / doc.delete()。Three.js Group 由 UI 层管理。
// ============================================================

import { OcafDocument } from './ocaf-document.js';
import * as store from './project-store.js';
import { buildAssemblyAppNodes, resetAssemblyState } from './assembly-adapter.js';

// ============================================================
// 展开系数默认值
// ============================================================
export const DEFAULT_UNFOLD_PARAMS = Object.freeze({
    flatK: -1,
    flatR: -1,
    vertK: -1,
    vertR: -1,
    twistC: 1.0,
});

function normalizeUnfoldParams(p) {
    if (!p || typeof p !== 'object') return { ...DEFAULT_UNFOLD_PARAMS };
    return {
        flatK: Number.isFinite(p.flatK) ? p.flatK : DEFAULT_UNFOLD_PARAMS.flatK,
        flatR: Number.isFinite(p.flatR) ? p.flatR : DEFAULT_UNFOLD_PARAMS.flatR,
        vertK: Number.isFinite(p.vertK) ? p.vertK : DEFAULT_UNFOLD_PARAMS.vertK,
        vertR: Number.isFinite(p.vertR) ? p.vertR : DEFAULT_UNFOLD_PARAMS.vertR,
        twistC: Number.isFinite(p.twistC) ? p.twistC : DEFAULT_UNFOLD_PARAMS.twistC,
    };
}

// ============================================================
// Project 类
// ============================================================
class Project {
    constructor({ id, name, doc, createdAt, updatedAt, unfoldParams,
                  classifyCache, unfoldFeaturesCache, unfoldedStepCache,
                  lapWireResult, processId, processName }) {
        this.id = id;
        this.name = name;
        this.doc = doc;                    // OcafDocument 实例
        this.createdAt = createdAt;
        this.updatedAt = updatedAt;
        this.unfoldParams = normalizeUnfoldParams(unfoldParams); // 工艺参数
        this.processId = processId || '';     // 挂载的工艺记录 ID
        this.processName = processName || ''; // 挂载的工艺名称
        /** @type {Map<number, {tag, name, appNodeRoot}>} */
        this.assemblies = new Map();
        this.dirty = false;
        // 分类 / 展开结果缓存 (随工程持久化)
        // classifyCache:        Array<{nodeId, type, thick, width, msg}> | null
        // unfoldFeaturesCache:  Array<{nodeId, feat}> | null  (feat 为可 JSON 化对象)
        // unfoldedStepCache:    Array<{nodeId, stepBytes: Uint8Array}> | null
        // lapWireResult:        JSON 对象 | null  (搭接检测结果, WASM 返回的 JSON)
        this.classifyCache = classifyCache || null;
        this.unfoldFeaturesCache = unfoldFeaturesCache || null;
        this.unfoldedStepCache = unfoldedStepCache || null;
        this.lapWireResult = lapWireResult || null;
    }
}

// ============================================================
// 模块状态
// ============================================================
let currentProject = null;

// 事件回调（由 UI 层赋值）
export const events = {
    onProjectOpened: null,     // (project) => void
    onProjectClosed: null,     // (project) => void
    onAssemblyAdded: null,     // (project, {tag, name, appNodeRoot}) => void
    onAssemblyRemoved: null,   // (project, tag) => void
    onProjectSaved: null,      // (project) => void
};

// ============================================================
// 内部工具
// ============================================================
function nowMs() { return Date.now(); }

function assertCurrent(id) {
    if (!currentProject || currentProject.id !== id) {
        throw new Error(`工程 ${id} 未打开（当前工程: ${currentProject?.id ?? '无'}）`);
    }
}

// ============================================================
// 公共 API
// ============================================================

/**
 * 列出所有工程摘要（按 updatedAt 倒序）
 * @returns {Promise<Array<{id, name, createdAt, updatedAt, size}>>}
 */
export async function listProjects() {
    return store.listAll();
}

/**
 * 创建新工程并打开
 * - 新建空 OCAF 文档
 * - 立即写入 IndexedDB（空 .xbf 字节）
 * - 设为 currentProject
 * @param {string} name
 * @returns {Promise<Project>}
 */
export async function createProject(name) {
    if (currentProject) {
        throw new Error(`已有工程打开（${currentProject.name}），请先关闭`);
    }
    const id = store.uuid();
    const ts = nowMs();
    const doc = new OcafDocument();
    // 立即保存一次，建立 IndexedDB 记录
    const xbfBytes = doc.save();
    const unfoldParams = { ...DEFAULT_UNFOLD_PARAMS };
    await store.put({ id, name, createdAt: ts, updatedAt: ts, xbfBytes, unfoldParams, processId: '', processName: '' });

    currentProject = new Project({ id, name, doc, createdAt: ts, updatedAt: ts, unfoldParams, processId: '', processName: '' });
    resetAssemblyState();
    events.onProjectOpened?.(currentProject);
    return currentProject;
}

/**
 * 用从 .occf 加载的缓存数据填充已打开工程的分类/展开缓存
 * (用于 loadClassificationFile 自动创建工程后恢复缓存)
 */
export function setProjectCaches(id, { classifyCache, unfoldFeaturesCache, unfoldedStepCache, lapWireResult }) {
    assertCurrent(id);
    const proj = currentProject;
    if (classifyCache !== undefined) proj.classifyCache = classifyCache;
    if (unfoldFeaturesCache !== undefined) proj.unfoldFeaturesCache = unfoldFeaturesCache;
    if (unfoldedStepCache !== undefined) proj.unfoldedStepCache = unfoldedStepCache;
    if (lapWireResult !== undefined) proj.lapWireResult = lapWireResult;
    proj.dirty = true;
}

/**
 * 打开已有工程
 * - 从 IndexedDB 读取 .xbf 字节
 * - OcafDocument.load(bytes)
 * - 构建所有装配体的 AppNode 树
 * @param {string} id
 * @returns {Promise<Project>}
 */
export async function openProject(id) {
    if (currentProject) {
        throw new Error(`已有工程打开（${currentProject.name}），请先关闭`);
    }
    const record = await store.get(id);
    if (!record) throw new Error(`工程 ${id} 不存在`);

    const doc = OcafDocument.load(record.xbfBytes);
    if (!doc) throw new Error(`工程 ${record.name} 加载失败（.xbf 解析错误）`);

    currentProject = new Project({
        id: record.id,
        name: record.name,
        doc,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        unfoldParams: record.unfoldParams,
        classifyCache: record.classifyCache || null,
        unfoldFeaturesCache: record.unfoldFeaturesCache || null,
        unfoldedStepCache: record.unfoldedStepCache || null,
        lapWireResult: record.lapWireResult || null,
        processId: record.processId || '',
        processName: record.processName || '',
    });

    // 构建所有装配体的 AppNode 树
    resetAssemblyState();
    const asmNodes = buildAssemblyAppNodes(currentProject.doc);
    for (const asm of asmNodes) {
        currentProject.assemblies.set(asm.tag, asm);
    }

    events.onProjectOpened?.(currentProject);
    return currentProject;
}

/**
 * 关闭当前工程（释放 WASM 文档对象）
 * @param {string} id
 */
export function closeProject(id) {
    assertCurrent(id);
    const proj = currentProject;
    proj.doc.delete();
    proj.assemblies.clear();
    currentProject = null;
    events.onProjectClosed?.(proj);
}

/**
 * 保存当前工程到 IndexedDB
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function saveProject(id) {
    assertCurrent(id);
    const proj = currentProject;
    const xbfBytes = proj.doc.save();
    const ts = nowMs();
    await store.put({
        id: proj.id,
        name: proj.name,
        createdAt: proj.createdAt,
        updatedAt: ts,
        xbfBytes,
        unfoldParams: proj.unfoldParams,
        classifyCache: proj.classifyCache || null,
        unfoldFeaturesCache: proj.unfoldFeaturesCache || null,
        unfoldedStepCache: proj.unfoldedStepCache || null,
        lapWireResult: proj.lapWireResult || null,
        processId: proj.processId || '',
        processName: proj.processName || '',
    });
    proj.updatedAt = ts;
    proj.dirty = false;
    events.onProjectSaved?.(proj);
}

/**
 * 删除工程（IndexedDB 移除记录；若为当前工程，先关闭）
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function deleteProject(id) {
    if (currentProject && currentProject.id === id) {
        closeProject(id);
    }
    await store.remove(id);
}

/**
 * 重命名工程
 * @param {string} id
 * @param {string} newName
 * @returns {Promise<void>}
 */
export async function renameProject(id, newName) {
    if (currentProject && currentProject.id === id) {
        currentProject.name = newName;
        currentProject.dirty = true;
        await saveProject(id);
    } else {
        const record = await store.get(id);
        if (!record) throw new Error(`工程 ${id} 不存在`);
        record.name = newName;
        record.updatedAt = nowMs();
        await store.put(record);
    }
}

/**
 * 添加装配体（导入 STEP）
 * - 调用 doc.addAssemblyFromStep
 * - 构建该装配体的 AppNode 树
 * - 触发 onAssemblyAdded 事件（UI 据此渲染 THREE.Group）
 * @param {string} id
 * @param {Uint8Array} stepBytes
 * @param {string} name
 * @returns {Promise<number>} 新装配体的 label tag
 */
export async function addAssembly(id, stepBytes, name) {
    assertCurrent(id);
    const proj = currentProject;
    const tag = proj.doc.addAssemblyFromStep(stepBytes, name);
    if (tag < 0) throw new Error('STEP 导入失败');

    // 取该装配体的 AppNode 子树
    // 注意：这里再次调用 getShapeNodeTree() 取整树后按索引挑选，
    // 因为 OCAF API 暂未暴露按 tag 取单树的方法（见 assembly-adapter.js 注释）
    const { buildSingleAssemblyAppNode } = await import('./assembly-adapter.js');
    const asm = buildSingleAssemblyAppNode(proj.doc, tag);
    if (!asm) throw new Error(`装配体 tag=${tag} 构建失败`);

    proj.assemblies.set(tag, asm);
    proj.dirty = true;
    events.onAssemblyAdded?.(proj, asm);
    return tag;
}

/**
 * 移除装配体
 * - 触发 onAssemblyRemoved 事件（UI 先从场景移除 Group）
 * - 调用 doc.removeAssembly
 * @param {string} id
 * @param {number} tag
 * @returns {Promise<void>}
 */
export async function removeAssembly(id, tag) {
    assertCurrent(id);
    const proj = currentProject;
    if (!proj.assemblies.has(tag)) {
        throw new Error(`装配体 tag=${tag} 不在工程 ${id} 中`);
    }
    // 先通知 UI 移除 THREE.Group（事件回调同步执行）
    events.onAssemblyRemoved?.(proj, tag);
    // 再从内存与 OCAF 文档移除
    proj.assemblies.delete(tag);
    const ok = proj.doc.removeAssembly(tag);
    if (!ok) console.warn(`OCAF 移除装配体 tag=${tag} 失败（可能已不存在）`);
    proj.dirty = true;
}

/**
 * 获取当前工程
 * @returns {Project | null}
 */
export function getCurrentProject() {
    return currentProject;
}

/**
 * 更新当前工程的展开系数 (仅内存；下次 saveProject 时持久化)
 * @param {string} id
 * @param {{flatK,flatR,vertK,vertR,twistC}} params
 * @param {{processId?:string, processName?:string}} [meta] 挂载的工艺记录元信息
 */
export function setUnfoldParams(id, params, meta) {
    assertCurrent(id);
    const proj = currentProject;
    const next = normalizeUnfoldParams({ ...proj.unfoldParams, ...params });
    proj.unfoldParams = next;
    if (meta) {
        if (typeof meta.processId !== 'undefined') proj.processId = meta.processId;
        if (typeof meta.processName !== 'undefined') proj.processName = meta.processName;
    }
    proj.dirty = true;
}
