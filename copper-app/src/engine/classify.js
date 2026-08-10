// ============================================================
// classify.js — CAM视图 模型树 + 工程视图切换
// ============================================================
import { state, classifyState as cs, unfoldState } from '../app/state.js';
import { dom } from '../app/dom.js';
import { getWasm } from '../pipeline/wasm-parser.js';
import { getAppNodeByNodeId } from '../pipeline/shape-bridge.js';
import { buildTreeUI, buildNodeIdMap, _classifyRemoveSinglePart } from '../ui/tree.js';
import * as projectModel from '../ocaf/project-model.js';
import { clearLapWireMarkers, hideLapWireMarkers, showLapWireMarkers } from './lap-wire.js';

const s = state;

const MANUFACTURE_TYPES = {
    0:  { name: '条料加工',   cls: 'assembly' },
    1:  { name: '切割加工',   cls: 'assembly' },
    2:  { name: '切后折弯',   cls: 'assembly' },
    '-1': { name: '解析失败', cls: 'assembly' },
};

// 常见铜材料 (与 tree.js COPPER_MATERIALS 保持一致)
const COPPER_MATERIALS = [
  { name: '紫铜',       grade: 'T2',    density: 8.96, conductivity: 100 },
  { name: '紫铜',       grade: 'T3',    density: 8.89, conductivity: 98  },
  { name: '黄铜',       grade: 'H62',   density: 8.43, conductivity: 27  },
  { name: '黄铜',       grade: 'H68',   density: 8.50, conductivity: 28  },
  { name: '黄铜',       grade: 'H70',   density: 8.53, conductivity: 29  },
  { name: '青铜',       grade: 'QSn6.5-0.1', density: 8.65, conductivity: 18 },
  { name: '青铜',       grade: 'QAl9-4',     density: 7.50, conductivity: 15 },
  { name: '铍铜',       grade: 'QBe2',  density: 8.23, conductivity: 23  },
  { name: '铜铁合金',   grade: 'C19400', density: 8.78, conductivity: 65  },
];

/** 收集 MeshNode 树中所有"有几何的叶子零件" */
export function collectLeafParts(meshNode) {
  const leaves = [];
  (function walk(n) {
    const hasMesh = n.meshData && n.meshData.faces;
    const hasChildren = n.children && n.children.length > 0;
    if (hasMesh) {
      leaves.push({ nodeId: n.nodeId, name: n.name, meshNode: n });
    }
    if (hasChildren) n.children.forEach(walk);
  })(meshNode);
  return leaves;
}

/** 对单个零件调用 WASM computeThickClassify */
function classifyOnePart(appNode) {
  const wasm = getWasm();
  const shape = appNode.shape;
  if (!shape) return { type: -1, msg: '节点无 shape', thick: 0, width: 0 };

  let stepText;
  try {
    stepText = wasm.Converter.convertToStep([shape]);
  } catch (e) {
    return { type: -1, msg: 'convertToStep 异常: ' + e.message, thick: 0, width: 0 };
  }
  if (!stepText) return { type: -1, msg: 'convertToStep 返回空', thick: 0, width: 0 };

  const stepBytes = new TextEncoder().encode(stepText);
  const ptr = unfoldState.unfolderMod._malloc(stepBytes.byteLength);
  unfoldState.unfolderMod.writeArrayToMemory(stepBytes, ptr);

  try {
    const resultPtr = unfoldState.unfolderMod._computeThickClassify(ptr, stepBytes.byteLength);
    const result = unfoldState.unfolderMod.UTF8ToString(resultPtr);
    const err = unfoldState.unfolderMod.UTF8ToString(unfoldState.unfolderMod._getLastError());
    unfoldState.unfolderMod._freeResult(resultPtr);

    if (!result || result.length < 2) {
      return { type: -1, msg: err || 'computeThick 返回空', thick: 0, width: 0 };
    }
    return JSON.parse(result);
  } catch (e) {
    return { type: -1, msg: '分类异常: ' + e.message, thick: 0, width: 0 };
  } finally {
    unfoldState.unfolderMod._free(ptr);
  }
}

/** 通过 WASM/OpenCascade API 计算零件体积 (mm³)
 *  遍历 shape 中的所有 Solid, 累加 volume
 */
