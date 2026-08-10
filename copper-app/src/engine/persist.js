// ============================================================
// persist.js — .occf 分类/展开结果持久化 (v1/v2/v3)
// ============================================================
import { state, classifyState as cs, unfoldState } from '../app/state.js';
import { dom } from '../app/dom.js';
import { getWasm, parseStepBytes } from '../pipeline/wasm-parser.js';
import { getAppNodeByNodeId } from '../pipeline/shape-bridge.js';
import { buildTreeUI, buildNodeIdMap, clearSelection, renderModelOverview } from '../ui/tree.js';
import { buildClassifiedTree, showSaveButton, showBatchUnfoldIfApplicable, computePartClassification } from './classify.js';
import * as projectModel from '../ocaf/project-model.js';

const s = state;

const MAGIC = 'OCCF';
const VERSION = 3;
const OCAF_MAGIC_PREFIX = 'OCAFJS\x00';  // 新工程格式前缀 (7B), 第8字节为版本号

// ============================================================
// 加载工程选择对话框: 覆盖当前工程 or 新建工程
// 返回: { mode: 'overwrite' } | { mode: 'new', name: string } | null(取消)
// ============================================================
function showLoadProjectChoice(currentProjectName) {
  return new Promise((resolve) => {
    const defaultNewName = 'TongGongFang_' + Date.now();

    const overlay = document.createElement('div');
    overlay.style.cssText = `
      position:fixed; inset:0; background:rgba(0,0,0,0.5);
      z-index:9999; display:flex; align-items:center; justify-content:center;
    `;
    const dlg = document.createElement('div');
    dlg.style.cssText = `
      background:var(--bg-card); border:1px solid var(--border);
      border-radius:8px; padding:24px; width:420px; max-width:90vw;
      box-shadow:0 8px 24px rgba(0,0,0,0.3); font-family:inherit;
    `;

    const title = document.createElement('div');
    title.style.cssText = 'font-size:16px; font-weight:600; margin-bottom:8px;';
    title.textContent = '加载工程文件';
    dlg.appendChild(title);

    const desc = document.createElement('div');
    desc.style.cssText = 'font-size:13px; color:var(--text-secondary); margin-bottom:16px;';
    desc.textContent = `当前已打开工程「${currentProjectName}」，请选择加载方式：`;
    dlg.appendChild(desc);

    // 选项1: 覆盖当前工程
    const opt1 = document.createElement('div');
    opt1.style.cssText = `
      padding:12px; border:1px solid var(--border); border-radius:6px;
      margin-bottom:8px; cursor:pointer; transition:all 0.12s;
    `;
    opt1.innerHTML = `
      <div style="font-size:13px; font-weight:600; color:var(--text);">🔄 覆盖当前工程</div>
      <div style="font-size:11px; color:var(--text-secondary); margin-top:4px;">关闭「${currentProjectName}」并用同名工程加载新数据</div>
    `;
    opt1.onmouseenter = () => { opt1.style.borderColor = 'var(--accent)'; opt1.style.background = 'var(--bg-hover)'; };
    opt1.onmouseleave = () => { opt1.style.borderColor = 'var(--border)'; opt1.style.background = ''; };
    opt1.onclick = () => { overlay.remove(); resolve({ mode: 'overwrite' }); };

    // 选项2: 新建工程
    const opt2 = document.createElement('div');
    opt2.style.cssText = `
      padding:12px; border:1px solid var(--border); border-radius:6px;
      margin-bottom:16px; cursor:pointer; transition:all 0.12s;
    `;
    opt2.innerHTML = `
      <div style="font-size:13px; font-weight:600; color:var(--text);">📝 新建工程</div>
      <div style="font-size:11px; color:var(--text-secondary); margin-top:4px;">创建新工程「${defaultNewName}」并加载新数据</div>
    `;
    opt2.onmouseenter = () => { opt2.style.borderColor = 'var(--accent)'; opt2.style.background = 'var(--bg-hover)'; };
    opt2.onmouseleave = () => { opt2.style.borderColor = 'var(--border)'; opt2.style.background = ''; };
    opt2.onclick = () => { overlay.remove(); resolve({ mode: 'new', name: defaultNewName }); };

    dlg.appendChild(opt1);
    dlg.appendChild(opt2);

    // 取消按钮
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = '取消';
    cancelBtn.style.cssText = `
      padding:6px 16px; border:1px solid var(--border);
      background:var(--bg-card); color:var(--text);
      border-radius:4px; cursor:pointer; font-family:inherit; font-size:13px;
      display:block; margin:0 auto;
    `;
    cancelBtn.onclick = () => { overlay.remove(); resolve(null); };
    dlg.appendChild(cancelBtn);

    overlay.appendChild(dlg);
    document.body.appendChild(overlay);

    // ESC 取消
    const escHandler = (e) => {
      if (e.key === 'Escape') {
        overlay.remove();
        document.removeEventListener('keydown', escHandler);
        resolve(null);
      }
    };
    document.addEventListener('keydown', escHandler);
  });
}

