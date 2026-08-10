// ============================================================
// unfold.js — 钣金展开 + 还原 + 批量展开
// ============================================================
import { state, classifyState as cs, unfoldState, lapWireState } from '../app/state.js';
import { dom } from '../app/dom.js';
import { getWasm } from '../pipeline/wasm-parser.js';
import { getAppNodeByNodeId } from '../pipeline/shape-bridge.js';
import { buildTreeUI, buildNodeIdMap, clearSelection, renderModelOverview, renderPropertyPanel } from '../ui/tree.js';
import { showBatchUnfoldIfApplicable, buildClassifiedTree } from './classify.js';
import * as projectModel from '../ocaf/project-model.js';
import * as THREE from 'three';

const s = state;

// ============================================================
// WASM 展开调用 — computeManufactureFeatureAndBox(stepData, stepSize, flatK, flatR, vertK, vertR, twistC)
//   返回 { feature: 制造特征 JSON 对象, unfoldedStep: 展开后 STEP 字符串 (Uint8Array) }
//   失败抛异常 (附加 _getLastError 内容)
// ============================================================
function callUnfoldWasm(appNode) {
  const wasm = getWasm();
  const stepText = wasm.Converter.convertToStep([appNode.shape]);
  if (!stepText) throw new Error('convertToStep 失败 (返回空)');

  const stepBytes = new TextEncoder().encode(stepText);
  const mod = unfoldState.unfolderMod;
  const ptr = mod._malloc(stepBytes.byteLength);
  mod.writeArrayToMemory(stepBytes, ptr);

  try {
    // 优先使用当前工程挂载的工艺参数；若未打开工程则用默认值
    const proj = projectModel.getCurrentProject();
    const up = proj?.unfoldParams || projectModel.DEFAULT_UNFOLD_PARAMS;
    const flatK = Number.isFinite(up.flatK) ? up.flatK : -1;
    const flatR = Number.isFinite(up.flatR) ? up.flatR : -1;
    const vertK = Number.isFinite(up.vertK) ? up.vertK : -1;
    const vertR = Number.isFinite(up.vertR) ? up.vertR : -1;
    const twistC = Number.isFinite(up.twistC) ? up.twistC : 1.0;

    // 使用 _computeManufactureFeatureAndBox 而非 _computeManufactureFeature
    // 前者会返回 "JSON\\n---STEP_DATA---\\n<展开后STEP>" 复合字符串
    const resultPtr = mod._computeManufactureFeatureAndBox(
      ptr, stepBytes.byteLength,
      flatK, flatR, vertK, vertR, twistC,
    );
    const resultStr = mod.UTF8ToString(resultPtr);
    const err = mod.UTF8ToString(mod._getLastError());
    mod._freeResult(resultPtr);

    if (!resultStr || resultStr.length < 2) {
      throw new Error(err || 'WASM 返回空');
    }

    // 分割 JSON 和 STEP 数据
    const sepIdx = resultStr.indexOf('\n---STEP_DATA---\n');
    let feature, unfoldedStep;
    if (sepIdx >= 0) {
      const jsonPart = resultStr.substring(0, sepIdx);
      const stepPart = resultStr.substring(sepIdx + '\n---STEP_DATA---\n'.length);
      feature = JSON.parse(jsonPart);
      unfoldedStep = new TextEncoder().encode(stepPart);
    } else {
      // 旧版本兼容: 没有 STEP 数据
      feature = JSON.parse(resultStr);
      unfoldedStep = null;
    }
    return { feature, unfoldedStep };
  } finally {
    mod._free(ptr);
  }
}

