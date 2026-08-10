// ============================================================
// project.js — 工程管理 UI + 装配体可见性控制
// ============================================================
import { AppNode, registerAppNodeTree, getMaterial, clearNodeMap } from '../pipeline/shape-bridge.js';
import { meshAppNodeTree } from '../pipeline/brep-mesher.js';
import { buildThreeSceneTree, resetColorIndex } from '../pipeline/three-builder.js';
import { fitCameraToModel } from '../pipeline/scene-renderer.js';
import { state, classifyState as cs, unfoldState, lapWireState } from '../app/state.js';
import { dom } from '../app/dom.js';
import { buildTreeUI, buildNodeIdMap, clearSelection, _classifyRemoveSinglePart } from '../ui/tree.js';
import { resetAssemblyTabs } from '../ui/asm-tabs.js';
import * as projectModel from '../ocaf/project-model.js';
import { restoreLapWires, clearLapWireMarkers } from '../engine/lap-wire.js';

const s = state;

// ★ 工程模式: 装配体可见性状态 (nodeId → boolean, 默认 true=显示)
export const assemblyVisible = new Map();

// ============================================================
// 自动保存 (Explorer 取代了手动"保存工程"菜单)
// 将 cs 中的分类/展开缓存同步到 proj, 然后持久化到 IndexedDB
// ============================================================
export async function autoSaveCurrentProject() {
  const proj = projectModel.getCurrentProject();
  if (!proj) return;
  try {
    proj.classifyCache = cs.partClassifyCache
      ? [...cs.partClassifyCache.entries()].map(([nodeId, info]) => ({
          nodeId, type: info.type, thick: info.thick || 0, width: info.width || 0, msg: info.msg || '',
        }))
      : null;
    proj.unfoldFeaturesCache = cs.unfoldFeaturesCache
      ? [...cs.unfoldFeaturesCache.entries()].map(([nodeId, feat]) => ({ nodeId, feat }))
      : null;
    proj.unfoldedStepCache = cs.unfoldedStepCache
      ? [...cs.unfoldedStepCache.entries()].map(([nodeId, stepBytes]) => ({ nodeId, stepBytes }))
      : null;
    proj.lapWireResult = lapWireState.lapWireResult || null;
    await projectModel.saveProject(proj.id);
  } catch (e) {
    console.warn('[autoSave] 自动保存失败:', e);
    dom.status.textContent = '⚠ 自动保存失败: ' + e.message;
    dom.status.style.color = '#f59e0b';
  }
}

// ============================================================
// 切换装配体的 3D 可见性 (对号点击)
// ============================================================
export function toggleAssemblyVisible(nodeId, checkEl, nameSpan) {
  const cur = assemblyVisible.get(nodeId) !== false;
  const next = !cur;
  assemblyVisible.set(nodeId, next);
  const group = s.nodeIdToGroup.get(nodeId);
  if (group) {
    group.visible = next;
  } else {
    let found = null;
    if (s.currentModel) {
      s.currentModel.traverse((obj) => {
        if (!found && obj.isGroup && obj.userData && obj.userData.nodeId === nodeId) {
          found = obj;
        }
      });
    }
    if (found) {
      found.visible = next;
      s.nodeIdToGroup.set(nodeId, found);
    }
  }
  checkEl.classList.toggle('unchecked', !next);
  if (nameSpan) nameSpan.classList.toggle('dimmed', !next);
  dom.status.textContent = `${next ? '显示' : '隐藏'}装配体: ${nameSpan?.textContent || nodeId}`;
  dom.status.style.color = '#10b981';
}

// ============================================================
// 清空 3D 场景 + UI 状态 (新建/关闭工程时调用)
// ============================================================
export function clearSceneAndState() {
  clearSelection();
  s.nodeIdToGroup.clear();
  s.nodeIdToTreeItem.clear();
  clearNodeMap();
  resetColorIndex();
  assemblyVisible.clear();

  if (s.currentModel) s.rendererCtx.scene.remove(s.currentModel);
  s.currentModel = null;
  cs.originalMeshRoot = null;
  cs.classificationView = false;
  cs.classifyFullModel = null;
  cs.classifyShownNodeId = null;
  cs.partClassifyCache = null;
  cs.unfoldFeaturesCache = null;
  cs.unfoldedStepCache = null;
  cs.standaloneAssembliesCache = null;
  cs.preUnfoldSnapshot = null;
  dom.classifyBtn.textContent = 'CAM视图';
  dom.classifyBtn.disabled = true;
  dom.unfoldBtn.disabled = true;
  dom.lapWireBtn.disabled = true;
  dom.treeContent.innerHTML = '<div class="empty-hint">工程为空，请添加装配体</div>';
  resetAssemblyTabs();
}