// ============================================================
// 加载 .occf (兼容 v1/v2/v3)
// ============================================================
export async function loadClassificationFile(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  console.log('[loadClassificationFile] file size =', buf.length);
  if (buf.length < 8) { alert('文件格式错误'); return; }

  // 检测格式: 新工程格式 (OCAFJS\x00 + 版本号) 或旧独立 .occf (OCCF)
  const prefixBytes = new TextEncoder().encode(OCAF_MAGIC_PREFIX);
  const isOcafFormat = prefixBytes.every((b, i) => buf[i] === b);
  if (isOcafFormat) {
    await _loadOcafProjectFormat(buf, file);
    return;
  }

  const magicStr = new TextDecoder().decode(buf.slice(0, MAGIC.length));
  if (magicStr !== MAGIC) { alert('非 .occf 文件'); return; }

  let offset = MAGIC.length;
  const dv = new DataView(buf.buffer);
  const jsonLen = dv.getUint32(offset, true); offset += 4;
  const jsonBytes = buf.subarray(offset, offset + jsonLen);
  let meta;
  try { meta = JSON.parse(new TextDecoder().decode(jsonBytes)); }
  catch (e) { alert('JSON 解析失败: ' + e.message); return; }
  offset += jsonLen;

  const version = meta.version || 1;
  console.log('[loadClassificationFile] meta =', meta);
  if (version > VERSION) { alert(`不支持的版本 v${version}`); return; }

  // === v1: 仅分类 + 原始 STEP ===
  if (version === 1) {
    const stepBytes = buf.subarray(offset, offset + meta.originalStepSize);
    await _loadV1(meta, stepBytes);
    return;
  }

  // === v2/v3: 分类 + 原始STEP + 展开特征 + (v3)装配体STEP ===
  const result = await _loadV2V3(buf, offset, meta, dv);
  if (!result) return;
  console.log('[loadClassificationFile] loaded result:', {
    hasStandalone: !!cs.standaloneAssembliesCache,
    standaloneAsmCount: cs.standaloneAssembliesCache?.assemblies?.length || 0,
    unfoldCount: cs.unfoldFeaturesCache?.size || 0,
    classifyCount: cs.partClassifyCache?.size || 0,
    hasProject: !!projectModel.getCurrentProject(),
  });

  // 渲染: 根据是否工程模式分派
  if (projectModel.getCurrentProject() || cs.standaloneAssembliesCache) {
    await _renderProjectMode(result, file);
  } else {
    await _renderSingleStepMode(result);
  }
}

// ============================================================
// v1 加载: 重新解析 STEP + 应用分类
// ============================================================
async function _loadV1(meta, stepBytes) {
  dom.loadingOverlay.classList.remove('hidden');
  dom.loadingText.textContent = '解析 STEP...';

  const wasm = getWasm();
  const result = parseStepBytes(stepBytes);
  if (!result) { alert('STEP 解析失败'); dom.loadingOverlay.classList.add('hidden'); return; }

  const { AppNode, convertShapeNodeTree, registerAppNodeTree, resetNodeIdSeq } = await import('../pipeline/shape-bridge.js');
  const { meshAppNodeTree } = await import('../pipeline/brep-mesher.js');
  const { buildThreeSceneTree, resetColorIndex } = await import('../pipeline/three-builder.js');
  const { createRenderer, fitCameraToModel } = await import('../pipeline/scene-renderer.js');

  resetColorIndex();
  resetNodeIdSeq();
  const shapeNode = result.shapeNode;
  const rootName = result.rootName || 'root';
  const root = convertShapeNodeTree(shapeNode, rootName, true);
  registerAppNodeTree(root);
  const meshRoot = meshAppNodeTree(root);
  const stats = { meshCount: 0, faceCount: 0, edgeCount: 0 };
  const threeRoot = buildThreeSceneTree(meshRoot, () => null, stats);

  if (s.currentModel) s.rendererCtx.scene.remove(s.currentModel);
  s.currentModel = threeRoot;
  s.rendererCtx.scene.add(threeRoot);
  fitCameraToModel(s.rendererCtx.camera, s.rendererCtx.orbitState, threeRoot);

  cs.originalMeshRoot = meshRoot;
  cs.originalStepBytes = stepBytes;
  cs.partClassifyCache = new Map();
  for (const p of meta.parts) cs.partClassifyCache.set(p.nodeId, p);

  clearSelection();
  buildTreeUI(meshRoot);
  buildNodeIdMap(threeRoot);

  dom.loadingOverlay.classList.add('hidden');
  dom.status.textContent = `✓ ${file?.name || 'v1'} 加载完成 — ${meta.parts.length} 个分类`;
  dom.status.style.color = '#10b981';
  showSaveButton();
  showBatchUnfoldIfApplicable();
  dom.classifyBtn.disabled = !unfoldState.unfolderReady;
}