// ============================================================
// V2 备用展开调用 (SheetMetalUnfoldPort V2)
//   仅在 CuPlateUnfolder (v1) 失败时回退使用
//   返回与 callUnfoldWasm 相同的结构 { feature, unfoldedStep }
//
// V2 WASM API:
//   unfoldStepAutoRoot(ptr, len) → 0=成功  (展开+分析)
//   analyzeFlatStep(ptr, len) → 0=成功     (仅分析, 不展开, type=1 用)
//   getResultStep() → ptr (UTF8 STEP 字符串)
//   getResultJson() → ptr (UTF8 JSON, 多行格式化)
//   getResultThickness() → number (mm)
//   getLastError() → ptr
//   freeResult()
//
// V2 JSON 输出格式 (vecBend + bbox + vecHole + perimeter):
//   { "vecBend": [...], "count":N,
//     "bbox": { "length":L, "width":W },     // OBB 最小面积定向包围盒, 长≥宽
//     "vecHole": [ { "x":X, "y":Y, "radius":R } ],  // 圆孔, XY 相对 OBB 左下角
//     "holeCount":N, "perimeter":P }
//
// copper-app feature 映射:
//   V2.bbox.length  → feature.length  (展长)
//   V2.bbox.width   → feature.width   (展宽)
//   V2.perimeter    → feature.perimeter
//   V2.vecHole      → feature.vecHole (映射为 copper 格式)
//   V2.vecBend      → feature.vecBend (映射为 copper 格式)
//   getResultThickness → feature.thick
// ============================================================
function callUnfoldWasmV2(appNode) {
  if (!unfoldState.v2Ready || !unfoldState.v2UnfolderMod) {
    throw new Error('V2 引擎未就绪');
  }
  const wasm = getWasm();
  const inputStepText = wasm.Converter.convertToStep([appNode.shape]);
  if (!inputStepText) throw new Error('V2: convertToStep 失败 (返回空)');

  const stepBytes = new TextEncoder().encode(inputStepText);
  const mod = unfoldState.v2UnfolderMod;
  const ptr = mod._malloc(stepBytes.byteLength);
  mod.writeArrayToMemory(stepBytes, ptr);

  try {
    const rc = mod._unfoldStepAutoRoot(ptr, stepBytes.byteLength);
    if (rc !== 0) {
      const err = mod.UTF8ToString(mod._getLastError());
      throw new Error(err || ('V2 unfold 失败 rc=' + rc));
    }

    const stepPtr = mod._getResultStep();
    const jsonPtr = mod._getResultJson();
    const thickness = mod._getResultThickness();
    const resultStepText = stepPtr ? mod.UTF8ToString(stepPtr) : '';
    const jsonText = jsonPtr ? mod.UTF8ToString(jsonPtr) : '';

    if (!resultStepText) {
      throw new Error('V2 返回空 STEP');
    }

    const feature = _mapV2JsonToFeature(jsonText, thickness, 'v2');
    const unfoldedStep = new TextEncoder().encode(resultStepText);
    mod._freeResult();
    return { feature, unfoldedStep };
  } finally {
    mod._free(ptr);
  }
}

// ============================================================
// V2 平板分析 (type=1 切割加工专用, 不展开)
//   调用 _analyzeFlatStep 计算 OBB(展长/展宽) + 圆孔 + 周长 + 厚度
//   返回 { feature } (无 unfoldedStep — type=1 本来就是平板)
// ============================================================
function callAnalyzeFlatWasm(appNode) {
  if (!unfoldState.v2Ready || !unfoldState.v2UnfolderMod) {
    throw new Error('V2 引擎未就绪');
  }
  const wasm = getWasm();
  const inputStepText = wasm.Converter.convertToStep([appNode.shape]);
  if (!inputStepText) throw new Error('V2: convertToStep 失败 (返回空)');

  const stepBytes = new TextEncoder().encode(inputStepText);
  const mod = unfoldState.v2UnfolderMod;
  const ptr = mod._malloc(stepBytes.byteLength);
  mod.writeArrayToMemory(stepBytes, ptr);

  try {
    const rc = mod._analyzeFlatStep(ptr, stepBytes.byteLength);
    if (rc !== 0) {
      const err = mod.UTF8ToString(mod._getLastError());
      throw new Error(err || ('V2 analyzeFlat 失败 rc=' + rc));
    }

    const jsonPtr = mod._getResultJson();
    const thickness = mod._getResultThickness();
    const jsonText = jsonPtr ? mod.UTF8ToString(jsonPtr) : '';

    const feature = _mapV2JsonToFeature(jsonText, thickness, 'v2-flat');
    // type=1 不需要展开后的 STEP (本来就是平板)
    mod._freeResult();
    return { feature };
  } finally {
    mod._free(ptr);
  }
}

// V2 JSON → copper-app feature 映射 (callUnfoldWasmV2 和 callAnalyzeFlatWasm 共用)
function _mapV2JsonToFeature(jsonText, thickness, source) {
  const v2Data = JSON.parse(jsonText || '{"vecBend":[],"count":0,"vecHole":[],"bbox":{},"perimeter":0}');

  const vecBend = (v2Data.vecBend || []).map(b => ({
    type: 'Flat',
    angle: b.angle,
    x: b.x,
    minRadius: b.innerRadius,
    radius: b.radius,
    length: b.length,
    direction: b.direction,
  }));

  // V2 vecHole → copper vecHole 格式
  // V2: { x, y, radius } (XY 相对 OBB 左下角)
  // copper: { type:'CircleType', diameter, x, y, angle:0 }
  const vecHole = (v2Data.vecHole || []).map(h => ({
    type: 'CircleType',
    diameter: (h.radius || 0) * 2,
    x: h.x,
    y: h.y,
    angle: 0,
  }));

  const feature = {
    vecBend,
    vecHole,
    vecLapFace: [],            // V2 不输出搭接面
    thick: thickness,
    _source: source,
  };

  // OBB 展长/展宽 (V2 提供)
  if (v2Data.bbox) {
    feature.length = v2Data.bbox.length || 0;
    feature.width = v2Data.bbox.width || 0;
  }

  // flatTransform (供 JS 投影 3D 搭接边 → V2 flat 2D 坐标, 计算 vecLapFace → isclinching)
  if (v2Data.flatTransform) {
    feature.flatTransform = v2Data.flatTransform;
  }

  // 周长 (V2 提供, 最大面外轮廓总长)
  if (v2Data.perimeter != null) {
    feature.perimeter = v2Data.perimeter;
  }

  // 原始模型是否含圆柱面 (用于 V1 失败/V2 成功后的重分类)
  if (v2Data.hasCylinder != null) {
    feature.hasCylinder = v2Data.hasCylinder;
  }

  // 诊断日志 (V2 C++ 输出的孔检测诊断信息)
  if (v2Data.debug) {
    console.log('[v2-flat-analysis]', v2Data.debug);
  }

  return feature;
}

