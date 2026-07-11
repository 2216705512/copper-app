// ============================================================
// unfold.js — 钣金展开 + 还原 + 批量展开
// ============================================================
import { state, classifyState as cs, unfoldState } from '../app/state.js';
import { dom } from '../app/dom.js';
import { getWasm } from '../pipeline/wasm-parser.js';
import { getAppNodeByNodeId } from '../pipeline/shape-bridge.js';
import { buildTreeUI, buildNodeIdMap, clearSelection, renderModelOverview, renderPropertyPanel } from '../ui/tree.js';
import { showBatchUnfoldIfApplicable, buildClassifiedTree } from './classify.js';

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
    const flatK = parseFloat(dom.flatK?.value) || -1;
    const flatR = parseFloat(dom.flatR?.value) || -1;
    const vertK = parseFloat(dom.vertK?.value) || -1;
    const vertR = parseFloat(dom.vertR?.value) || -1;
    const twistC = parseFloat(dom.twistC?.value) || 1.0;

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
// 单零件展开
// ============================================================
export async function doUnfold() {
  if (!s.selectedNodeId || !unfoldState.unfolderReady) return;

  const appNode = getAppNodeByNodeId(s.selectedNodeId);
  if (!appNode) { alert('未找到零件'); return; }

  dom.loadingOverlay.classList.remove('hidden');
  dom.loadingText.textContent = `展开: ${appNode.name}`;
  dom.unfoldBtn.disabled = true;

  const t0 = performance.now();
  try {
    const { feature, unfoldedStep } = callUnfoldWasm(appNode);
    cs.unfoldFeaturesCache = cs.unfoldFeaturesCache || new Map();
    cs.unfoldFeaturesCache.set(s.selectedNodeId, feature);
    cs.unfoldedStepCache = cs.unfoldedStepCache || new Map();
    // 存储展开后的 STEP (而非原始 STEP)
    cs.unfoldedStepCache.set(s.selectedNodeId, unfoldedStep);

    const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
    dom.status.textContent = `✓ 展开完成: ${appNode.name} (${elapsed}s) — 查看属性面板`;
    dom.status.style.color = '#10b981';

    renderPropertyPanel(s.selectedNodeId);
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

  const type0Nodes = [];
  for (const [nodeId, info] of cs.partClassifyCache.entries()) {
    if (info.type === 0) {
      const appNode = getAppNodeByNodeId(nodeId);
      if (appNode) type0Nodes.push({ nodeId, appNode });
    }
  }
  if (type0Nodes.length === 0) {
    alert('未找到类型0(展平)零件'); return;
  }

  if (!confirm(`将对 ${type0Nodes.length} 个条料加工零件执行批量展开, 继续?`)) return;

  dom.loadingOverlay.classList.remove('hidden');
  dom.batchUnfoldBtn.disabled = true;
  // 让出两帧确保遮罩先渲染到屏幕, 再执行同步阻塞的 WASM 展开
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  cs.unfoldFeaturesCache = cs.unfoldFeaturesCache || new Map();
  cs.unfoldedStepCache = cs.unfoldedStepCache || new Map();
  cs.unfoldFailedNodes = cs.unfoldFailedNodes || new Set();
  let success = 0, failed = 0;
  const failureReasons = new Map(); // msg → count
  const t0 = performance.now();

  for (let i = 0; i < type0Nodes.length; i++) {
    const { nodeId, appNode } = type0Nodes[i];
    dom.loadingText.textContent = `批量展开 (${i + 1}/${type0Nodes.length}): ${appNode.name}`;
    try {
      const { feature, unfoldedStep } = callUnfoldWasm(appNode);
      cs.unfoldFeaturesCache.set(nodeId, feature);
      cs.unfoldedStepCache.set(nodeId, unfoldedStep);  // 存储展开后的 STEP
      cs.unfoldFailedNodes.delete(nodeId);  // 成功 → 移除失败标记
      success++;
    } catch (e) {
      const reason = e.message || String(e);
      console.warn(`批量展开失败 ${appNode.name} (nodeId=${nodeId}):`, reason, e);
      failureReasons.set(reason, (failureReasons.get(reason) || 0) + 1);
      cs.unfoldFailedNodes.add(nodeId);  // 失败 → 加入标记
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
  if (failureReasons.size > 0) {
    const top = [...failureReasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    statusMsg += ' — 失败原因: ' + top.map(([m, c]) => `${c}× "${m}"`).join(', ');
    console.log('批量展开失败原因汇总:', Object.fromEntries(failureReasons));
  }
  dom.status.textContent = statusMsg;
  dom.status.style.color = failed > 0 ? '#f59e0b' : '#10b981';
  // 刷新树节点上的失败标注 (不重建整棵树)
  _refreshUnfoldFailedMarks();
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
