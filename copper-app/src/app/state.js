// ============================================================
// state.js — 全局共享状态 (所有模块通过此对象读写可变状态)
// ============================================================
// 使用单一对象便于跨模块共享可变状态 (ES Module import 是只读绑定,
// 无法直接重新赋值 imported let, 因此用对象属性持有)

export const state = {
  // --- 模型与渲染 ---
  currentModel: null,            // 当前 AppNode 树根 (MeshNode)
  rendererCtx: null,             // 渲染上下文 { scene, camera, renderer, controls }

  // --- 选择与高亮 ---
  selectedNodeId: null,          // 当前选中 nodeId
  nodeIdToGroup: new Map(),      // nodeId → THREE.Group
  nodeIdToTreeItem: new Map(),   // nodeId → <li> DOM element
};

// 高亮常量 (不可变, 直接导出) — 红铜色
export const HIGHLIGHT_EMISSIVE = 0xb87333;
export const HIGHLIGHT_EMISSIVE_I = 0.6;

// ============================================================
// 展开引擎状态
// ============================================================
export const unfoldState = {
  unfolderMod: null,             // sheet_metal_unfolder WASM 模块
  unfolderReady: false,
  preUnfoldSnapshot: null,       // 展开前模型快照
};

// ============================================================
// 分类视图状态
// ============================================================
export const classifyState = {
  originalMeshRoot: null,        // 原始 MeshNode 树根 (用于还原)
  classificationView: false,     // 当前是否处于分类视图
  classifyFullModel: null,      // 分类视图下暂存完整模型
  classifyShownNodeId: null,    // 当前在场景中渲染的零件 nodeId
  partClassifyCache: null,      // Map<nodeId, {type,thick,width}> 分类缓存
  unfoldFeaturesCache: null,    // Map<nodeId, {...}> 展开制造特征
  unfoldedStepCache: null,      // Map<nodeId, Uint8Array> 展开后 STEP 字节
  unfoldFailedNodes: null,      // Set<nodeId> 展开失败的零件 (用于树节点红色标注)
  originalStepBytes: null,      // 原始 STEP 字节 (OCAF 持久化)
  standaloneAssembliesCache: null, // v3 独立加载装配体 STEP 缓存
  bucketSets: null,             // Map<bucketNodeId, number> 条料加工桶的套数 (默认1)
  material: '紫铜',             // 当前工程材料 (默认紫铜)
  materialGrade: 'T2',          // 当前材料牌号 (默认T2)
};

// ============================================================
// 对比视图状态
// ============================================================
export const compareState = {
  comparisonGroup: null,          // (旧兼容) 对比视图展开模型 Group
  comparisonMode: false,          // 是否处于对比视图
  comparisonHiddenParts: null,    // (旧兼容)
  comparisonOriginalGroup: null, // (旧兼容)
  comparisonOriginalRotation: null, // (旧兼容)
  // ★ 分屏对比视图
  compareOverlay: null,
  compareRendererOrig: null,
  compareRendererUnfold: null,
  compareOrigGroup: null,
  compareUnfoldGroup: null,
};

// ============================================================
// 测距状态
// ============================================================
export const measureState = {
  measureMode: false,
  measurePoints: [],
  measureLabels: [],
};

// ============================================================
// 搭接线检测状态
// ============================================================
export const lapWireState = {
  lapMod: null,                 // lap_wire WASM 模块 (懒加载)
  lapWireGroup: null,           // Three.js Group (含所有搭接线标记)
  lapWireResult: null,          // 最近一次检测的 JSON 结果
};