/**
 * V2 展开成功后重新分类:
 *   原始模型有圆柱面 → type=2 (切后折弯)
 *   原始模型无圆柱面 → type=1 (切割加工)
 * @returns {number} 新类型 (1 或 2), 或 -1 表示未重分类
 */
function _reclassifyAfterV2(nodeId, feature) {
  if (!feature || feature.hasCylinder == null) return -1;
  const newType = feature.hasCylinder ? 2 : 1;
  const clsInfo = cs.partClassifyCache?.get(nodeId);
  if (clsInfo && clsInfo.type !== newType) {
    const oldType = clsInfo.type;
    clsInfo.type = newType;
    console.log(`[reclassify] ${nodeId}: type ${oldType} → ${newType} (hasCylinder=${feature.hasCylinder})`);
  }
  return newType;
}

// ============================================================
// 周长计算 — 最大面积面的外轮廓总长
//   适用于 type=1(切割加工)/2(切后折弯)/-1(解析失败)
//   - type=1: 直接用原始 shape (本来就是平板)
//   - type=2/-1: 用 V2 展开后的 STEP → 重新解析为 shape
//     若 V2 失败 → perimeter = -1 (标记跳过)
//
// chili-wasm 暴露的 OCCT API (embind):
//   Shape.findSubShapes(shape, TopAbs_ShapeEnum.TopAbs_FACE) → TopoDS_Shape[]
//   TopoDS.face(shape) → TopoDS_Face
//   Face.area(face) → number
//   Face.outerWire(face) → TopoDS_Wire  (仅外轮廓, 不含孔洞内环)
//   Wire.edgeLoop(wire) → TopoDS_Edge[]
//   Edge.curveLength(edge) → number
// ============================================================

/** 计算一个 TopoDS_Shape 中最大面积面的外轮廓周长 (mm) */
function computeMaxFaceOuterPerimeter(shape) {
  const wasm = getWasm();
  if (!shape) { console.warn('[perimeter] shape 为 null'); return -1; }
  try {
    const faces = wasm.Shape.findSubShapes(shape, wasm.TopAbs_ShapeEnum.TopAbs_FACE);
    if (!faces || faces.length === 0) {
      console.warn('[perimeter] findSubShapes 返回 0 个面, shapeType =', shape.shapeType?.()?.value);
      return -1;
    }

    // 找面积最大的面
    let maxArea = -1, maxFace = null;
    for (const f of faces) {
      try {
        const topoFace = wasm.TopoDS.face(f);
        const area = wasm.Face.area(topoFace);
        if (area > maxArea) { maxArea = area; maxFace = topoFace; }
      } catch (e) { /* 跳过单个面失败 */ }
    }
    if (!maxFace) { console.warn('[perimeter] 所有面 area 计算失败'); return -1; }

    // 取外轮廓 wire (仅外环, 不含孔洞)
    const outerWire = wasm.Face.outerWire(maxFace);
    if (!outerWire) { console.warn('[perimeter] outerWire 返回 null, maxArea =', maxArea); return -1; }

    // 累加外轮廓所有边的长度
    const edges = wasm.Wire.edgeLoop(outerWire);
    if (!edges || edges.length === 0) { console.warn('[perimeter] edgeLoop 返回 0 条边'); return -1; }
    let perimeter = 0;
    let edgeFailCount = 0;
    for (const e of edges) {
      try { perimeter += wasm.Edge.curveLength(e); }
      catch (e) { edgeFailCount++; }
    }
    if (edgeFailCount > 0) console.warn(`[perimeter] ${edgeFailCount}/${edges.length} 条边 curveLength 失败`);
    console.log(`[perimeter] 面数=${faces.length}, 最大面面积=${maxArea.toFixed(1)}, 外轮廓边数=${edges.length}, 周长=${perimeter.toFixed(1)}`);
    return perimeter;
  } catch (e) {
    console.warn('[perimeter] computeMaxFaceOuterPerimeter 异常:', e);
    return -1;
  }
}

/**
 * 为单个零件计算并存储周长 (写入 cs.unfoldFeaturesCache 的 perimeter 字段)
 * @param {string} nodeId
 * @returns {number} 周长 (mm), -1 表示无法计算
 */
