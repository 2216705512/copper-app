// ============================================================
// Layer②: TS 桥接层 — ShapeNode 树 → AppNode 树
// ============================================================
// 对应 chili3d 源码:
//   packages/wasm/src/converter.ts → OccShapeConverter.addShapeNode()
//
// 本层职责:
//   1. 递归遍历 C++ ShapeNode 树
//   2. 将 WASM 的 TopoDS_Shape 包装为 OccShape (TS 对象)
//   3. 将颜色映射为材质 ID
//   4. 构建应用层节点树: EditableShapeNode (有几何) / GroupNode (容器)
//
// 数据流:
//   ShapeNode (C++ 对象)
//     → OccShape.wrap(shape) → OccShape (TS 包装)
//     → color → materialId
//     → AppNode { name, shape?, materialId?, children: AppNode[] }
// ============================================================

// ---- 数据结构定义 ----

/** 颜色 → 材质映射 */
const colorToMaterial = new Map();
let materialCounter = 0;

/** 默认颜色 */
const DEFAULT_COLOR = '#808080';

/**
 * nodeId → AppNode 全局映射
 * 用于"只展开选中零件": 通过 nodeId 反查到对应的 AppNode，
 * 进而拿到它的 TopoDS_Shape，用 Converter.convertToStep 导出单零件 STEP。
 */
const nodeIdToAppNode = new Map();

/**
 * 应用层节点 (对应 chili3d 的 EditableShapeNode / GroupNode)
 *
 * chili3d 中的区别:
 *   EditableShapeNode: 有 shape + materialId，是叶子节点
 *   GroupNode:         无 shape，是容器节点
 * 这里简化为统一的 AppNode，用 hasShape() 区分
 */
export class AppNode {
    constructor({ name, shape, materialId, nodeId, children }) {
        this.name = name;
        this.shape = shape;         // OccShape | null
        this.materialId = materialId; // string | null
        this.nodeId = nodeId;       // string — 唯一标识，用于双向选择
        this.children = children || []; // AppNode[]
    }

    hasShape() {
        return this.shape !== null;
    }
}

// ---- 颜色 → 材质映射 ----

/**
 * 将颜色字符串映射为材质 ID
 * 相同颜色共享同一nodeIdToAppNode材质 (与 chili3d converter.ts 逻辑一致)
 *
 * chili3d 原始代码:
 *   const getMaterialId = (document, color) => {
 *       const c = color ?? "#808080";
 *       if (!colorMap.has(c)) {
 *           const material = new Material({ document, name: c, color: parseInt(c.slice(1), 16) });
 *           document.modelManager.materials.push(material);
 *           colorMap.set(c, material.id);
 *       }
 *       return colorMap.get(c);
 *   };
 */
export function getMaterialId(color) {
    const c = color || DEFAULT_COLOR;
    if (!colorToMaterial.has(c)) {
        const id = `material_${materialCounter++}`;
        colorToMaterial.set(c, { id, color: c });
    }
    return colorToMaterial.get(c).id;
}

/**
 * 清空 nodeId → AppNode 映射 (每次加载新模型前调用)
 */
export function clearNodeMap() {
    nodeIdToAppNode.clear();
}

/**
 * 遍历已有的 AppNode 树, 重新注册到 nodeIdToAppNode 映射
 *
 * 用途: 工程模式下 renderProjectScene 复用已生成的装配体 AppNode,
 *   但 clearNodeMap() 会清空映射。本函数在不重新 parse STEP 的前提下
 *   恢复映射, 保证 getAppNodeByNodeId() 能正确返回 (展开/分类依赖它)。
 *
 * @param {AppNode} appNode - 已存在的 AppNode 子树根
 */
export function registerAppNodeTree(appNode) {
    nodeIdToAppNode.set(appNode.nodeId, appNode);
    for (const child of appNode.children) {
        registerAppNodeTree(child);
    }
}

/**
 * 通过 nodeId 查找 AppNode (供"只展开选中零件"使用)
 * @param {string} nodeId
 * @returns {AppNode | undefined}
 */
export function getAppNodeByNodeId(nodeId) {
    return nodeIdToAppNode.get(nodeId);
}

/** 获取材质信息 */
export function getMaterial(materialId) {
    for (const [, mat] of colorToMaterial) {
        if (mat.id === materialId) return mat;
    }
    return null;
}

/** 获取所有材质 */
export function getAllMaterials() {
    return [...colorToMaterial.values()];
}

// ---- 核心: ShapeNode → AppNode 递归转换 ----

/**
 * 递归将 C++ ShapeNode 树转换为应用层 AppNode 树
 *
 * 对应 chili3d converter.ts 的 addShapeNode() 方法:
 *
 *   private readonly addShapeNode = (
 *       collector, folder, node, children, getMaterialId
 *   ) => {
 *       // 1. 有几何 → 创建 EditableShapeNode
 *       if (node.shape && !node.shape.isNull()) {
 *           const shape = OccShape.wrap(node.shape);
 *           const material = getMaterialId(folder.document, node.color);
 *           folder.add(new EditableShapeNode({
 *               document: folder.document, name: node.name,
 *               shape, materialId: material,
 *           }));
 *       }
 *       // 2. 递归子节点
 *       children.forEach((child) => {
 *           collector(child);
 *           const subChildren = child.getChildren();
 *           const childFolder = subChildren.length > 1
 *               ? new GroupNode({ document: folder.document, name: child.name })
 *               : folder;
 *           if (subChildren.length > 1) folder.add(childFolder);
 *           this.addShapeNode(collector, childFolder, child, subChildren, getMaterialId);
 *       });
 *   };
 *
 * 简化策略:
 *   - chili3d 中子节点 > 1 时创建 GroupNode，否则平铺到父级
 *   - 这里直接保留树形结构，不做平铺优化
 */
let _nodeIdSeq = 0;

export function resetNodeIdSeq() {
    _nodeIdSeq = 0;
}

export function convertShapeNodeTree(shapeNode) {
    const children = shapeNode.getChildren();
    const nodeId = `node_${_nodeIdSeq++}`;

    // ① 有几何数据 → 创建叶子节点 (对应 EditableShapeNode)
    let shape = null;
    let materialId = null;

    if (shapeNode.shape && !shapeNode.shape.isNull()) {
        shape = shapeNode.shape;
        materialId = getMaterialId(shapeNode.color);
    }

    // ② 递归处理子节点
    //    注意: 不要在这里 child.delete()，否则 shape 会被释放。
    //    shape 引用会保留在 AppNode 中，供"只展开选中零件"使用
    //    (用 Converter.convertToStep([shape]) 导出单零件 STEP)。
    //    WASM 内存会在页面卸载时统一回收，这里不做提前 delete。
    const appChildren = [];
    for (const child of children) {
        appChildren.push(convertShapeNodeTree(child));
    }

    const appNode = new AppNode({
        name: shapeNode.name || 'unnamed',
        shape,
        materialId,
        nodeId,
        children: appChildren,
    });

    // 注册到全局映射表，供后续"只展开选中零件"反查
    nodeIdToAppNode.set(nodeId, appNode);

    return appNode;
}

/**
 * 打印 AppNode 树 (调试用)
 */
export function printAppNodeTree(node, indent = 0) {
    const prefix = '  '.repeat(indent);
    const type = node.hasShape() ? 'Shape' : 'Group';
    const mat = node.materialId ? ` [${node.materialId}]` : '';
    console.log(`${prefix}${node.name} (${type})${mat}`);
    for (const child of node.children) {
        printAppNodeTree(child, indent + 1);
    }
}