// ============================================================
// v2/v3 解析: 读取分类 + 原始STEP + 展开特征 + (v3)装配体STEP
// ============================================================
async function _loadV2V3(buf, startOffset, meta, dv) {
  let off = startOffset;

  // ① 原始 STEP
  const origStepLen = dv.getUint32(off, true); off += 4;
  const originalStepBytes = buf.slice(off, off + origStepLen);
  off += origStepLen;

  // ② 分类元数据 (内嵌)
  const clsMetaLen = dv.getUint32(off, true); off += 4;
  const clsMetaBytes = buf.subarray(off, off + clsMetaLen);
  const clsMeta = JSON.parse(new TextDecoder().decode(clsMetaBytes));
  off += clsMetaLen;

  // ③ 展开结果块
  cs.unfoldFeaturesCache = new Map();
  cs.unfoldedStepCache = new Map();
  const featCount = dv.getUint32(off, true); off += 4;
  for (let i = 0; i < featCount; i++) {
    const idLen = dv.getUint32(off, true); off += 4;
    const nodeId = new TextDecoder().decode(buf.subarray(off, off + idLen));
    off += idLen;
    const featLen = dv.getUint32(off, true); off += 4;
    const featBytes = buf.subarray(off, off + featLen);
    off += featLen;

    try {
      const feat = JSON.parse(new TextDecoder().decode(featBytes));
      cs.unfoldFeaturesCache.set(nodeId, feat);
    } catch (e) {
      console.warn('解析展开特征失败:', nodeId, e);
    }

    const stepLen = dv.getUint32(off, true); off += 4;
    if (stepLen > 0) {
      cs.unfoldedStepCache.set(nodeId, buf.slice(off, off + stepLen));
    }
    off += stepLen;
  }

  // ④ v3: 装配体 STEP 块
  cs.standaloneAssembliesCache = null;
  if (meta.version >= 3) {
    const asmCount = dv.getUint32(off, true); off += 4;
    if (asmCount > 0) {
      const assemblies = [];
      for (let i = 0; i < asmCount; i++) {
        const nameLen = dv.getUint32(off, true); off += 4;
        const name = new TextDecoder().decode(buf.subarray(off, off + nameLen));
        off += nameLen;
        const stepLen = dv.getUint32(off, true); off += 4;
        const stepBytes = buf.slice(off, off + stepLen);
        off += stepLen;
        assemblies.push({ name, stepBytes });
      }
      cs.standaloneAssembliesCache = { assemblies };
    }
  }

  // 分类元数据 → partClassifyCache
  cs.partClassifyCache = new Map();
  for (const p of clsMeta.parts || []) cs.partClassifyCache.set(p.nodeId, p);
  cs.originalStepBytes = originalStepBytes;

  return { meta, clsMeta };
}