async function computeAndStorePerimeter(nodeId) {
  const wasm = getWasm();
  const appNode = getAppNodeByNodeId(nodeId);
  if (!appNode || !appNode.shape) return -1;
  const info = cs.partClassifyCache?.get(nodeId);
  if (!info) return -1;

  cs.unfoldFeaturesCache = cs.unfoldFeaturesCache || new Map();
  const existingFeat = cs.unfoldFeaturesCache.get(nodeId);

  try {
    if (info.type === 1) {
      // 切割加工: 调用 V2 analyzeFlatStep (不展开, 只分析 OBB+孔+周长+厚)
      const { feature } = callAnalyzeFlatWasm(appNode);
      cs.unfoldFeaturesCache.set(nodeId, feature);
      // V2 feature 覆盖了 v1 feature (含 flatTransform) → 补 vecLapFace + isclinching
      if (feature.flatTransform && lapWireState.lapWireResult?.lapPairs?.length) {
        try {
          const grp = s.nodeIdToGroup?.get(nodeId);
          const origBox = grp ? new THREE.Box3().setFromObject(grp) : null;
          if (origBox) {
            const { computeVecLapFaceForV2, annotateHolesClinching } = await import('./lap-wire.js');
            const vecLapFace = await computeVecLapFaceForV2(feature, origBox);
            if (vecLapFace && vecLapFace.length > 0) feature.vecLapFace = vecLapFace;
            annotateHolesClinching(feature);
          }
        } catch (e) {
          console.log(`[perimeter] V2 vecLapFace 失败 (${appNode.name}):`, e.message);
        }
      }
      console.log(`[perimeter] ${appNode.name} (type=1): 周长=${feature.perimeter?.toFixed(1) ?? '?'} 展长=${feature.length?.toFixed(1)} 展宽=${feature.width?.toFixed(1)} 厚=${feature.thick?.toFixed(2)} 孔=${feature.vecHole?.length || 0}`);
      return feature.perimeter ?? -1;
    } else if (info.type === 2 || info.type === -1) {
      // 切后折弯 / 解析失败: V2 展开结果已在 feature 中 (由 doUnfold 或 batchUnfold 写入)
      // 若 feature 已有 perimeter (来自 V2 JSON), 直接用
      if (existingFeat && existingFeat.perimeter != null && existingFeat._source?.startsWith('v2')) {
        return existingFeat.perimeter;
      }
      // 若尚未展开, 尝试 V2 展开
      if (!cs.unfoldedStepCache?.has(nodeId) && unfoldState.v2Ready) {
        try {
          const { feature, unfoldedStep } = callUnfoldWasmV2(appNode);
          cs.unfoldedStepCache = cs.unfoldedStepCache || new Map();
          cs.unfoldedStepCache.set(nodeId, unfoldedStep);
          cs.unfoldFeaturesCache.set(nodeId, feature);
          _reclassifyAfterV2(nodeId, feature);
          console.log(`[perimeter] ${appNode.name} (type=${info.type}): V2 展开+分析完成, 周长=${feature.perimeter?.toFixed(1) ?? '?'}`);
          return feature.perimeter ?? -1;
        } catch (e) {
          console.warn(`[perimeter] V2 展开失败 ${appNode.name}:`, e.message);
          _storePerimeter(nodeId, -1);
          return -1;
        }
      }
      // 有展开 STEP 但 feature 无 perimeter (旧数据) → 也标记 -1
      _storePerimeter(nodeId, -1);
      return -1;
    } else {
      return -1;  // type=0 不算
    }
  } catch (e) {
    console.warn(`[perimeter] ${appNode.name} 分析异常:`, e.message);
    _storePerimeter(nodeId, -1);
    return -1;
  }
}

/** 将周长写入 feature (无 feature 则创建最小结构) */
function _storePerimeter(nodeId, perimeter) {
  cs.unfoldFeaturesCache = cs.unfoldFeaturesCache || new Map();
  let feat = cs.unfoldFeaturesCache.get(nodeId);
  if (!feat) {
    feat = { vecBend: [], vecHole: [], vecLapFace: [], _source: 'perimeter-only' };
    cs.unfoldFeaturesCache.set(nodeId, feat);
  }
  feat.perimeter = perimeter;
}

/**
 * 批量计算所有 type=1/2/-1 零件的周长
 * @returns {number} 成功计算的零件数
 */
async function computePerimeterForNonStripParts() {
  if (!cs.partClassifyCache) return 0;
  const targetNodes = [];
  for (const [nodeId, info] of cs.partClassifyCache.entries()) {
    if (info.type === 1 || info.type === 2 || info.type === -1) {
      const appNode = getAppNodeByNodeId(nodeId);
      if (appNode) targetNodes.push({ nodeId, name: appNode.name, type: info.type });
    }
  }
  let computed = 0;
  for (let i = 0; i < targetNodes.length; i++) {
    const { nodeId, name, type } = targetNodes[i];
    dom.loadingText.textContent = `计算周长 (${i + 1}/${targetNodes.length}): ${name}`;
    const p = await computeAndStorePerimeter(nodeId);
    if (p >= 0) computed++;
    if (i % 3 === 2) await new Promise(r => setTimeout(r, 0));
  }
  return computed;
}