function computeShapeVolume(shape) {
  const wasm = getWasm();
  if (!shape) return 0;
  try {
    // 获取 shape 中的所有 Solid 子形状
    const solids = wasm.Shape.findSubShapes(shape, wasm.TopAbs_ShapeEnum.TopAbs_SOLID);
    if (!solids || solids.length === 0) return 0;
    let totalVol = 0;
    for (const solid of solids) {
      try {
        const topoSolid = wasm.TopoDS.solid(solid);
        totalVol += wasm.Solid.volume(topoSolid);
      } catch (e) {
        // 单个 solid 计算失败, 跳过
      }
    }
    return totalVol;
  } catch (e) {
    return 0;
  }
}

/** 遍历所有叶子零件, 调用 WASM 计算分类 */
export async function computePartClassification() {
  if (!unfoldState.unfolderReady || !cs.originalMeshRoot) return false;

  const leaves = collectLeafParts(cs.originalMeshRoot);
  if (leaves.length === 0) {
    dom.status.textContent = '未找到可分类的零件';
    dom.status.style.color = '#f59e0b';
    return false;
  }

  cs.partClassifyCache = new Map();
  dom.loadingOverlay.classList.remove('hidden');
  // 让出两帧确保遮罩先渲染到屏幕, 再执行同步阻塞的 WASM 调用
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  const t0 = performance.now();
  for (let i = 0; i < leaves.length; i++) {
    const { nodeId, name } = leaves[i];
    dom.loadingText.textContent = `分类中 (${i + 1}/${leaves.length}): ${name}`;

    const appNode = getAppNodeByNodeId(nodeId);
    const result = appNode ? classifyOnePart(appNode)
                           : { type: -1, msg: '未找到 AppNode', thick: 0, width: 0 };
    cs.partClassifyCache.set(nodeId, result);

    if (i % 3 === 2) await new Promise(r => setTimeout(r, 0));
  }

  const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
  dom.loadingOverlay.classList.add('hidden');
  dom.status.textContent = `✓ 分类完成: ${leaves.length} 个零件 (${elapsed}s)`;
  dom.status.style.color = '#10b981';
  showSaveButton();
  // ★ 自动保存: 完成解析后持久化分类结果 + 刷新 Explorer
  import('../tool/project.js').then((m) => {
    if (projectModel.getCurrentProject()) {
      m.autoSaveCurrentProject().then(() => {
        import('../tool/explorer.js').then((e) => e.refreshExplorer()).catch(() => {});
      });
    }
  }).catch(() => {});
  return true;
}

