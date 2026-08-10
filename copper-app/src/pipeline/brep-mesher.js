// ============================================================
// Layer③: 核心层 — AppNode → MeshData (B-Rep 网格化)
// ============================================================
// 对应 chili3d 源码:
//   packages/wasm/src/shape.ts → OccShape.mesh (懒加载)
//   packages/wasm/src/shape.ts → Mesher 类
//
// 本层职责:
//   1. 对每个有几何的 AppNode，调用 WASM Mesher 进行三角化
//   2. 将 C++ 返回的原始数组解析为结构化的 MeshData
//   3. MeshData 包含: FaceMeshData (面) + EdgeMeshData (边)
//
// 数据流:
//   TopoDS_Shape (B-Rep 精确曲面)
//     → wasm.Mesher(shape, 精度, 相对偏转)
//     → occMesher.mesh() → { faceMeshData, edgeMeshData }
//     → FaceMeshData { position, normal, uv, index, group }
//     → EdgeMeshData { position, group }
// ============================================================

// ---- 数据结构定义 ----

/**
 * 面网格数据
 *
 * chili3d shape.ts 中 parseFaceMeshData():
 *   const position = new Float32Array(faceMeshData.position);
 *   const normal = new Float32Array(faceMeshData.normal);
 *   const uv = new Float32Array(faceMeshData.uv);
 *   const index = new Uint32Array(faceMeshData.index);
 *   const range = getFaceRanges(faceMeshData);
 *   return { position, normal, uv, index, range, color: undefined, groups: [] };
 */
export class FaceMeshData {
    constructor(position, normal, uv, index, group) {
        this.position = position;  // Float32Array - 顶点位置 [x,y,z, x,y,z, ...]
        this.normal = normal;      // Float32Array - 法线     [nx,ny,nz, nx,ny,nz, ...]
        this.uv = uv;              // Float32Array - UV坐标   [u,v, u,v, ...]
        this.index = index;        // Uint32Array  - 三角面索引 [i0,i1,i2, ...]
        this.group = group;        // Array        - 面分组信息 [start0,count0, start1,count1, ...]
    }

    get triangleCount() {
        return this.index ? this.index.length / 3 : 0;
    }

    /**
     * 获取某个面在 index 数组中的三角形范围 (用于高亮)
     * @param {number} faceIdx - face 在 group 中的索引
     * @returns {{start: number, count: number} | null}
     */
    getFaceRange(faceIdx) {
        if (!this.group) return null;
        const i = faceIdx * 2;
        if (i + 1 >= this.group.length) return null;
        return { start: this.group[i], count: this.group[i + 1] };
    }
}

/**
 * 边网格数据
 *
 * chili3d shape.ts 中 parseEdgeMeshData():
 *   const position = new Float32Array(edgeMeshData.position);
 *   const range = getEdgeRanges(edgeMeshData);
 *   return { lineType: undefined, position, range, color: undefined };
 */
export class EdgeMeshData {
    constructor(position, group) {
        this.position = position;  // Float32Array - 边线顶点 [x,y,z, x,y,z, ...]
        this.group = group;        // Array        - 边分组信息
    }

    get lineSegmentCount() {
        return this.position ? this.position.length / 6 : 0; // 每条线段2个顶点
    }
}

/**
 * 完整网格数据 (面 + 边)
 */
export class MeshData {
    constructor(faces, edges) {
        this.faces = faces;  // FaceMeshData | null
        this.edges = edges;  // EdgeMeshData | null
    }
}

// ---- 核心: B-Rep → 三角网格 ----

/**
 * 对单个 TopoDS_Shape 进行网格化
 *
 * chili3d shape.ts 中 Mesher 类的核心逻辑:
 *
 *   export class Mesher implements IShapeMeshData, IDisposable {
 *       private mesh() {
 *           if (this._isMeshed) return;
 *           this._isMeshed = true;
 *           gc((c) => {
 *               const occMesher = c(new wasm.Mesher(this.shape.shape, 0.005, true));
 *               const meshData = c(occMesher.mesh());
 *               const faceMeshData = c(meshData.faceMeshData);
 *               const edgeMeshData = c(meshData.edgeMeshData);
 *               this._faces = this.parseFaceMeshData(faceMeshData);
 *               this._lines = this.parseEdgeMeshData(edgeMeshData);
 *           });
 *       }
 *   }
 *
 * 关键参数:
 *   - 0.005: 线性偏转值 (精度)，越小越精细
 *   - true:  启用相对偏转 (大模型自动调高精度)
 *
 * @param {TopoDS_Shape} shape - WASM 中的 B-Rep 几何
 * @param {number} deflection - 网格化精度 (默认 0.1，chili3d 用 0.005)
 * @returns {MeshData}
 */
export function meshShape(shape, deflection = 0.1) {
    // 动态导入 WASM (避免循环依赖)
    const wasm = getWasm();

    // ① 创建 C++ Mesher 并执行三角化
    const occMesher = new wasm.Mesher(shape, deflection, true);
    const meshData = occMesher.mesh();

    // ② 解析面网格数据
    let faces = null;
    const faceData = meshData.faceMeshData;
    if (faceData.position.length > 0) {
        faces = new FaceMeshData(
            new Float32Array(faceData.position),
            new Float32Array(faceData.normal),
            new Float32Array(faceData.uv),
            new Uint32Array(faceData.index),
            faceData.group,
        );
    }

    // ③ 解析边网格数据
    let edges = null;
    const edgeData = meshData.edgeMeshData;
    if (edgeData.position.length > 0) {
        edges = new EdgeMeshData(
            new Float32Array(edgeData.position),
            edgeData.group,
        );
    }

    // ④ 释放 WASM 内存
    occMesher.delete();
    faceData.delete();
    meshData.delete();
    edgeData.delete();

    return new MeshData(faces, edges);
}

// ---- 递归处理整棵 AppNode 树 ----

/**
 * 递归对所有有几何的 AppNode 执行网格化
 *
 * @param {AppNode} appNode - 应用层节点树
 * @returns {MeshNode} 带网格数据的节点树
 */
export function meshAppNodeTree(appNode) {
    let meshData = null;

    if (appNode.hasShape()) {
        meshData = meshShape(appNode.shape);
    }

    const meshChildren = appNode.children.map(child => meshAppNodeTree(child));

    return {
        name: appNode.name,
        materialId: appNode.materialId,
        nodeId: appNode.nodeId,     // 从 AppNode 透传 nodeId
        meshData,                   // MeshData | null
        children: meshChildren,
    };
}

// WASM 引用 (由 layer1 设置)
let _wasmRef = null;

export function setWasmRef(wasm) {
    _wasmRef = wasm;
}

function getWasm() {
    if (!_wasmRef) throw new Error('WASM 引用未设置，请先调用 setWasmRef()');
    return _wasmRef;
}