// ============================================================
// 把工程的多个装配体合成虚拟根 → 走 layer3/4/5 → currentModel
// opts.keepClassify: 加载 .occf 后调用时为 true, 保留分类/展开缓存
// ============================================================
export function renderProjectScene(proj, opts = {}) {
  clearSelection();
  s.nodeIdToGroup.clear();
  s.nodeIdToTreeItem.clear();
  clearNodeMap();
  resetColorIndex();
  assemblyVisible.clear();

  if (proj.assemblies.size === 0) {
    clearSceneAndState();
    return;
  }

  const virtualRoot = new AppNode({
    name: proj.name,
    shape: null,
    materialId: null,
    nodeId: `proj_${proj.id}`,
    children: [...proj.assemblies.values()].map(a => a.appNodeRoot),
  });

  for (const asm of proj.assemblies.values()) {
    registerAppNodeTree(asm.appNodeRoot);
  }
  registerAppNodeTree(virtualRoot);

  const meshNodeRoot = meshAppNodeTree(virtualRoot);

  function getMaterialColor(materialId) {
    const mat = getMaterial(materialId);
    if (!mat) return null;
    return parseInt(mat.color.replace('#', ''), 16);
  }
  const stats = { meshCount: 0, faceCount: 0, edgeCount: 0 };
  const threeGroup = buildThreeSceneTree(meshNodeRoot, getMaterialColor, stats);

  if (s.currentModel) s.rendererCtx.scene.remove(s.currentModel);
  s.currentModel = threeGroup;
  s.rendererCtx.scene.add(threeGroup);
  fitCameraToModel(s.rendererCtx.camera, s.rendererCtx.orbitState, threeGroup);

  buildTreeUI(meshNodeRoot, { isProject: true });
  buildNodeIdMap(threeGroup);
  resetAssemblyTabs();
  cs.originalMeshRoot = meshNodeRoot;
  cs.classificationView = false;
  _classifyRemoveSinglePart();
  cs.classifyFullModel = null;
  cs.classifyShownNodeId = null;
  if (opts.keepClassify) {
    // 从 proj 恢复分类/展开缓存到 cs (Map 格式)
    cs.partClassifyCache = proj.classifyCache
      ? new Map(proj.classifyCache.map(p => [p.nodeId, p]))
      : null;
    cs.unfoldFeaturesCache = proj.unfoldFeaturesCache
      ? new Map(proj.unfoldFeaturesCache.map(p => [p.nodeId, p.feat]))
      : null;
    cs.unfoldedStepCache = proj.unfoldedStepCache
      ? new Map(proj.unfoldedStepCache.map(p => [p.nodeId, p.stepBytes]))
      : null;
  } else {
    // 装配体集合发生变化 (添加/移除) → 清空分类缓存和搭接检测结果
    cs.partClassifyCache = null;
    cs.unfoldFeaturesCache = null;
    cs.unfoldedStepCache = null;
    proj.classifyCache = null;
    proj.unfoldFeaturesCache = null;
    proj.unfoldedStepCache = null;
    proj.lapWireResult = null;
    lapWireState.lapWireResult = null;
    clearLapWireMarkers();
  }
  cs.standaloneAssembliesCache = null;
  cs.originalStepBytes = new Uint8Array(0);
  cs.preUnfoldSnapshot = null;
  dom.classifyBtn.textContent = 'CAM视图';
  dom.classifyBtn.disabled = !unfoldState.unfolderReady;
  dom.unfoldBtn.disabled = true;
  // 搭接检测: 只要有装配体就可启用 (不依赖 unfolder)
  dom.lapWireBtn.disabled = (proj.assemblies.size === 0);
}