/** 根据 partClassifyCache 把原始 MeshNode 树重组为分类树 */
export function buildClassifiedTree() {
  if (!cs.partClassifyCache || !cs.originalMeshRoot) return null;

  const leaves = collectLeafParts(cs.originalMeshRoot);

  const byType = { 0: [], 1: [], 2: [], '-1': [] };
  for (const leaf of leaves) {
    const info = cs.partClassifyCache.get(leaf.nodeId) || { type: -1, thick: 0, width: 0 };
    const t = info.type >= 0 ? info.type : -1;
    byType[t].push({ leaf, info });
  }

  function wrapLeaf(leaf, info) {
    const dimSuffix = (info.type === -1 && info.msg) ? `  ✗${info.msg.slice(0, 20)}` : '';
    return {
      name: (leaf.name || '(unnamed)') + dimSuffix,
      nodeId: leaf.nodeId,
      meshData: leaf.meshNode.meshData,
      children: [],
      _leaf: leaf,  // 保留原始 leaf 引用, 供体积计算访问 shape
    };
  }

  const typeChildren = [];
  const typeOrder = [0, 1, 2, -1];
  for (const t of typeOrder) {
    const group = byType[t];
    if (group.length === 0) continue;
    const meta = MANUFACTURE_TYPES[t];

    let innerChildren;
    if (t === 0) {
      const buckets = new Map();
      for (const { leaf, info } of group) {
        const wk = (Math.round(info.width * 10) / 10).toFixed(1);
        const tk = (Math.round(info.thick * 100) / 100).toFixed(2);
        const key = `${wk}×${tk}`;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(wrapLeaf(leaf, info));
      }
      const sortedKeys = [...buckets.keys()].sort((a, b) => {
        const [wa, ta] = a.split('×').map(Number);
        const [wb, tb] = b.split('×').map(Number);
        return wa - wb || ta - tb;
      });
      innerChildren = sortedKeys.map((key, idx) => {
        const parts = buckets.get(key);
        const [wk, tk] = key.split('×').map(Number);
        // 汇总零件名列表 (供小结面板展示)
        const partNames = parts.map(p => p.name);
        // 汇总总长度 (从展开特征中累加)
        let totalLength = 0;
        if (cs.unfoldFeaturesCache) {
          for (const p of parts) {
            const feat = cs.unfoldFeaturesCache.get(p.nodeId);
            if (feat?.length) totalLength += feat.length;
          }
        }
        // 在桶末尾追加小结节点, 避免用户翻动到桶顶查看信息
        const summary = {
          name: `- 小结: 宽×厚 ${key}  共 ${parts.length} 件 -`,
          nodeId: `bkt_summary_${t}_${idx}`,
          meshData: null,
          children: [],
          isSummary: true,
          summaryInfo: {
            width: wk,
            thick: tk,
            count: parts.length,
            partNames,
            totalLength,
          },
        };
        const bucketNodeId = `bkt_${t}_${idx}`;
        return {
          name: `宽×厚 ${key}  (${parts.length}件)`,
          nodeId: bucketNodeId,
          meshData: null,
          children: [...parts, summary],
          isBucket: true,
          bucketInfo: { key, width: wk, thick: tk, partCount: parts.length, summaryNodeId: summary.nodeId },
        };
      });
    } else {
      innerChildren = group.map(({ leaf, info }) => wrapLeaf(leaf, info));
    }

    // 条料加工分组: 添加套数 (影响所有规格桶和小结)
    if (t === 0) {
      const grpNodeId = `grp_${t}`;
      if (!cs.bucketSets) cs.bucketSets = new Map();
      if (!cs.bucketSets.has(grpNodeId)) cs.bucketSets.set(grpNodeId, 1);
      const sets = cs.bucketSets.get(grpNodeId);
      const totalParts = group.length * sets;

      // 更新所有桶和小结的件数
      innerChildren.forEach(bucket => {
        if (!bucket.isBucket) return;
        const partCount = bucket.bucketInfo.partCount;
        bucket.name = `宽×厚 ${bucket.bucketInfo.key}  (${partCount}件${sets > 1 ? ` ×${sets}套` : ''})`;
        // 找到小结子节点并更新
        const summary = bucket.children.find(c => c.isSummary);
        if (summary) {
          summary.name = `- 小结: 宽×厚 ${bucket.bucketInfo.key}  共 ${partCount * sets} 件${sets > 1 ? ` (×${sets}套)` : ''} -`;
          summary.summaryInfo.sets = sets;
          summary.summaryInfo.totalCount = partCount * sets;
          if (sets > 1) summary.summaryInfo.totalLength *= sets;
        }
      });

      // 计算所有条料加工零件的体积和 (mm³)
      let totalVolume = 0;
      for (const { leaf } of group) {
        const appNode = getAppNodeByNodeId(leaf.nodeId);
        if (appNode && appNode.shape) {
          totalVolume += computeShapeVolume(appNode.shape);
        }
      }

      // 获取材料密度
      const matGrade = cs.materialGrade || 'T2';
      const matInfo = COPPER_MATERIALS.find(m => m.grade === matGrade) || COPPER_MATERIALS[0];
      const density = matInfo.density;  // g/cm³
      // 体积 mm³ -> cm³ (÷1000), 重量 = cm³ × density × 套数
      const totalWeight = (totalVolume / 1000) * density * sets;

      // 总重小结节点 (与桶同级, 在最后)
      const weightSummary = {
        name: `- 总重: ${totalWeight.toFixed(2)} g (${(totalWeight / 1000).toFixed(3)} kg), 密度 ${density} g/cm³${sets > 1 ? ` ×${sets}套` : ''} -`,
        nodeId: `grp_weight_summary_${t}`,
        meshData: null,
        children: [],
        isSummary: true,
        summaryInfo: {
          isWeightSummary: true,
          totalVolume,
          density,
          material: cs.material || '紫铜',
          materialGrade: matGrade,
          sets,
          totalWeight,
          partCount: group.length,
        },
      };

      typeChildren.push({
        name: `${meta.name}  (${group.length}件${sets > 1 ? ` ×${sets}套 = ${totalParts}件` : ''})`,
        nodeId: grpNodeId,
        meshData: null,
        children: [...innerChildren, weightSummary],
        isTypeGroup: true,
        groupInfo: { type: t, typeName: meta.name, partCount: group.length, sets, bucketIds: innerChildren.filter(b => b.isBucket).map(b => b.nodeId), weightSummaryNodeId: weightSummary.nodeId, totalVolume, density },
      });
    } else {
      typeChildren.push({
        name: `${meta.name}  (${group.length}件)`,
        nodeId: `grp_${t}`,
        meshData: null,
        children: innerChildren,
      });
    }
  }

  return {
    name: '工程视图',
    nodeId: 'classify_root',
    meshData: null,
    children: [
      {
        name: `材料: ${cs.material || '紫铜'} (${cs.materialGrade || 'T2'})`,
        nodeId: 'classify_material',
        meshData: null,
        children: [],
        isMaterial: true,
      },
      ...typeChildren,
    ],
  };
}