// ============================================================
// 加载新工程格式 (.occf with OCAFJS magic)
// ============================================================
async function _loadOcafProjectFormat(buf, file) {
  dom.loadingOverlay.classList.remove('hidden');
  dom.loadingText.textContent = '加载工程文件...';

  try {
    const { OcafDocument } = await import('../ocaf/ocaf-document.js');
    const doc = OcafDocument.load(buf);
    if (!doc) { alert('工程文件解析失败'); return; }

    const fileName = (file?.name || 'imported-project').replace(/\.occf$/i, '');

    // 询问用户: 覆盖当前工程 or 新建工程
    const cur = projectModel.getCurrentProject();
    let projectName;
    if (cur) {
      const choice = await showLoadProjectChoice(cur.name);
      if (!choice) { dom.loadingOverlay.classList.add('hidden'); return; }
      projectModel.closeProject(cur.id);
      projectName = (choice.mode === 'overwrite') ? cur.name : choice.name;
    } else {
      projectName = fileName;
    }

    // 临时禁用 onProjectOpened 回调, 避免空工程时渲染空场景
    const savedOnOpened = projectModel.events.onProjectOpened;
    projectModel.events.onProjectOpened = null;

    let proj;
    try {
      // 创建新工程并批量导入装配体
      proj = await projectModel.createProject(projectName);
      for (const asm of doc.assemblies) {
        proj.doc.addAssemblyFromStep(asm.stepBytes, asm.name);
      }

      // 构建所有装配体的 AppNode 树并填充 proj.assemblies
      const { buildAssemblyAppNodes } = await import('../ocaf/assembly-adapter.js');
      const built = buildAssemblyAppNodes(proj.doc);
      for (const b of built) proj.assemblies.set(b.tag, b);
      proj.dirty = true;

      // v2: 恢复分类/展开缓存到工程
      const caches = doc.getCaches();
      if (caches) {
        proj.classifyCache = caches.classifyCache || null;
        proj.unfoldFeaturesCache = caches.unfoldFeaturesCache || null;
        proj.unfoldedStepCache = caches.unfoldedStepCache || null;
        proj.lapWireResult = caches.lapWireResult || null;
      }
    } finally {
      // 恢复回调
      projectModel.events.onProjectOpened = savedOnOpened;
    }

    // 渲染工程场景 (此时 assemblies 已填充, 不会走空场景分支)
    const { renderProjectScene } = await import('../tool/project.js');
    renderProjectScene(proj, { keepClassify: true });

    // 恢复搭接检测结果 (如有)
    if (proj.lapWireResult) {
      const { restoreLapWires } = await import('./lap-wire.js');
      restoreLapWires(proj.lapWireResult);
    }

    // 自动保存到 IndexedDB
    const { autoSaveCurrentProject } = await import('../tool/project.js');
    await autoSaveCurrentProject();
    const { refreshExplorer } = await import('../tool/explorer.js');
    await refreshExplorer();
    dom.status.textContent = `✓ 工程已加载并保存: ${proj.name}`;
    dom.status.style.color = '#10b981';
  } catch (e) {
    console.error('[loadOcafProjectFormat] failed:', e);
    alert('加载工程文件失败: ' + e.message);
  } finally {
    dom.loadingOverlay.classList.add('hidden');
  }
}