// ============================================================
// 单零件展开
// ============================================================
export async function doUnfold() {
  if (!s.selectedNodeId || !unfoldState.unfolderReady) return;

  const appNode = getAppNodeByNodeId(s.selectedNodeId);
  if (!appNode) { alert('未找到零件'); return; }

  // ★ 展开前确保搭接检测已完成 (压铆/攻孔判定依赖搭接面数据)
  if (!lapWireState.lapWireResult?.lapPairs?.length) {
    const { detectLapWires } = await import('./lap-wire.js');
    await detectLapWires();
  }

  dom.loadingOverlay.classList.remove('hidden');
  dom.loadingText.textContent = `展开: ${appNode.name}`;
  dom.unfoldBtn.disabled = true;

  const t0 = performance.now();
  let feature = null, unfoldedStep = null;
  let v1Error = null;
  try {
    // ★ Step1: 先用 v1 (CuPlateUnfolder) 尝试
    try {
      ({ feature, unfoldedStep } = callUnfoldWasm(appNode));
    } catch (e) {
      v1Error = e;
      console.warn(`[unfold] v1 失败 ${appNode.name}:`, e.message);
    }
    // ★ Step2: v1 失败 → 回退 V2 (SheetMetalUnfoldPort V2)
    if (!feature && unfoldState.v2Ready) {
      try {
        ({ feature, unfoldedStep } = callUnfoldWasmV2(appNode));
        console.log(`[unfold] ✓ ${appNode.name} 由 V2 回退成功`);
        // V2 成功后重分类: 有圆柱面→type=2(切后折弯), 无圆柱面→type=1(切割加工)
        _reclassifyAfterV2(s.selectedNodeId, feature);
      } catch (e2) {
        console.warn(`[unfold] V2 也失败 ${appNode.name}:`, e2.message);
      }
    }
    if (!feature) {
      // v1 和 V2 都失败 → 抛 v1 的错误 (V2 的错误已 console.warn)
      throw v1Error || new Error('展开失败 (v1+V2 均失败)');
    }

    cs.unfoldFeaturesCache = cs.unfoldFeaturesCache || new Map();
    cs.unfoldFeaturesCache.set(s.selectedNodeId, feature);
    cs.unfoldedStepCache = cs.unfoldedStepCache || new Map();
    // 存储展开后的 STEP (而非原始 STEP)
    cs.unfoldedStepCache.set(s.selectedNodeId, unfoldedStep);

    // 若搭接线已检测, 补 vecLapFace (供 isclinching 压铆判定)
    //   v1 零件: recomputeFeatureWithLaps 重算整个 feature (含 vecLapFace)
    //   V2 零件: 用 flatTransform 投影 3D 搭接边到 flat 2D → vecLapFace (V2 已输出 vecHole)
    if (lapWireState.lapWireResult?.lapPairs?.length) {
      const grp = s.nodeIdToGroup.get(s.selectedNodeId);
      const origBox = grp ? new THREE.Box3().setFromObject(grp) : null;
      if (origBox) {
        try {
          if (feature.flatTransform) {
            // V2/v2-flat: 用 flatTransform 计算 vecLapFace + 标注 isclinching
            const { computeVecLapFaceForV2, annotateHolesClinching } = await import('./lap-wire.js');
            const vecLapFace = await computeVecLapFaceForV2(feature, origBox);
            if (vecLapFace && vecLapFace.length > 0) {
              feature.vecLapFace = vecLapFace;
              annotateHolesClinching(feature);
              cs.unfoldFeaturesCache.set(s.selectedNodeId, feature);
              console.log('[unfold] V2 vecLapFace:', vecLapFace.length,
                'isclinching:', feature.vecHole.filter(h => h.isclinching).length);
            } else {
              // 无搭接面 → 所有孔 isclinching = false
              (feature.vecHole || []).forEach(h => { h.isclinching = false; });
            }
          } else {
            // v1: recomputeFeatureWithLaps 重算 feature (含 vecLapFace)
            //   切割件(type=1, 无折弯) v1 不支持, 会失败 → isclinching 全 false
            const { recomputeFeatureWithLaps, annotateHolesClinching } = await import('./lap-wire.js');
            const stepBytes = new TextEncoder().encode(getWasm().Converter.convertToStep([appNode.shape]));
            try {
              const newFeat = await recomputeFeatureWithLaps(stepBytes, origBox);
              if (newFeat) {
                cs.unfoldFeaturesCache.set(s.selectedNodeId, newFeat);
                console.log('[unfold] feature upgraded with vecLapFace:', newFeat.vecLapFace?.length || 0);
              } else {
                // recompute 返回 null (如切割件无折弯) → 标注 isclinching=false
                annotateHolesClinching(feature);
              }
            } catch (e) {
              // recompute 失败 (如 "cutting manufacturing (no bend)") → isclinching=false
              console.log('[unfold] recomputeFeatureWithLaps skipped:', e.message);
              annotateHolesClinching(feature);
            }
          }
        } catch (e) { console.warn('[unfold] vecLapFace computation failed:', e); }
      }
    }

    const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
    const viaV2 = feature._source === 'v2' ? ' (V2 备用引擎)' : '';
    dom.status.textContent = `✓ 展开完成: ${appNode.name} (${elapsed}s)${viaV2} — 查看属性面板`;
    dom.status.style.color = '#10b981';

    // ★ 若该零件是 type=1/2/-1, 同步计算周长 (写入 feature.perimeter)
    const clsInfo = cs.partClassifyCache?.get(s.selectedNodeId);
    if (clsInfo && (clsInfo.type === 1 || clsInfo.type === 2 || clsInfo.type === -1)) {
      try {
        const p = await computeAndStorePerimeter(s.selectedNodeId);
        console.log(`[unfold] 周长: ${p >= 0 ? p.toFixed(1) + ' mm' : '无法计算'} (${appNode.name})`);
      } catch (e) { console.warn('[unfold] 周长计算失败:', e); }
    }

    renderPropertyPanel(s.selectedNodeId);
    // ★ 自动保存: 单零件展开后持久化 + 刷新 Explorer
    import('../tool/project.js').then((m) => {
      if (projectModel.getCurrentProject()) {
        m.autoSaveCurrentProject().then(() => {
          import('../tool/explorer.js').then((e) => e.refreshExplorer()).catch(() => {});
        });
      }
    }).catch(() => {});
  } catch (e) {
    alert('展开失败: ' + e.message);
    dom.status.textContent = `✗ 展开失败: ${e.message}`;
    dom.status.style.color = '#ef4444';
  } finally {
    dom.loadingOverlay.classList.add('hidden');
    dom.unfoldBtn.disabled = false;
  }
}