/** 显示"保存分类"按钮 (已融合到"保存工程", 此函数保留为空以兼容调用方) */
export function showSaveButton() {
  // no-op: 分类/展开结果随"保存工程"一并持久化
}

/** 检查是否有类型0零件, 显示批量展开按钮 */
export function showBatchUnfoldIfApplicable() {
  if (!cs.classificationView || !cs.partClassifyCache) {
    dom.batchUnfoldBtn.style.display = 'none'; return;
  }
  let hasType0 = false;
  for (const info of cs.partClassifyCache.values()) {
    if (info.type === 0) { hasType0 = true; break; }
  }
  dom.batchUnfoldBtn.style.display = hasType0 ? '' : 'none';
  dom.batchUnfoldBtn.disabled = false;
}

/** 分类按钮 toggle: 分类视图 ⇄ 原始树 */
export async function toggleClassification() {
  if (!unfoldState.unfolderReady || !cs.originalMeshRoot) return;

  if (cs.classificationView) {
    // → 还原原始树
    cs.classificationView = false;
    dom.classifyBtn.textContent = 'CAM视图';
    dom.classifyBtn.disabled = !unfoldState.unfolderReady;

    _classifyRemoveSinglePart();
    if (cs.classifyFullModel) {
      cs.classifyFullModel.visible = true;
      if (!s.rendererCtx.scene.children.includes(cs.classifyFullModel)) {
        s.rendererCtx.scene.add(cs.classifyFullModel);
      }
    }
    cs.classifyFullModel = null;
    cs.classifyShownNodeId = null;

    buildTreeUI(cs.originalMeshRoot, { isProject: !!(projectModel.getCurrentProject() || cs.standaloneAssembliesCache) });
    s.nodeIdToGroup.clear();
    buildNodeIdMap(s.currentModel);
    // 恢复装配体视图中检测的搭接线标记
    showLapWireMarkers();
    // 还原装配体视图: 显示分页标签
    if (dom.asmTabs) dom.asmTabs.style.display = '';
    dom.status.textContent = '已还原原始结构';
    dom.status.style.color = '#10b981';
    dom.batchUnfoldBtn.style.display = 'none';
    return;
  }

  // -> 进入分类视图
  dom.classifyBtn.disabled = true;
  dom.classifyBtn.textContent = '分类中...';
  // 让出一帧确保按钮文本"分类中..."先渲染到屏幕
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  // 清除装配体视图中检测的搭接线标记
  hideLapWireMarkers();

  if (!cs.partClassifyCache) {
    const ok = await computePartClassification();
    if (!ok) {
      dom.classifyBtn.disabled = !unfoldState.unfolderReady;
      dom.classifyBtn.textContent = 'CAM视图';
      return;
    }
  } else {
    showSaveButton();
  }

  const classifiedRoot = buildClassifiedTree();
  if (!classifiedRoot) {
    dom.classifyBtn.disabled = !unfoldState.unfolderReady;
    dom.classifyBtn.textContent = 'CAM视图';
    return;
  }

  cs.classificationView = true;
  dom.classifyBtn.textContent = '装配体视图';
  dom.classifyBtn.disabled = false;

  cs.classifyFullModel = s.currentModel;
  cs.classifyShownNodeId = null;
  if (s.currentModel) {
    s.rendererCtx.scene.remove(s.currentModel);
  }

  buildTreeUI(classifiedRoot);
  // 进入 CAM视图: 隐藏装配体分页标签 (分类视图无装配体概念)
  if (dom.asmTabs) dom.asmTabs.style.display = 'none';
  dom.status.textContent = '已切换到工程视图 - 点击零件以单独渲染';
  dom.status.style.color = '#10b981';
  showBatchUnfoldIfApplicable();
}

dom.classifyBtn.addEventListener('click', toggleClassification);