// ============================================================
// 工程模式渲染 (v3 自包含或已打开工程)
// ============================================================
async function _renderProjectMode(result, file) {
  dom.loadingOverlay.classList.remove('hidden');
  dom.loadingText.textContent = '还原工程场景...';

  const { AppNode } = await import('../pipeline/shape-bridge.js');
  const { parseStepBytes } = await import('../pipeline/wasm-parser.js');
  const { parseAssemblyToAppNode, buildAssemblyAppNodes } = await import('../ocaf/assembly-adapter.js');

  // v3 自包含模式优先: 用 standaloneAssembliesCache 构建场景
  // (即使已打开工程, 也用 .occf 内嵌的装配体 STEP 而非当前工程)
  if (cs.standaloneAssembliesCache) {
    const cur = projectModel.getCurrentProject();
    let projectName;
    if (cur) {
      // 有打开工程 → 询问用户: 覆盖 or 新建
      const choice = await showLoadProjectChoice(cur.name);
      if (!choice) { dom.loadingOverlay.classList.add('hidden'); return; }
      projectModel.closeProject(cur.id);
      projectName = (choice.mode === 'overwrite') ? cur.name : choice.name;
    } else {
      // 无工程打开 — 用文件名
      projectName = (file?.name || 'imported-project').replace(/\.occf$/i, '');
    }
    {
      // 保存缓存数据 (Map → Array 以便存入 proj 并随工程持久化)
      const savedClassifyCache = cs.partClassifyCache
        ? [...cs.partClassifyCache.entries()].map(([nodeId, info]) => ({
            nodeId, type: info.type, thick: info.thick || 0, width: info.width || 0, msg: info.msg || '',
          }))
        : null;
      const savedUnfoldFeaturesCache = cs.unfoldFeaturesCache
        ? [...cs.unfoldFeaturesCache.entries()].map(([nodeId, feat]) => ({ nodeId, feat }))
        : null;
      const savedUnfoldedStepCache = cs.unfoldedStepCache
        ? [...cs.unfoldedStepCache.entries()].map(([nodeId, stepBytes]) => ({ nodeId, stepBytes }))
        : null;
      const savedStandaloneAssemblies = cs.standaloneAssembliesCache;

      // 临时禁用 onProjectOpened 回调, 避免空工程时渲染空场景
      const savedOnOpened = projectModel.events.onProjectOpened;
      projectModel.events.onProjectOpened = null;

      let proj = null;
      try {
        proj = await projectModel.createProject(projectName);
        // 直接操作 doc 批量添加装配体, 绕过 addAssembly 的事件回调
        // (逐个 addAssembly 会触发 onAssemblyAdded → renderProjectScene, 导致 O(N²) 解析)
        for (const asm of savedStandaloneAssemblies.assemblies) {
          proj.doc.addAssemblyFromStep(asm.stepBytes, asm.name);
        }
        // 一次性构建所有装配体的 AppNode 树并填充 proj.assemblies
        const { buildAssemblyAppNodes } = await import('../ocaf/assembly-adapter.js');
        const built = buildAssemblyAppNodes(proj.doc);
        for (const b of built) proj.assemblies.set(b.tag, b);
        proj.dirty = true;
        // 设置分类/展开缓存到 proj (Array 格式, 随工程持久化到 IndexedDB)
        proj.classifyCache = savedClassifyCache;
        proj.unfoldFeaturesCache = savedUnfoldFeaturesCache;
        proj.unfoldedStepCache = savedUnfoldedStepCache;
      } catch (e) {
        console.error('[loadClassificationFile] 自动创建工程失败, 回退到独立渲染:', e);
        if (proj) { try { projectModel.closeProject(proj.id); } catch (_) {} }
        proj = null;
      } finally {
        // 恢复回调
        projectModel.events.onProjectOpened = savedOnOpened;
      }

      // 一次性渲染 (此时 assemblies 已填充, renderProjectScene 会从 proj 恢复 cs 缓存为 Map)
      if (proj) {
        const { renderProjectScene } = await import('../tool/project.js');
        renderProjectScene(proj, { keepClassify: true });
      }
      if (proj) {
        // 工程已创建并渲染完成 — 自动保存到 IndexedDB
        const { autoSaveCurrentProject } = await import('../tool/project.js');
        await autoSaveCurrentProject();
        const { refreshExplorer } = await import('../tool/explorer.js');
        await refreshExplorer();
        dom.loadingOverlay.classList.add('hidden');
        const featCount = cs.unfoldFeaturesCache?.size || 0;
        dom.status.textContent = `✓ v3 加载完成 (已创建工程: ${proj.name}) — 已恢复 ${featCount} 个展开结果 (已自动保存)`;
        dom.status.style.color = '#10b981';
        showSaveButton();
        showBatchUnfoldIfApplicable();
        dom.classifyBtn.disabled = !unfoldState.unfolderReady;
        return;
      }
      // 创建失败则回退到独立渲染
    }
    // 独立渲染 (已有工程或创建失败时)
    const assemblies = [];
    for (const asm of cs.standaloneAssembliesCache.assemblies) {
      // 直接传字节流给 parseAssemblyToAppNode, 它内部会调用 parseFile
      const appNode = parseAssemblyToAppNode(asm.stepBytes, asm.name);
      if (appNode) assemblies.push({ name: asm.name, appNodeRoot: appNode });
    }
    if (assemblies.length === 0) {
      dom.loadingOverlay.classList.add('hidden');
      alert('装配体解析失败'); return;
    }

    const { meshAppNodeTree } = await import('../pipeline/brep-mesher.js');
    const { buildThreeSceneTree, resetColorIndex } = await import('../pipeline/three-builder.js');
    const { createRenderer, fitCameraToModel } = await import('../pipeline/scene-renderer.js');
    const { registerAppNodeTree, resetNodeIdSeq } = await import('../pipeline/shape-bridge.js');

    resetColorIndex();
    resetNodeIdSeq();

    const virtualRoot = new AppNode({
      name: 'Standalone Project',
      shape: null,
      materialId: null,
      nodeId: 'proj_standalone',
      children: assemblies.map(a => a.appNodeRoot),
    });
    for (const asm of assemblies) registerAppNodeTree(asm.appNodeRoot);
    registerAppNodeTree(virtualRoot);

    const meshRoot = meshAppNodeTree(virtualRoot);
    const stats = { meshCount: 0, faceCount: 0, edgeCount: 0 };
    const threeRoot = buildThreeSceneTree(meshRoot, () => null, stats);

    if (s.currentModel) s.rendererCtx.scene.remove(s.currentModel);
    s.currentModel = threeRoot;
    s.rendererCtx.scene.add(threeRoot);
    fitCameraToModel(s.rendererCtx.camera, s.rendererCtx.orbitState, threeRoot);

    cs.originalMeshRoot = meshRoot;
    clearSelection();
    buildTreeUI(meshRoot, { isProject: true });
    buildNodeIdMap(threeRoot);
  } else if (projectModel.getCurrentProject()) {
    // 已打开工程且无 standalone cache — 直接渲染当前工程
    // (保留 .occf 中已恢复的分类/展开缓存)
    const proj = projectModel.getCurrentProject();
    const { renderProjectScene } = await import('../tool/project.js');
    renderProjectScene(proj, { keepClassify: true });
  } else {
    dom.loadingOverlay.classList.add('hidden');
    alert('无可渲染数据 (既无 standalone 装配体, 也无打开的工程)');
    return;
  }

  dom.loadingOverlay.classList.add('hidden');
  const featCount = cs.unfoldFeaturesCache?.size || 0;
  dom.status.textContent = `✓ v3 加载完成 (工程模式) — 已恢复 ${featCount} 个展开结果 (无需重新展平)`;
  dom.status.style.color = '#10b981';

  showSaveButton();
  showBatchUnfoldIfApplicable();
  dom.classifyBtn.disabled = !unfoldState.unfolderReady;
}