// ============================================================
// 还原原始模型 (退出展开视图)
// ============================================================
export async function restoreOriginalModel() {
  if (!cs.preUnfoldSnapshot) return;

  // 恢复原始场景
  if (s.currentModel) s.rendererCtx.scene.remove(s.currentModel);
  s.currentModel = cs.preUnfoldSnapshot.originalModel;
  s.currentModel.visible = true;
  s.rendererCtx.scene.add(s.currentModel);

  cs.originalMeshRoot = cs.preUnfoldSnapshot.originalMeshRoot;
  cs.preUnfoldSnapshot = null;

  // 恢复装配体可见性
  const { assemblyVisible } = await import('../tool/project.js');
  for (const [nodeId, group] of s.nodeIdToGroup.entries()) {
    const visible = assemblyVisible.get(nodeId);
    if (visible === false) group.visible = false;
  }

  // 重建树 + 映射
  clearSelection();
  buildTreeUI(cs.originalMeshRoot, { isProject: !!(await import('../ocaf/project-model.js')).getCurrentProject() || !!cs.standaloneAssembliesCache });
  s.nodeIdToGroup.clear();
  buildNodeIdMap(s.currentModel);

  dom.restoreBtn.style.display = 'none';
  dom.unfoldBtn.style.display = '';
  dom.status.textContent = '已还原原始模型';
  dom.status.style.color = '#10b981';
}