// ============================================================
// 工程事件订阅
// ============================================================

// 把工程挂载的工艺参数同步到工程管理弹窗 dropdown
// (dropdown 选项由 process-menu.js 的 refreshProcessSelect 负责填充)
function loadUnfoldParamsToUI(proj) {
  if (!dom.pmProcessSelect) return;
  const processId = proj?.processId || '';
  // 等待 dropdown 填充后再选中
  import('./process-menu.js').then((m) => {
    m.refreshProcessSelect().then(() => {
      if (dom.pmProcessSelect) dom.pmProcessSelect.value = processId;
    });
  });
}

// 关闭工程时重置 dropdown 为默认
function resetUnfoldParamsUI() {
  if (dom.pmProcessSelect) dom.pmProcessSelect.value = '';
}

projectModel.events.onProjectOpened = (proj) => {
  renderProjectScene(proj, { keepClassify: true });
  refreshMenuState();
  loadUnfoldParamsToUI(proj);
  // 恢复搭接检测结果 (如有)
  if (proj.lapWireResult) {
    restoreLapWires(proj.lapWireResult);
  }
  refreshExplorerSafe();
  dom.status.textContent = `📂 工程已打开: ${proj.name} (${proj.assemblies.size} 装配体)`;
  dom.status.style.color = '#10b981';
};

projectModel.events.onProjectClosed = (proj) => {
  if (s.currentModel) s.rendererCtx.scene.remove(s.currentModel);
  s.currentModel = null;
  cs.originalMeshRoot = null;
  cs.classificationView = false;
  cs.partClassifyCache = null;
  cs.unfoldFeaturesCache = null;
  cs.unfoldedStepCache = null;
  cs.standaloneAssembliesCache = null;
  cs.preUnfoldSnapshot = null;
  lapWireState.lapWireResult = null;
  clearLapWireMarkers();
  dom.classifyBtn.textContent = 'CAM视图';
  dom.classifyBtn.disabled = true;
  dom.unfoldBtn.disabled = true;
  dom.batchUnfoldBtn.style.display = 'none';
  dom.lapWireBtn.disabled = true;
  dom.treeContent.innerHTML = '<div class="empty-hint">加载模型后显示</div>';
  resetAssemblyTabs();
  resetUnfoldParamsUI();
  refreshMenuState();
  refreshExplorerSafe();
  dom.status.textContent = `✕ 工程已关闭: ${proj.name}`;
  dom.status.style.color = '#6b7280';
};

projectModel.events.onAssemblyAdded = (proj, asm) => {
  renderProjectScene(proj);
  refreshMenuState();
  // ★ 自动保存 (Explorer 模式: 上传模型后自动持久化)
  autoSaveCurrentProject();
  refreshExplorerSafe();
  dom.status.textContent = `＋ 装配体已添加: ${asm.name} (当前 ${proj.assemblies.size} 个) — 已自动保存`;
  dom.status.style.color = '#10b981';
};

projectModel.events.onAssemblyRemoved = (proj, tag) => {
  renderProjectScene(proj);
  refreshMenuState();
  autoSaveCurrentProject();
  refreshExplorerSafe();
  dom.status.textContent = `✕ 装配体已移除 (tag=${tag})，剩余 ${proj.assemblies.size} 个 — 已自动保存`;
  dom.status.style.color = '#6b7280';
};

projectModel.events.onProjectSaved = (proj) => {
  // 自动保存时静默刷新 Explorer (不覆盖更重要的状态文案)
  refreshExplorerSafe();
};

// ============================================================
// Explorer 刷新 (动态导入避免循环依赖)
// ============================================================
function refreshExplorerSafe() {
  import('./explorer.js').then((m) => m.refreshExplorer()).catch(() => {});
}

// ============================================================
// 工具栏按钮状态 (平铺式, 无下拉菜单)
// ============================================================
export function refreshMenuState() {
  const proj = projectModel.getCurrentProject();
  const hasProj = !!proj;
  if (dom.pmAddAsm) dom.pmAddAsm.classList.toggle('disabled', !hasProj);
  if (dom.pmClose) dom.pmClose.classList.toggle('disabled', !hasProj);
  if (dom.pmExport) dom.pmExport.classList.toggle('disabled', !hasProj);
}

