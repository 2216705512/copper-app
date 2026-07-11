// ============================================================
// asm-tabs.js — 装配体分页标签 (3D 画布左下角)
// 双向选择：
//   - 树中点击装配体 → 创建/激活对应 tab
//   - 树中点击零件 → 自动查找所属装配体并创建/激活 tab
//   - 点击 tab → 切换 3D 视图只显示该装配体
// ============================================================
import { dom } from '../app/dom.js';
import { state as s, classifyState as cs } from '../app/state.js';
import { focusOnObject } from '../pipeline/scene-renderer.js';

// 已打开的 tab: asmId → { name, el }
const openedTabs = new Map();
let activeAsmId = null;

// ============================================================
// 在 originalMeshRoot 中查找 nodeId 所属的第1层装配体 (子树根)
// ============================================================
function findAssemblyRootOf(nodeId) {
  const root = cs.originalMeshRoot;
  if (!root) return null;
  // 第1层子节点 = 装配体
  for (const asm of root.children || []) {
    if (asm.nodeId === nodeId) return asm;
    let found = false;
    (function walk(n) {
      if (found) return;
      if (n.nodeId === nodeId) { found = true; return; }
      if (n.children) n.children.forEach(walk);
    })(asm);
    if (found) return asm;
  }
  return null;
}

// ============================================================
// 切换 3D 显示：只显示指定装配体
// ============================================================
function applyVisibility(asmId) {
  if (!s.currentModel) return;
  // 遍历第一层子节点 (装配体 group)
  s.currentModel.children.forEach((asmGroup) => {
    const nid = asmGroup.userData && asmGroup.userData.nodeId;
    asmGroup.visible = (nid === asmId);
  });
  // 相机聚焦该装配体
  const target = s.currentModel.children.find(
    (g) => g.userData && g.userData.nodeId === asmId
  );
  if (target) focusOnObject(s.rendererCtx.camera, s.rendererCtx.orbitState, target);
}

// ============================================================
// 切换激活 tab (null = 无激活, 显示全部装配体)
// ============================================================
function setActiveTab(asmId) {
  activeAsmId = asmId;
  openedTabs.forEach((info, id) => {
    info.el.classList.toggle('active', id === asmId);
  });
  if (asmId === null) {
    // 无激活 tab → 显示全部装配体
    if (s.currentModel) {
      s.currentModel.children.forEach((g) => { g.visible = true; });
    }
  } else {
    applyVisibility(asmId);
  }
}

// ============================================================
// 打开 tab（点击装配体时调用）
// ============================================================
export function openAssemblyTab(asmId, name) {
  if (!asmId) return;
  if (openedTabs.has(asmId)) {
    setActiveTab(asmId);
    return;
  }
  // 创建 tab
  const el = document.createElement('div');
  el.className = 'asm-tab';
  el.dataset.asmId = asmId;
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = name || asmId;
  label.title = name || asmId;
  const close = document.createElement('span');
  close.className = 'close';
  close.textContent = '×';
  close.title = '关闭分页';
  el.appendChild(label);
  el.appendChild(close);

  el.addEventListener('click', (e) => {
    if (e.target === close) {
      e.stopPropagation();
      closeAssemblyTab(asmId);
    } else {
      setActiveTab(asmId);
    }
  });

  dom.asmTabs.appendChild(el);
  openedTabs.set(asmId, { name, el });
  setActiveTab(asmId);
}

// ============================================================
// 选中零件 → 确保所属装配体的 tab 已创建并激活
// ============================================================
export function ensureTabForPart(nodeId) {
  const asm = findAssemblyRootOf(nodeId);
  if (!asm) return false;
  openAssemblyTab(asm.nodeId, asm.name);
  return true;
}

// ============================================================
// 关闭 tab
// ============================================================
export function closeAssemblyTab(asmId) {
  const info = openedTabs.get(asmId);
  if (!info) return;
  const wasActive = info.el.classList.contains('active');
  info.el.remove();
  openedTabs.delete(asmId);
  if (wasActive) {
    // 切换到剩余的最后一个 tab，无则清空
    const lastEntry = [...openedTabs.entries()].pop();
    if (lastEntry) setActiveTab(lastEntry[0]);
    else { activeAsmId = null; }
  }
}

// ============================================================
// 重置 (工程切换/关闭时调用)
// ============================================================
export function resetAssemblyTabs() {
  openedTabs.forEach((info) => info.el.remove());
  openedTabs.clear();
  activeAsmId = null;
  // 恢复所有装配体可见
  if (s.currentModel) {
    s.currentModel.traverse((obj) => { obj.visible = true; });
  }
}