// ============================================================
// 批量展开所有类型0零件
// ============================================================
export async function batchUnfoldType0Parts() {
  if (!cs.partClassifyCache || cs.partClassifyCache.size === 0) {
    alert('请先执行分类'); return;
  }
  if (!unfoldState.unfolderReady) {
    alert('展开模块未就绪'); return;
  }

  // ★ 展开前确保搭接检测已完成 (压铆/攻孔判定依赖搭接面数据)
  if (!lapWireState.lapWireResult?.lapPairs?.length) {
    const { detectLapWires } = await import('./lap-wire.js');
    await detectLapWires();
  }

  // ★ 跳过已展开的零件 (无论是批量展开还是"展开选中"展开过的)
  //   判定依据: cs.unfoldFeaturesCache 中已有该 nodeId 的 feature
  //   失败的零件 (cs.unfoldFailedNodes) 不算已展开, 仍可重试
  cs.unfoldFeaturesCache = cs.unfoldFeaturesCache || new Map();
  cs.unfoldFailedNodes = cs.unfoldFailedNodes || new Set();

  const type0Nodes = [];
  let alreadyUnfoldedCount = 0;
  for (const [nodeId, info] of cs.partClassifyCache.entries()) {
    if (info.type === 0) {
      // 已展开且未失败 → 跳过
      if (cs.unfoldFeaturesCache.has(nodeId) && !cs.unfoldFailedNodes.has(nodeId)) {
        alreadyUnfoldedCount++;
        continue;
      }
      const appNode = getAppNodeByNodeId(nodeId);
      if (appNode) type0Nodes.push({ nodeId, appNode });
    }
  }
  if (type0Nodes.length === 0 && alreadyUnfoldedCount === 0) {
    alert('未找到类型0(展平)零件'); return;
  }
  if (type0Nodes.length === 0) {
    alert(`所有 ${alreadyUnfoldedCount} 个条料加工零件均已展开过, 无需重复展开`); return;
  }

  const skipNote = alreadyUnfoldedCount > 0
    ? `\n(已跳过 ${alreadyUnfoldedCount} 个已展开的零件)`
    : '';
  if (!confirm(`将对 ${type0Nodes.length} 个条料加工零件执行批量展开, 继续?${skipNote}`)) return;

  dom.loadingOverlay.classList.remove('hidden');
  dom.batchUnfoldBtn.disabled = true;
  // 让出两帧确保遮罩先渲染到屏幕, 再执行同步阻塞的 WASM 展开
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  cs.unfoldedStepCache = cs.unfoldedStepCache || new Map();
  let success = 0, failed = 0, v2FallbackCount = 0;
  const failureReasons = new Map(); // msg → count
  const t0 = performance.now();

  // 若搭接线已检测, 预导入 recompute (供每零件补 vecLapFace → isclinching)
  let recomputeFn = null;
  if (lapWireState.lapWireResult?.lapPairs?.length) {
    try { ({ recomputeFeatureWithLaps: recomputeFn } = await import('./lap-wire.js')); }
    catch (e) { console.warn('[batch-unfold] import lap-wire failed:', e); }
  }

  for (let i = 0; i < type0Nodes.length; i++) {
    const { nodeId, appNode } = type0Nodes[i];
    dom.loadingText.textContent = `批量展开 (${i + 1}/${type0Nodes.length}): ${appNode.name}`;
    let feature = null, unfoldedStep = null;
    let v1Error = null;
    // ★ Step1: 先用 v1 (CuPlateUnfolder) 尝试
    try {
      ({ feature, unfoldedStep } = callUnfoldWasm(appNode));
    } catch (e) {
      v1Error = e;
      console.warn(`[batch-unfold] v1 失败 ${appNode.name} (nodeId=${nodeId}):`, e.message);
    }
    // ★ Step2: v1 失败 → 回退 V2 (SheetMetalUnfoldPort V2)
    //   V2 仅在 v1 失败时使用, 不替换 v1 成功的零件
    if (!feature && unfoldState.v2Ready) {
      try {
        ({ feature, unfoldedStep } = callUnfoldWasmV2(appNode));
        v2FallbackCount++;
        console.log(`[batch-unfold] ✓ ${appNode.name} 由 V2 回退成功`);
        // V2 成功后重分类: 有圆柱面→type=2(切后折弯), 无圆柱面→type=1(切割加工)
        _reclassifyAfterV2(nodeId, feature);
      } catch (e2) {
        console.warn(`[batch-unfold] V2 也失败 ${appNode.name}:`, e2.message);
      }
    }

    if (feature) {
      cs.unfoldFeaturesCache.set(nodeId, feature);
      cs.unfoldedStepCache.set(nodeId, unfoldedStep);
      cs.unfoldFailedNodes.delete(nodeId);
      success++;
      // 补 vecLapFace (供 isclinching): 用该零件自己的包围盒筛选搭接边
      //   v1 零件: recomputeFn (recomputeFeatureWithLaps) 重算整个 feature
      //   V2 零件: 用 flatTransform 投影 3D 搭接边 → vecLapFace (V2 已输出 vecHole)
      if (lapWireState.lapWireResult?.lapPairs?.length) {
        try {
          const grp = s.nodeIdToGroup.get(nodeId);
          if (grp) {
            const origBox = new THREE.Box3().setFromObject(grp);
            if (feature.flatTransform) {
              // V2/v2-flat: flatTransform → vecLapFace → isclinching
              const { computeVecLapFaceForV2, annotateHolesClinching } = await import('./lap-wire.js');
              const vecLapFace = await computeVecLapFaceForV2(feature, origBox);
              if (vecLapFace && vecLapFace.length > 0) {
                feature.vecLapFace = vecLapFace;
              }
              annotateHolesClinching(feature);
              cs.unfoldFeaturesCache.set(nodeId, feature);
            } else if (recomputeFn) {
              // v1: recomputeFeatureWithLaps 重算 feature (含 vecLapFace)
              //   切割件(无折弯) v1 不支持 → isclinching 全 false
              const { annotateHolesClinching } = await import('./lap-wire.js');
              const stepBytes = new TextEncoder().encode(getWasm().Converter.convertToStep([appNode.shape]));
              try {
                const newFeat = await recomputeFn(stepBytes, origBox);
                if (newFeat) {
                  cs.unfoldFeaturesCache.set(nodeId, newFeat);
                } else {
                  annotateHolesClinching(feature);
                  cs.unfoldFeaturesCache.set(nodeId, feature);
                }
              } catch (e) {
                console.log(`[batch-unfold] recompute skipped (${appNode.name}):`, e.message);
                annotateHolesClinching(feature);
                cs.unfoldFeaturesCache.set(nodeId, feature);
              }
            }
          }
        } catch (e) { console.warn(`[batch-unfold] vecLapFace failed (${appNode.name}):`, e); }
      }
    } else {
      // v1 和 V2 都失败 → 记录失败
      const reason = v1Error?.message || '展开失败 (v1+V2 均失败)';
      failureReasons.set(reason, (failureReasons.get(reason) || 0) + 1);
      cs.unfoldFailedNodes.add(nodeId);
      // ★ 自动修正分类: 展平失败 → 改为"解析失败"
      //   原因: WASM 算法把它误判为条料加工, 但几何不符合展平要求
      if (cs.partClassifyCache && cs.partClassifyCache.has(nodeId)) {
        const old = cs.partClassifyCache.get(nodeId);
        cs.partClassifyCache.set(nodeId, {
          type: -1,
          msg: '展平失败: ' + reason,
          thick: old?.thick || 0,
          width: old?.width || 0,
        });
      }
      failed++;
    }
    if (i % 3 === 2) await new Promise(r => setTimeout(r, 0));
  }

  const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
  dom.loadingOverlay.classList.add('hidden');
  dom.batchUnfoldBtn.disabled = false;
  // 在状态栏展示失败原因 Top3
  let statusMsg = `✓ 批量展开完成: ${success} 成功, ${failed} 失败 (${elapsed}s)`;
  if (alreadyUnfoldedCount > 0) {
    statusMsg += ` — 已跳过 ${alreadyUnfoldedCount} 个已展开零件`;
  }
  if (v2FallbackCount > 0) {
    statusMsg += ` — 其中 ${v2FallbackCount} 件由 V2 备用引擎回退成功`;
  }
  if (failureReasons.size > 0) {
    const top = [...failureReasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    statusMsg += ' — 失败原因: ' + top.map(([m, c]) => `${c}× "${m}"`).join(', ');
    console.log('批量展开失败原因汇总:', Object.fromEntries(failureReasons));
  }
  dom.status.textContent = statusMsg;
  dom.status.style.color = failed > 0 ? '#f59e0b' : '#10b981';
  // 刷新树节点上的失败标注 (不重建整棵树)
  _refreshUnfoldFailedMarks();

  // ★ 计算非条料零件 (type=1/2/-1) 的周长
  //   type=1 直接用原始 shape; type=2/-1 用 V2 展开后的 shape
  dom.loadingOverlay.classList.remove('hidden');
  const perimeterCount = await computePerimeterForNonStripParts();
  if (perimeterCount > 0) {
    console.log(`[batch-unfold] 周长计算完成: ${perimeterCount} 个零件`);
  }
  dom.loadingOverlay.classList.add('hidden');
  // ★ 自动保存: 批量展开后持久化 + 刷新 Explorer
  if (projectModel.getCurrentProject()) {
    try {
      const { autoSaveCurrentProject } = await import('../tool/project.js');
      await autoSaveCurrentProject();
      const { refreshExplorer } = await import('../tool/explorer.js');
      refreshExplorer();
    } catch (e) { console.warn('[batchUnfold] 自动保存失败:', e); }
  }
  // ★ 如果当前在分类视图且有失败 → 重建分类视图树
  //   (失败的零件 type 已改为 -1, 需要重新分组)
  if (failed > 0 && cs.classificationView && cs.originalMeshRoot) {
    const newRoot = buildClassifiedTree();
    if (newRoot) {
      buildTreeUI(newRoot);
      _refreshUnfoldFailedMarks();  // 重建后再刷新一次红色标注
    }
  }
  showBatchUnfoldIfApplicable();
}

// ============================================================
// 刷新树节点上的"展开失败"红色标注 (不重建整棵树)
// ============================================================
function _refreshUnfoldFailedMarks() {
  // 先清除所有旧的失败标注
  for (const [nodeId, li] of s.nodeIdToTreeItem.entries()) {
    const nameSpan = li.querySelector('.tree-name');
    if (!nameSpan) continue;
    if (!cs.unfoldFailedNodes || !cs.unfoldFailedNodes.has(nodeId)) {
      nameSpan.classList.remove('unfold-failed');
      nameSpan.removeAttribute('title');
    }
  }
  // 给当前失败节点加上标注
  if (cs.unfoldFailedNodes && cs.unfoldFailedNodes.size > 0) {
    for (const nodeId of cs.unfoldFailedNodes) {
      const li = s.nodeIdToTreeItem.get(nodeId);
      if (!li) continue;
      const nameSpan = li.querySelector('.tree-name');
      if (nameSpan) {
        nameSpan.classList.add('unfold-failed');
        nameSpan.title = '展开失败 — 几何不符合算法要求 (chain distance faces not parallel)';
      }
    }
  }
}

// 绑定按钮
dom.unfoldBtn.addEventListener('click', doUnfold);
dom.restoreBtn.addEventListener('click', restoreOriginalModel);
dom.batchUnfoldBtn.addEventListener('click', batchUnfoldType0Parts);