// ============================================================
// 单 STEP 模式渲染
// ============================================================
async function _renderSingleStepMode(result) {
  dom.loadingOverlay.classList.remove('hidden');
  dom.loadingText.textContent = '解析 STEP...';

  const { parseStepBytes } = await import('../pipeline/wasm-parser.js');
  const wasm = getWasm();
  const stepResult = await parseStepBytes(cs.originalStepBytes);
  if (!stepResult) { alert('STEP 解析失败'); dom.loadingOverlay.classList.add('hidden'); return; }

  const { AppNode, convertShapeNodeTree, registerAppNodeTree, resetNodeIdSeq } = await import('../pipeline/shape-bridge.js');
  const { meshAppNodeTree } = await import('../pipeline/brep-mesher.js');
  const { buildThreeSceneTree, resetColorIndex } = await import('../pipeline/three-builder.js');
  const { fitCameraToModel } = await import('../pipeline/scene-renderer.js');

  resetColorIndex();
  resetNodeIdSeq();
  const root = convertShapeNodeTree(stepResult.shapeNode, stepResult.rootName || 'root', true);
  registerAppNodeTree(root);
  const meshRoot = meshAppNodeTree(root);
  const stats = { meshCount: 0, faceCount: 0, edgeCount: 0 };
  const threeRoot = buildThreeSceneTree(meshRoot, () => null, stats);

  if (s.currentModel) s.rendererCtx.scene.remove(s.currentModel);
  s.currentModel = threeRoot;
  s.rendererCtx.scene.add(threeRoot);
  fitCameraToModel(s.rendererCtx.camera, s.rendererCtx.orbitState, threeRoot);

  cs.originalMeshRoot = meshRoot;
  clearSelection();
  buildTreeUI(meshRoot);
  buildNodeIdMap(threeRoot);

  dom.loadingOverlay.classList.add('hidden');
  const featCount = cs.unfoldFeaturesCache?.size || 0;
  dom.status.textContent = `✓ 加载完成 — ${featCount} 个展开结果`;
  dom.status.style.color = '#10b981';

  showSaveButton();
  showBatchUnfoldIfApplicable();
  dom.classifyBtn.disabled = !unfoldState.unfolderReady;
}

// .occf 文件加载
dom.loadClassifyInput.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (file) {
    await loadClassificationFile(file);
  }
  dom.loadClassifyInput.value = '';
});

dom.pmLoadLocal.addEventListener('click', () => {
  dom.loadClassifyInput.click();
});