// ============================================================
// 菜单项事件 (新建/打开/保存/管理已迁移至 Explorer, 此处保留添加装配体与关闭)
// ============================================================
dom.pmAddAsm.addEventListener('click', () => {
  const proj = projectModel.getCurrentProject();
  if (!proj) return;
  if (dom.pmAddAsm.classList.contains('disabled')) return;
  dom.assemblyFileInput.click();
});

dom.assemblyFileInput.addEventListener('change', async (e) => {
  const proj = projectModel.getCurrentProject();
  if (!proj) return;
  const files = Array.from(e.target.files || []);
  if (files.length === 0) return;

  // 显示加载遮罩, 让出两帧确保遮罩先渲染到屏幕,
  // 再执行同步阻塞的 STEP 解析和场景重建 (parseFile / renderProjectScene)
  dom.loadingOverlay.classList.remove('hidden');
  dom.loadingText.textContent = `正在添加装配体 (共 ${files.length} 个)...`;
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const name = file.name.replace(/\.(step|stp)$/i, '');
    try {
      await projectModel.addAssembly(proj.id, bytes, name);
      // 每个文件解析+渲染都是同步阻塞, 多文件之间让出一帧避免连续卡顿
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
    catch (err) { alert(`添加 ${file.name} 失败: ${err.message}`); }
  }
  dom.loadingOverlay.classList.add('hidden');
  dom.assemblyFileInput.value = '';
});

dom.pmClose.addEventListener('click', async () => {
  const proj = projectModel.getCurrentProject();
  if (!proj) return;
  if (dom.pmClose.classList.contains('disabled')) return;
  // 自动保存模式下 dirty 通常已为 false; 仍保留确认以防万一
  if (proj.dirty && !confirm('工程有未保存改动，确认关闭？')) return;
  projectModel.closeProject(proj.id);
});

