// ============================================================
// Layer④: Three.js 层 — MeshData → Three.js 3D 对象
// ============================================================
// 对应 chili3d 源码:
//   packages/three/src/threeGeometry.ts       → ThreeGeometry 类
//   packages/three/src/threeGeometryFactory.ts → ThreeGeometryFactory 类
//
// 本层职责:
//   1. 将 FaceMeshData → THREE.BufferGeometry + THREE.Mesh
//   2. 将 EdgeMeshData → THREE.BufferGeometry + THREE.LineSegments
//   3. 递归构建 Three.js 场景树 (THREE.Group 层级)
//
// 数据流:
//   MeshData { faces, edges }
//     → FaceMeshData.position/normal/uv/index → BufferAttribute
//     → THREE.BufferGeometry → THREE.Mesh (面)
//     → EdgeMeshData.position → BufferAttribute
//     → THREE.BufferGeometry → THREE.LineSegments (边)
//     → THREE.Group (层级结构)
// ============================================================

import * as THREE from 'three';

// ---- 颜色工具 ----

const defaultColors = [
    0x4fc3f7, 0x81c784, 0xffb74d, 0xf06292, 0xba68c8,
    0x4db6ac, 0x7986cb, 0xa1887f, 0x90a4ae, 0xdce775,
];
let colorIndex = 0;

function hexToInt(hex) {
    if (!hex || typeof hex !== 'string') return null;
    const cleaned = hex.replace('#', '');
    if (cleaned.length === 6) return parseInt(cleaned, 16);
    return null;
}

function getNextColor() {
    const c = defaultColors[colorIndex % defaultColors.length];
    colorIndex++;
    return c;
}

// ---- 核心: MeshData → Three.js 对象 ----

/**
 * 从 FaceMeshData 创建 Three.js 面 Mesh
 *
 * chili3d threeGeometryFactory.ts 中 createFaceBufferGeometry():
 *
 *   static createFaceBufferGeometry(data: MeshLike) {
 *       const buff = new BufferGeometry();
 *       buff.setAttribute("position", new BufferAttribute(data.position, 3));
 *       buff.setAttribute("normal", new BufferAttribute(data.normal, 3));
 *       buff.setAttribute("uv", new BufferAttribute(data.uv, 2));
 *       if (data.index && data.index.length > 0)
 *           buff.setIndex(new BufferAttribute(data.index, 1));
 *       buff.computeBoundingBox();
 *       return buff;
 *   }
 *
 * chili3d threeGeometry.ts 中 initFaces():
 *
 *   private initFaces(data: FaceMeshData) {
 *       const buff = ThreeGeometryFactory.createFaceBufferGeometry(data);
 *       if (data.groups.length > 1) buff.groups = data.groups;
 *       this._faces = new Mesh(buff, this._faceMaterial);
 *       this._faces.layers.set(Constants.Layers.Solid);
 *       this.add(this._faces);
 *   }
 */
function createFaceMesh(faceMeshData, color) {
    const geometry = new THREE.BufferGeometry();

    // 顶点位置 (每3个float = 1个顶点)
    geometry.setAttribute('position',
        new THREE.BufferAttribute(faceMeshData.position, 3));

    // 法线 (每3个float = 1个法线)
    if (faceMeshData.normal.length > 0) {
        geometry.setAttribute('normal',
            new THREE.BufferAttribute(faceMeshData.normal, 3));
    }

    // UV 坐标 (每2个float = 1个UV)
    if (faceMeshData.uv.length > 0) {
        geometry.setAttribute('uv',
            new THREE.BufferAttribute(faceMeshData.uv, 2));
    }

    // 三角面索引
    if (faceMeshData.index.length > 0) {
        geometry.setIndex(
            new THREE.BufferAttribute(faceMeshData.index, 1));
    }

    // 如果没有法线，自动计算
    if (!faceMeshData.normal.length) {
        geometry.computeVertexNormals();
    }

    geometry.computeBoundingBox();

    const material = new THREE.MeshLambertMaterial({
        color,
        side: THREE.DoubleSide,
    });

    return new THREE.Mesh(geometry, material);
}

/**
 * 从 EdgeMeshData 创建 Three.js 边线
 *
 * chili3d threeGeometryFactory.ts 中 createEdgeBufferGeometry():
 *
 *   static createEdgeBufferGeometry(data: EdgeMeshData) {
 *       const buff = new LineSegmentsGeometry();
 *       buff.setPositions(data.position);
 *       buff.computeBoundingBox();
 *       return buff;
 *   }
 *
 * chili3d threeGeometry.ts 中 initEdges():
 *
 *   private initEdges(data: EdgeMeshData) {
 *       const buff = ThreeGeometryFactory.createEdgeBufferGeometry(data);
 *       this._edges = new LineSegments2(buff, defaultEdgeMaterial);
 *       this._edges.layers.set(Constants.Layers.Wireframe);
 *       this.add(this._edges);
 *   }
 *
 * 注: chili3d 使用 LineSegments2 (宽线渲染)，这里简化为 LineSegments
 */
function createEdgeLines(edgeMeshData) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position',
        new THREE.BufferAttribute(edgeMeshData.position, 3));

    const material = new THREE.LineBasicMaterial({
        color: 0x333333,
        linewidth: 1,
    });

    return new THREE.LineSegments(geometry, material);
}

// ---- 递归构建 Three.js 场景树 ----

/**
 * 递归将 MeshNode 树转换为 Three.js 对象树
 *
 * @param {Object} meshNode - layer3 产出的节点 { name, materialId, meshData, children }
 * @param {Function} getMaterialColor - materialId → 颜色值
 * @param {Object} stats - 统计信息收集器
 * @returns {THREE.Group}
 */
export function buildThreeSceneTree(meshNode, getMaterialColor, stats) {
    const group = new THREE.Group();
    group.name = meshNode.name;

    // 标记 nodeId 用于后续双向选择映射
    if (meshNode.nodeId !== undefined) {
        group.userData.nodeId = meshNode.nodeId;
    }

    if (meshNode.meshData) {
        const { faces, edges } = meshNode.meshData;

        // 面 Mesh — 模型统一黄色 (不再按 materialId 随机着色)
        if (faces) {
            const color = 0xffc107; // amber 黄色
            const faceMesh = createFaceMesh(faces, color);
            group.add(faceMesh);
            stats.faceCount += faces.triangleCount;
            stats.meshCount++;

            // 面 Mesh 也标记 nodeId（用于 Raycaster 拾取时反向查找）
            faceMesh.userData.nodeId = meshNode.nodeId;
            // 保存 FaceMeshData 引用 (含 TopoDS_Face 数组, 用于 B-Rep 精确拾取)
            faceMesh.userData.faceMeshData = faces;
        }

        // 边线
        if (edges) {
            const edgeLines = createEdgeLines(edges);
            group.add(edgeLines);
            stats.edgeCount += edges.lineSegmentCount;
        }
    }

    // 递归子节点
    for (const child of meshNode.children) {
        const childGroup = buildThreeSceneTree(child, getMaterialColor, stats);
        group.add(childGroup);
    }

    return group;
}

/**
 * 重置颜色索引 (每次加载新模型时调用)
 */
export function resetColorIndex() {
    colorIndex = 0;
}
