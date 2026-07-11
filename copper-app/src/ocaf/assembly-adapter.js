// ============================================================
// assembly-adapter.js —— 工程装配体 → layer2 AppNode 桥接
// ============================================================
// 纯 JS 方案：每个装配体的 STEP 字节 → parseFile → convertShapeNodeTree
// （真 OCAF 方案会用 doc.getShapeNodeTree()，这里降级为逐装配体解析）
// ============================================================

import { parseFile } from '../pipeline/wasm-parser.js';
import { convertShapeNodeTree, clearNodeMap, resetNodeIdSeq } from '../pipeline/shape-bridge.js';

/**
 * 重置装配体相关全局状态
 * 切换工程前调用：清空 nodeId→AppNode 映射、重置 nodeId 序列
 */
export function resetAssemblyState() {
    clearNodeMap();
    resetNodeIdSeq();
}

/**
 * 解析单个装配体的 STEP 字节 → AppNode 根
 * @param {Uint8Array} stepBytes
 * @param {string} name
 * @returns {object} AppNode 根（不含 tag，由调用方包装）
 */
export function parseAssemblyToAppNode(stepBytes, name) {
    const shapeNode = parseFile(stepBytes, 'step');
    if (!shapeNode) throw new Error(`STEP 解析失败: ${name}`);
    const appNodeRoot = convertShapeNodeTree(shapeNode);
    // 用工程中的装配体名称覆盖 STEP 内部的根节点名（STEP 根常叫 "Shapes"）
    appNodeRoot.name = name;
    // 不 delete shapeNode，因为 AppNode 持有 shape 引用（参见 shape-bridge.js:168 注释）
    return appNodeRoot;
}

/**
 * 构建工程内所有装配体的 AppNode 子树
 *
 * @param {OcafDocument} doc - 已打开的工程文档
 * @returns {Array<{tag: number, name: string, appNodeRoot: object}>}
 *          每项对应一个装配体；tag = 装配体在 doc.assemblies 中的索引
 */
export function buildAssemblyAppNodes(doc) {
    const assemblies = doc.listAssemblies();
    if (assemblies.length === 0) return [];

    const result = [];
    for (const asmInfo of assemblies) {
        const stepBytes = doc.getAssemblyBytes(asmInfo.tag);
        if (!stepBytes) continue;
        const appNodeRoot = parseAssemblyToAppNode(stepBytes, asmInfo.name);
        result.push({
            tag: asmInfo.tag,
            name: asmInfo.name,
            appNodeRoot,
        });
    }
    return result;
}

/**
 * 构建单个装配体的 AppNode 子树（用于新增装配体后增量渲染）
 *
 * @param {OcafDocument} doc
 * @param {number} tag - 装配体索引
 * @returns {{tag, name, appNodeRoot} | null} 未找到返回 null
 */
export function buildSingleAssemblyAppNode(doc, tag) {
    const stepBytes = doc.getAssemblyBytes(tag);
    if (!stepBytes) return null;
    const assemblies = doc.listAssemblies();
    const info = assemblies.find(a => a.tag === tag);
    if (!info) return null;
    const appNodeRoot = parseAssemblyToAppNode(stepBytes, info.name);
    return { tag, name: info.name, appNodeRoot };
}