dom.pmExport.addEventListener('click', async () => {
  const proj = projectModel.getCurrentProject();
  if (!proj) return;
  if (dom.pmExport.classList.contains('disabled')) return;
  try {
    // 先自动保存 (持久化最新缓存到 IndexedDB)
    await projectModel.saveProject(proj.id);
    const { get } = await import('../ocaf/project-store.js');
    const { OcafDocument } = await import('../ocaf/ocaf-document.js');
    const rec = await get(proj.id);
    if (!rec) { alert('工程数据不存在'); return; }
    // 加载 xbfBytes → 设置缓存 → 重新序列化为 v2 (含缓存)
    const doc = OcafDocument.load(rec.xbfBytes);
    if (!doc) { alert('工程数据解析失败'); return; }
    doc.setCaches({
      classifyCache: rec.classifyCache || null,
      unfoldFeaturesCache: rec.unfoldFeaturesCache || null,
      unfoldedStepCache: rec.unfoldedStepCache || null,
      lapWireResult: rec.lapWireResult || null,
    });
    const v2Bytes = doc.save();
    const blob = new Blob([v2Bytes], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${rec.name}.occf`;
    a.click();
    URL.revokeObjectURL(url);
    dom.status.textContent = `✓ 已导出: ${rec.name}.occf`;
  } catch (err) { alert('导出失败: ' + err.message); }
});

// ============================================================
// 工程管理弹窗
// ============================================================
function openProjectModal() {
  dom.projectModal.classList.remove('hidden');
  refreshProjectList();
  // 同步刷新工艺 dropdown (会自动选中当前工程挂载的工艺)
  import('./process-menu.js').then((m) => m.refreshProcessSelect());
}

function closeProjectModal() {
  dom.projectModal.classList.add('hidden');
}

dom.pmModalClose.addEventListener('click', closeProjectModal);
dom.projectModal.addEventListener('click', (e) => {
  if (e.target === dom.projectModal) closeProjectModal();
});
dom.pmRefreshBtn.addEventListener('click', refreshProjectList);

async function refreshProjectList() {
  try {
    const list = await projectModel.listProjects();
    dom.pmTableBody.innerHTML = '';
    if (list.length === 0) {
      dom.pmEmpty.style.display = 'block';
      return;
    }
    dom.pmEmpty.style.display = 'none';
    const cur = projectModel.getCurrentProject();
    for (const p of list) {
      const tr = document.createElement('tr');
      const date = new Date(p.updatedAt);
      const dateStr = `${date.getMonth()+1}/${date.getDate()} ${date.getHours().toString().padStart(2,'0')}:${date.getMinutes().toString().padStart(2,'0')}`;
      const sizeStr = p.size > 1024 ? `${(p.size/1024).toFixed(1)} KB` : `${p.size} B`;
      const isCur = cur && cur.id === p.id;
      tr.innerHTML = `
        <td>${escapeHtml(p.name)}${isCur ? ' <span style="color:#10b981;">●</span>' : ''}</td>
        <td>${sizeStr}</td>
        <td>${dateStr}</td>
        <td>
          <span class="pm-act" data-act="open" data-id="${p.id}">打开</span>
          <span class="pm-act" data-act="rename" data-id="${p.id}">重命名</span>
          <span class="pm-act" data-act="export" data-id="${p.id}">导出</span>
          <span class="pm-act danger" data-act="delete" data-id="${p.id}">删除</span>
        </td>
      `;
      dom.pmTableBody.appendChild(tr);
    }
  } catch (e) {
    dom.pmEmpty.textContent = '加载失败: ' + e.message;
    dom.pmEmpty.style.display = 'block';
  }
}

dom.pmTableBody.addEventListener('click', async (e) => {
  const t = e.target;
  if (!t.dataset.act) return;
  const act = t.dataset.act;
  const id = t.dataset.id;
  if (act === 'open') {
    try {
      if (projectModel.getCurrentProject()) { alert('请先关闭当前工程'); return; }
      closeProjectModal();
      dom.loadingOverlay.classList.remove('hidden');
      dom.loadingText.textContent = '📂 打开工程...';
      await new Promise(r => setTimeout(r, 50));
      await projectModel.openProject(id);
    } catch (err) { alert('打开失败: ' + err.message); }
    finally { dom.loadingOverlay.classList.add('hidden'); }
  } else if (act === 'rename') {
    const record = (await projectModel.listProjects()).find(x => x.id === id);
    const newName = prompt('新名称:', record ? record.name : '');
    if (!newName) return;
    try { await projectModel.renameProject(id, newName); refreshProjectList(); }
    catch (err) { alert('重命名失败: ' + err.message); }
  } else if (act === 'export') {
    try {
      const { get } = await import('../ocaf/project-store.js');
      const { OcafDocument } = await import('../ocaf/ocaf-document.js');
      const rec = await get(id);
      if (!rec) return;
      // 加载 xbfBytes → 设置缓存 → 重新序列化为 v2 (含缓存)
      const doc = OcafDocument.load(rec.xbfBytes);
      if (!doc) { alert('工程数据解析失败'); return; }
      doc.setCaches({
        classifyCache: rec.classifyCache || null,
        unfoldFeaturesCache: rec.unfoldFeaturesCache || null,
        unfoldedStepCache: rec.unfoldedStepCache || null,
        lapWireResult: rec.lapWireResult || null,
      });
      const v2Bytes = doc.save();
      const blob = new Blob([v2Bytes], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${rec.name}.occf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) { alert('导出失败: ' + err.message); }
  } else if (act === 'delete') {
    if (!confirm('确认删除此工程？此操作不可撤销。')) return;
    try { await projectModel.deleteProject(id); refreshProjectList(); refreshMenuState(); }
    catch (err) { alert('删除失败: ' + err.message); }
  }
});

dom.pmCreateBtn.addEventListener('click', async () => {
  const name = dom.pmNewName.value.trim();
  if (!name) { alert('请输入工程名称'); return; }
  if (projectModel.getCurrentProject()) { alert('请先关闭当前工程'); return; }
  try {
    await projectModel.createProject(name);
    dom.pmNewName.value = '';
    closeProjectModal();
  } catch (e) { alert('新建失败: ' + e.message); }
});

dom.pmNewName.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') dom.pmCreateBtn.click();
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  })[c]);
}
