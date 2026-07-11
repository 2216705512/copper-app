// ============================================================
// tree.js — 模型树渲染 + nodeId 映射 + 高亮 + 属性面板 + 点击拾取
// ============================================================
import * as THREE from 'three';
import { state, HIGHLIGHT_EMISSIVE, HIGHLIGHT_EMISSIVE_I, classifyState, compareState } from '../app/state.js';
import { dom } from '../app/dom.js';
import { getAppNodeByNodeId, getMaterial, getAllMaterials } from '../pipeline/shape-bridge.js';
import { focusOnObject } from '../pipeline/scene-renderer.js';
// 循环依赖: project.js 导入 buildTreeUI, tree.js 导入 assemblyVisible — ES Module live binding 可处理
import { assemblyVisible, toggleAssemblyVisible } from '../tool/project.js';
import { isMeasuring, handleMeasureClick } from '../tool/measure.js';
import { openAssemblyTab, ensureTabForPart } from './asm-tabs.js';

const { state: S } = { state };
const s = state;
const cs = classifyState;

// 制造类型 -> 中文名
const TYPE_NAMES = { 0: '条料加工', 1: '切割加工', 2: '切后折弯', '-1': '解析失败' };

// ============================================================
// 模型树宽度拖拽 (localStorage 持久化)
// ============================================================
(function initTreeResizer() {
    const resizer = document.getElementById('treeResizer');
    const panel = document.querySelector('.tree-panel');
    const asmTabs = document.getElementById('asmTabs');
    if (!resizer || !panel) return;

    // 同步 asm-tabs 的 left 位置 (紧跟 tree-panel 右侧 + 10px 间距)
    function syncAsmTabsLeft(width) {
        if (asmTabs) asmTabs.style.left = (width + 10) + 'px';
    }

    // 恢复上次宽度
    const savedW = localStorage.getItem('treePanelWidth');
    if (savedW) {
        panel.style.width = savedW + 'px';
        syncAsmTabsLeft(parseInt(savedW, 10));
    }

    let dragging = false;
    resizer.addEventListener('mousedown', (e) => {
        e.preventDefault();
        dragging = true;
        resizer.classList.add('dragging');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
    });
    document.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        const w = Math.max(180, Math.min(600, e.clientX));
        panel.style.width = w + 'px';
        syncAsmTabsLeft(w);
    });
    document.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        resizer.classList.remove('dragging');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        const w = parseInt(panel.style.width.replace('px', ''), 10);
        localStorage.setItem('treePanelWidth', w);
        syncAsmTabsLeft(w);
    });
})();

// ============================================================
// 模型树构建
// ============================================================
export function buildTreeUI(meshNode, options = {}) {
  const treeContent = dom.treeContent;
  const rootUl = document.createElement('ul');
  treeContent.innerHTML = '';
  treeContent.appendChild(rootUl);

  function appendNode(parentUl, node, depth = 0) {
    const li = document.createElement('li');
    li.setAttribute('data-node-id', node.nodeId);

    const hasChildren = node.children && node.children.length > 0;
    const hasMesh = node.meshData && node.meshData.faces;
    const isSummary = node.isSummary === true;

    // 小结节点: 点击 → 在属性面板显示小结信息
    if (isSummary) {
      const summarySpan = document.createElement('span');
      summarySpan.className = 'tree-name summary';
      summarySpan.textContent = node.name || '';
      summarySpan.title = '点击在右侧面板查看小结详情';
      summarySpan.style.cursor = 'pointer';
      summarySpan.onclick = () => renderSummaryPanel(node.summaryInfo, node.name);
      li.appendChild(summarySpan);
      parentUl.appendChild(li);
      return;
    }

    // 桶节点 (条料加工分类): 点击 -> 显示桶属性面板 (含套数输入)
    if (node.isBucket) {
      // 折叠箭头
      if (hasChildren) {
        const toggle = document.createElement('span');
        toggle.className = 'tree-toggle';
        toggle.textContent = '▼';
        toggle.onclick = (ev) => {
          ev.stopPropagation();
          const childUl = li.querySelector(':scope > ul');
          if (childUl) {
            const hidden = childUl.style.display === 'none';
            childUl.style.display = hidden ? '' : 'none';
            toggle.textContent = hidden ? '▼' : '▶';
            toggle.className = hidden ? 'tree-toggle' : 'tree-toggle collapsed';
          }
        };
        li.appendChild(toggle);
      }
      const bucketSpan = document.createElement('span');
      bucketSpan.className = 'tree-name bucket';
      bucketSpan.textContent = node.name || '';
      bucketSpan.title = '点击查看规格详情';
      bucketSpan.style.cursor = 'pointer';
      bucketSpan.onclick = () => renderBucketPanel(node);
      li.appendChild(bucketSpan);
      // 子节点 (零件 + 小结)
      if (hasChildren) {
        const childUl = document.createElement('ul');
        for (const child of node.children) {
          appendNode(childUl, child, depth + 1);
        }
        li.appendChild(childUl);
      }
      parentUl.appendChild(li);
      s.nodeIdToTreeItem.set(node.nodeId, li);
      return;
    }

    // 条料加工分组节点: 点击 -> 显示套数设置面板
    if (node.isTypeGroup) {
      // 折叠箭头
      if (hasChildren) {
        const toggle = document.createElement('span');
        toggle.className = 'tree-toggle';
        toggle.textContent = '▼';
        toggle.onclick = (ev) => {
          ev.stopPropagation();
          const childUl = li.querySelector(':scope > ul');
          if (childUl) {
            const hidden = childUl.style.display === 'none';
            childUl.style.display = hidden ? '' : 'none';
            toggle.textContent = hidden ? '▼' : '▶';
            toggle.className = hidden ? 'tree-toggle' : 'tree-toggle collapsed';
          }
        };
        li.appendChild(toggle);
      }
      const grpSpan = document.createElement('span');
      grpSpan.className = 'tree-name assembly';
      grpSpan.textContent = node.name || '';
      grpSpan.title = '点击设置套数';
      grpSpan.style.cursor = 'pointer';
      grpSpan.onclick = () => renderTypeGroupPanel(node);
      li.appendChild(grpSpan);
      // 子节点 (各规格桶)
      if (hasChildren) {
        const childUl = document.createElement('ul');
        for (const child of node.children) {
          appendNode(childUl, child, depth + 1);
        }
        li.appendChild(childUl);
      }
      parentUl.appendChild(li);
      s.nodeIdToTreeItem.set(node.nodeId, li);
      return;
    }

    // 材料节点: 点击 -> 显示材料选择面板
    if (node.isMaterial) {
      const matSpan = document.createElement('span');
      matSpan.className = 'tree-name material';
      matSpan.textContent = node.name || '';
      matSpan.title = '点击在右侧面板选择材料';
      matSpan.style.cursor = 'pointer';
      matSpan.onclick = () => renderMaterialPanel(node);
      li.appendChild(matSpan);
      parentUl.appendChild(li);
      s.nodeIdToTreeItem.set(node.nodeId, li);
      return;
    }

    if (hasChildren) {
      const toggle = document.createElement('span');
      toggle.className = 'tree-toggle';
      toggle.textContent = '▼';
      toggle.onclick = (ev) => {
        ev.stopPropagation();
        const childUl = li.querySelector(':scope > ul');
        if (childUl) {
          const hidden = childUl.style.display === 'none';
          childUl.style.display = hidden ? '' : 'none';
          toggle.textContent = hidden ? '▼' : '▶';
          toggle.className = hidden ? 'tree-toggle' : 'tree-toggle collapsed';
        }
      };
      li.appendChild(toggle);
    }

    // ★ 工程模式: 第1层节点 = 装配体, 点击名称 → 创建/切换分页标签
    const nameSpan = document.createElement('span');
    nameSpan.className = 'tree-name ' + (hasMesh ? 'part' : 'assembly');
    nameSpan.textContent = node.name || '(unnamed)';
    if (options.isProject && depth === 1) {
      nameSpan.title = '点击在分页中单独显示该装配体';
      nameSpan.onclick = () => openAssemblyTab(node.nodeId, node.name);
    } else {
      nameSpan.onclick = () => selectByNodeId(node.nodeId);
    }
    // ★ 展开失败的零件: 红色醒目标注
    if (hasMesh && node.nodeId && cs.unfoldFailedNodes && cs.unfoldFailedNodes.has(node.nodeId)) {
      nameSpan.classList.add('unfold-failed');
      nameSpan.title = '展开失败 — 几何不符合算法要求 (chain distance faces not parallel)';
    }
    li.appendChild(nameSpan);

    // 分类徽章已移除 — 类型/厚度/尺寸信息统一在零件属性面板"制造分类"区域显示
    if (hasChildren) {
      const childUl = document.createElement('ul');
      for (const child of node.children) {
        appendNode(childUl, child, depth + 1);
      }
      li.appendChild(childUl);
    }

    parentUl.appendChild(li);
    s.nodeIdToTreeItem.set(node.nodeId, li);
  }

  appendNode(rootUl, meshNode);
}

// ============================================================
// 构建 3D Object3D → nodeId 映射
// ============================================================
export function buildNodeIdMap(threeRoot) {
  threeRoot.traverse((obj) => {
    if (obj.userData && obj.userData.nodeId) {
      if (obj.isGroup || obj === threeRoot) {
        s.nodeIdToGroup.set(obj.userData.nodeId, obj);
      } else if (obj.isMesh) {
        let parent = obj.parent;
        while (parent && !(parent.userData && parent.userData.nodeId && parent.isGroup)) {
          parent = parent.parent;
        }
        if (parent && parent.userData.nodeId) {
          s.nodeIdToGroup.set(obj.userData.nodeId, parent);
        }
      }
    }
    if (obj.isGroup && obj.userData && obj.userData.nodeId) {
      s.nodeIdToGroup.set(obj.userData.nodeId, obj);
    }
  });
}

// ============================================================
// 高亮操作
// ============================================================
export function highlightGroup(group) {
  group.traverse((child) => {
    if (child.isMesh && child.material) {
      if (!child.userData._origEmissive) {
        child.userData._origEmissive = child.material.emissive ? child.material.emissive.getHex() : 0;
        child.userData._origEmissiveI = child.material.emissiveIntensity || 0;
      }
      child.material.emissive = new THREE.Color(HIGHLIGHT_EMISSIVE);
      child.material.emissiveIntensity = HIGHLIGHT_EMISSIVE_I;
    }
  });
}

export function unhighlightGroup(group) {
  group.traverse((child) => {
    if (child.isMesh && child.material && child.userData._origEmissive !== undefined) {
      child.material.emissive = new THREE.Color(child.userData._origEmissive);
      child.material.emissiveIntensity = child.userData._origEmissiveI;
    }
  });
}

// ============================================================
// 属性面板辅助
// ============================================================
function findMeshNode(nodeId) {
  if (!cs.originalMeshRoot) return null;
  let found = null;
  (function walk(n) {
    if (found) return;
    if (n.nodeId === nodeId) { found = n; return; }
    if (n.children) n.children.forEach(walk);
  })(cs.originalMeshRoot);
  return found;
}

function findParentName(nodeId) {
  if (!cs.originalMeshRoot) return null;
  let parentName = null;
  (function walk(n) {
    if (parentName !== null) return;
    if (n.children) {
      for (const c of n.children) {
        if (c.nodeId === nodeId) { parentName = n.name || '(根)'; return; }
      }
      n.children.forEach(walk);
    }
  })(cs.originalMeshRoot);
  return parentName;
}

function propRow(k, v) {
  const row = document.createElement('div');
  row.className = 'prop-row';
  const kk = document.createElement('span'); kk.className = 'k'; kk.textContent = k;
  const vv = document.createElement('span'); vv.className = 'v';
  if (typeof v === 'string') vv.textContent = v;
  else vv.appendChild(v);
  row.appendChild(kk); row.appendChild(vv);
  return row;
}

function propSection(title) {
  const sec = document.createElement('div');
  sec.className = 'prop-section';
  const t = document.createElement('div'); t.className = 'sec-title'; t.textContent = title;
  sec.appendChild(t);
  return sec;
}

/** 创建可折叠区域 (默认展开) */
function propCollapsibleSection(title) {
  const sec = document.createElement('div');
  sec.className = 'prop-section';
  const t = document.createElement('div');
  t.className = 'sec-title collapsible';
  t.textContent = title;
  const body = document.createElement('div');
  body.className = 'collapse-body';
  t.addEventListener('click', () => {
    t.classList.toggle('collapsed');
    body.classList.toggle('hidden');
  });
  sec.appendChild(t);
  sec.appendChild(body);
  return { sec, body };
}

// ============================================================
// 渲染选中零件的属性面板
// ============================================================
export function renderPropertyPanel(nodeId) {
  dom.propTitle.textContent = '零件属性';
  dom.propContent.innerHTML = '';

  const appNode = getAppNodeByNodeId(nodeId);
  const group = s.nodeIdToGroup.get(nodeId);
  const isPart = appNode && appNode.hasShape();

  // 基本信息
  const sec1 = propSection('基本信息');
  sec1.appendChild(propRow('名称', appNode?.name || '(未命名)'));
  sec1.appendChild(propRow('节点 ID', nodeId));

  const typeTag = document.createElement('span');
  typeTag.className = 'prop-tag ' + (isPart ? 'part' : 'assembly');
  typeTag.textContent = isPart ? '● 零件' : '▸ 装配体/分组';
  sec1.appendChild(propRow('类型', typeTag));

  if (appNode?.materialId) {
    const mat = getMaterial(appNode.materialId);
    if (mat) {
      const swatchWrap = document.createElement('span');
      const sw = document.createElement('span');
      sw.className = 'prop-swatch';
      sw.style.background = mat.color;
      swatchWrap.appendChild(sw);
      swatchWrap.appendChild(document.createTextNode(mat.color));
      sec1.appendChild(propRow('材质', swatchWrap));
    }
  }

  const parentName = findParentName(nodeId);
  if (parentName) sec1.appendChild(propRow('所属装配', parentName));
  dom.propContent.appendChild(sec1);

  // 包围盒尺寸
  if (group) {
    const box = new THREE.Box3().setFromObject(group);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const dims = [size.x, size.y, size.z].map(d => d.toFixed(1)).sort((a, b) => b - a);
    const sec2 = propSection('包围盒尺寸 (mm)');
    sec2.appendChild(propRow('长 × 宽 × 高', `${dims[0]} × ${dims[1]} × ${dims[2]}`));
    sec2.appendChild(propRow('中心坐标',
      `(${center.x.toFixed(1)}, ${center.y.toFixed(1)}, ${center.z.toFixed(1)})`));
    dom.propContent.appendChild(sec2);
  }

  // 制造分类
  if (isPart) {
    const sec3 = propSection('制造分类');
    const info = cs.partClassifyCache?.get(nodeId);
    if (info) {
      sec3.appendChild(propRow('加工方式', TYPE_NAMES[info.type] || `未知(${info.type})`));
      if (info.type === 0 && info.thick > 0 && info.width > 0) {
        sec3.appendChild(propRow('厚 × 宽', `${info.thick.toFixed(2)} × ${info.width.toFixed(1)}`));
      } else if (info.type === -1 && info.msg) {
        const msgEl = document.createElement('span');
        msgEl.style.color = '#ef4444';
        msgEl.textContent = info.msg.slice(0, 30);
        sec3.appendChild(propRow('原因', msgEl));
      }
    } else {
      const hint = document.createElement('span');
      hint.style.color = '#9ca3af';
      hint.textContent = '未计算 (点工具栏"CAM视图")';
      sec3.appendChild(propRow('加工方式', hint));
    }
    dom.propContent.appendChild(sec3);
  }

  // 展开制造特征
  if (isPart && cs.unfoldFeaturesCache) {
    const feat = cs.unfoldFeaturesCache.get(nodeId);
    if (feat) {
      const { sec: secFeat, body: featBody } = propCollapsibleSection('制造特征 (展开结果)');
      featBody.appendChild(propRow('展长 × 展宽 × 厚',
        `${feat.length?.toFixed(1) ?? '?'} × ${feat.width?.toFixed(1) ?? '?'} × ${feat.thick?.toFixed(2) ?? '?'}`));

      if (feat.vecBend?.length > 0) {
        const bendTable = document.createElement('table');
        bendTable.className = 'prop-table';
        bendTable.innerHTML = '<thead><tr><td>#</td><td>类型</td><td>角度°</td><td>X</td></tr></thead>';
        const tbody = document.createElement('tbody');
        const BEND_TYPE_NAMES = { flat: '平面', vertical: '垂直', twist: '扭转' };
        feat.vecBend.forEach((b, i) => {
          const tr = document.createElement('tr');
          tr.innerHTML = `<td>${i + 1}</td><td>${BEND_TYPE_NAMES[b.type] || b.type}</td><td>${b.angle?.toFixed(1)}</td><td>${b.x?.toFixed(1)}</td>`;
          tbody.appendChild(tr);
        });
        bendTable.appendChild(tbody);
        featBody.appendChild(propRow(`折弯 (${feat.vecBend.length})`, bendTable));
      } else {
        featBody.appendChild(propRow('折弯', '无'));
      }

      if (feat.vecHole?.length > 0) {
        const holeTable = document.createElement('table');
        holeTable.className = 'prop-table';
        const HOLE_TYPE_NAMES = { CircleType: '圆孔', WaistShapeType: '腰形', PolygonType: '多边形', PolygonSlotType: '多边形槽' };
        holeTable.innerHTML = '<thead><tr><td>#</td><td>类型</td><td>D</td><td>L</td><td>(X,Y)</td><td>角°</td></tr></thead>';
        const tbody = document.createElement('tbody');
        feat.vecHole.forEach((h, i) => {
          const tr = document.createElement('tr');
          tr.innerHTML = `<td>${i + 1}</td><td>${HOLE_TYPE_NAMES[h.type] || h.type}</td>`
            + `<td>${h.diameter?.toFixed(1) ?? '-'}</td><td>${h.length?.toFixed(1) ?? '-'}</td>`
            + `<td>${h.x?.toFixed(1)},${h.y?.toFixed(1)}</td><td>${h.angle?.toFixed(1) ?? 0}</td>`;
          tbody.appendChild(tr);
        });
        holeTable.appendChild(tbody);
        featBody.appendChild(propRow(`孔 (${feat.vecHole.length})`, holeTable));
      } else {
        featBody.appendChild(propRow('孔', '无'));
      }

      if (feat.vecChamfer?.length > 0) {
        const chamTable = document.createElement('table');
        chamTable.className = 'prop-table';
        const CORNER_NAMES = { BOTTOM_LEFT: '左下', BOTTOM_RIGHT: '右下', TOP_RIGHT: '右上', TOP_LEFT: '左上' };
        chamTable.innerHTML = '<thead><tr><td>#</td><td>类型</td><td>尺寸</td><td>位置</td></tr></thead>';
        const tbody = document.createElement('tbody');
        feat.vecChamfer.forEach((c, i) => {
          const tr = document.createElement('tr');
          tr.innerHTML = `<td>${i + 1}</td><td>${c.isFillet ? '圆角' : '倒角'}</td><td>${c.dim?.toFixed(2)}</td><td>${CORNER_NAMES[c.locate] || c.locate}</td>`;
          tbody.appendChild(tr);
        });
        chamTable.appendChild(tbody);
        featBody.appendChild(propRow(`倒角 (${feat.vecChamfer.length})`, chamTable));
      } else {
        featBody.appendChild(propRow('倒角', '无'));
      }

      // 展开对比按钮 (始终可见，放在折叠体外面)
      if (cs.unfoldedStepCache?.has(nodeId) && feat.vecHole?.length > 0) {
        const cmpBtn = document.createElement('button');
        cmpBtn.className = 'prop-action-btn';
        cmpBtn.textContent = '🔍 展开对比';
        cmpBtn.style.cssText = 'width:100%;margin-top:8px;padding:6px;background:#6366f1;color:#fff;border:1px solid #6366f1;border-radius:4px;cursor:pointer;font-size:12px;';
        cmpBtn.addEventListener('mouseenter', () => { cmpBtn.style.background = '#4f46e5'; });
        cmpBtn.addEventListener('mouseleave', () => { cmpBtn.style.background = '#6366f1'; });
        cmpBtn.addEventListener('click', () => {
          import('../engine/compare.js').then(m => m.enterComparisonMode(nodeId));
        });
        secFeat.appendChild(cmpBtn);
      }

      dom.propContent.appendChild(secFeat);
    }
  }

  // 网格统计
  if (isPart) {
    const meshNode = findMeshNode(nodeId);
    const faces = meshNode?.meshData?.faces?.triangleCount || 0;
    const edges = meshNode?.meshData?.edges?.lineSegmentCount || 0;
    const sec4 = propSection('网格统计');
    sec4.appendChild(propRow('三角面数', faces.toLocaleString()));
    sec4.appendChild(propRow('边线段数', edges.toLocaleString()));
    dom.propContent.appendChild(sec4);
  }
}

// ============================================================
// 渲染模型总览
// ============================================================
export function renderModelOverview() {
  dom.propTitle.textContent = '模型总览';
  dom.propContent.innerHTML = '';

  if (!cs.originalMeshRoot) {
    const hint = document.createElement('div');
    hint.className = 'prop-hint';
    hint.textContent = '加载模型后显示总览';
    dom.propContent.appendChild(hint);
    return;
  }

  let partCount = 0, asmCount = 0, totalFaces = 0;
  (function walk(n) {
    const hasMesh = n.meshData && n.meshData.faces;
    if (hasMesh) {
      partCount++;
      totalFaces += n.meshData.faces.triangleCount;
    } else if (n.children && n.children.length > 0) {
      asmCount++;
    }
    if (n.children) n.children.forEach(walk);
  })(cs.originalMeshRoot);

  const sec = propSection('模型统计');
  sec.appendChild(propRow('总零件数', partCount.toLocaleString()));
  sec.appendChild(propRow('装配体数', asmCount.toLocaleString()));
  sec.appendChild(propRow('三角面数', totalFaces.toLocaleString()));
  sec.appendChild(propRow('材质种类', getAllMaterials().length.toLocaleString()));
  dom.propContent.appendChild(sec);

  const hint = document.createElement('div');
  hint.className = 'prop-hint';
  hint.textContent = '选中零件查看详细属性';
  dom.propContent.appendChild(hint);
}

/** 渲染总重小结面板 */
function _renderWeightSummaryPanel(info) {
  dom.propTitle.textContent = '条料加工总重';
  dom.propContent.innerHTML = '';

  // 取消当前选中高亮
  if (s.selectedNodeId) {
    const prevGroup = s.nodeIdToGroup.get(s.selectedNodeId);
    if (prevGroup) unhighlightGroup(prevGroup);
    const prevItem = s.nodeIdToTreeItem.get(s.selectedNodeId);
    if (prevItem) prevItem.querySelector('.tree-name')?.classList.remove('selected');
    s.selectedNodeId = null;
  }

  // 材料
  const sec1 = propSection('材料');
  sec1.appendChild(propRow('材料名称', `${info.material} (${info.materialGrade})`));
  sec1.appendChild(propRow('密度', `${info.density} g/cm³`));
  dom.propContent.appendChild(sec1);

  // 体积与重量
  const sec2 = propSection('体积与重量');
  const volumeCm3 = info.totalVolume / 1000;
  sec2.appendChild(propRow('零件总数', `${info.partCount} 件`));
  sec2.appendChild(propRow('单套体积', `${volumeCm3.toFixed(2)} cm³ (${info.totalVolume.toFixed(0)} mm³)`));
  if (info.sets > 1) {
    const totalVol = info.totalVolume * info.sets;
    sec2.appendChild(propRow('总体积', `${(totalVol / 1000).toFixed(2)} cm³ (${totalVol.toFixed(0)} mm³)`));
    sec2.appendChild(propRow('套数', `${info.sets} 套`));
  }
  sec2.appendChild(propRow('总重量', `${info.totalWeight.toFixed(2)} g (${(info.totalWeight / 1000).toFixed(3)} kg)`));
  dom.propContent.appendChild(sec2);

  // 计算公式
  const sec3 = propSection('计算公式');
  sec3.appendChild(propRow('公式', '总重量 = 总体积 × 密度 × 套数'));
  sec3.appendChild(propRow('代入', `${volumeCm3.toFixed(2)} cm³ × ${info.density} × ${info.sets} = ${info.totalWeight.toFixed(2)} g`));
  dom.propContent.appendChild(sec3);
}

// ============================================================
// 渲染分类桶小结面板
// ============================================================
export function renderSummaryPanel(info, title) {
  // 总重小结面板
  if (info && info.isWeightSummary) {
    return _renderWeightSummaryPanel(info);
  }

  dom.propTitle.textContent = '规格小结';
  dom.propContent.innerHTML = '';

  if (!info) {
    const hint = document.createElement('div');
    hint.className = 'prop-hint';
    hint.textContent = '无小结信息';
    dom.propContent.appendChild(hint);
    return;
  }

  // 取消当前选中高亮
  if (s.selectedNodeId) {
    const prevGroup = s.nodeIdToGroup.get(s.selectedNodeId);
    if (prevGroup) unhighlightGroup(prevGroup);
    const prevItem = s.nodeIdToTreeItem.get(s.selectedNodeId);
    if (prevItem) prevItem.querySelector('.tree-name')?.classList.remove('selected');
    s.selectedNodeId = null;
  }

  // 概览信息
  const sec1 = propSection('规格概览');
  sec1.appendChild(propRow('宽度', `${info.width.toFixed(1)} mm`));
  sec1.appendChild(propRow('厚度', `${info.thick.toFixed(2)} mm`));
  sec1.appendChild(propRow('件数', `${info.totalCount || info.count}`));
  if (info.sets && info.sets > 1) {
    sec1.appendChild(propRow('套数', `${info.sets} 套 (单套 ${info.count} 件)`));
  }
  dom.propContent.appendChild(sec1);

  // 原材料截面 (宽×厚 = 铜排横截面, 影响载流量)
  const unitArea = info.width * info.thick;
  const totalCount = info.totalCount || info.count;
  const sec2 = propSection('原材料截面');
  sec2.appendChild(propRow('单件截面', `${unitArea.toFixed(2)} mm²`));
  dom.propContent.appendChild(sec2);

  // 零件清单
  const sec3 = propSection('零件清单');
  if (info.partNames && info.partNames.length > 0) {
    const list = document.createElement('div');
    list.className = 'summary-part-list';
    info.partNames.forEach((name, i) => {
      const item = document.createElement('div');
      item.className = 'summary-part-item';
      item.textContent = `${i + 1}. ${name}`;
      list.appendChild(item);
    });
    sec3.appendChild(propRow('包含零件', list));
  } else {
    sec3.appendChild(propRow('包含零件', '无'));
  }
  dom.propContent.appendChild(sec3);

  // 提示
  const hint = document.createElement('div');
  hint.className = 'prop-hint';
  hint.textContent = '点击零件查看详细属性';
  dom.propContent.appendChild(hint);
}

// ============================================================
// 桶节点属性面板 (规格详情, 不含套数)
// ============================================================
function renderBucketPanel(node) {
  const info = node.bucketInfo || {};
  dom.propTitle.textContent = '规格桶属性';
  dom.propContent.innerHTML = '';

  // 取消当前选中高亮
  if (s.selectedNodeId) {
    const prevGroup = s.nodeIdToGroup.get(s.selectedNodeId);
    if (prevGroup) unhighlightGroup(prevGroup);
    const prevItem = s.nodeIdToTreeItem.get(s.selectedNodeId);
    if (prevItem) prevItem.querySelector('.tree-name')?.classList.remove('selected');
    s.selectedNodeId = null;
  }

  // 概览信息
  const sec1 = propSection('规格概览');
  sec1.appendChild(propRow('宽度', `${(info.width || 0).toFixed(1)} mm`));
  sec1.appendChild(propRow('厚度', `${(info.thick || 0).toFixed(2)} mm`));
  sec1.appendChild(propRow('件数', `${info.partCount || 0}`));
  dom.propContent.appendChild(sec1);

  // 原材料截面
  const unitArea = (info.width || 0) * (info.thick || 0);
  const sec3 = propSection('原材料截面');
  sec3.appendChild(propRow('单件截面', `${unitArea.toFixed(2)} mm²`));
  dom.propContent.appendChild(sec3);

  // 提示
  const hint = document.createElement('div');
  hint.className = 'prop-hint';
  hint.textContent = '套数请在"条料加工"节点设置';
  dom.propContent.appendChild(hint);
}

// ============================================================
// 条料加工分组属性面板 (含套数输入, 影响所有规格)
// ============================================================
function renderTypeGroupPanel(node) {
  const info = node.groupInfo || {};
  dom.propTitle.textContent = '条料加工设置';
  dom.propContent.innerHTML = '';

  // 取消当前选中高亮
  if (s.selectedNodeId) {
    const prevGroup = s.nodeIdToGroup.get(s.selectedNodeId);
    if (prevGroup) unhighlightGroup(prevGroup);
    const prevItem = s.nodeIdToTreeItem.get(s.selectedNodeId);
    if (prevItem) prevItem.querySelector('.tree-name')?.classList.remove('selected');
    s.selectedNodeId = null;
  }

  // 概览信息
  const sec1 = propSection('概览');
  sec1.appendChild(propRow('加工类型', info.typeName || '条料加工'));
  sec1.appendChild(propRow('单套件数', `${info.partCount || 0}`));
  dom.propContent.appendChild(sec1);

  // 套数设置
  const sec2 = propSection('套数设置');
  const sets = info.sets || 1;
  const totalCount = (info.partCount || 0) * sets;

  // 套数输入行
  const inputRow = document.createElement('div');
  inputRow.className = 'prop-row';
  const label = document.createElement('span'); label.className = 'k'; label.textContent = '套数';
  const inputWrap = document.createElement('span'); inputWrap.className = 'v';
  const input = document.createElement('input');
  input.type = 'number';
  input.min = '1';
  input.max = '999';
  input.value = sets;
  input.style.cssText = 'width:60px; padding:2px 4px; font-size:12px; border:1px solid var(--border); border-radius:3px; background:var(--bg); color:var(--text);';
  inputWrap.appendChild(input);
  inputWrap.appendChild(document.createTextNode(' 套'));
  inputRow.appendChild(label);
  inputRow.appendChild(inputWrap);
  sec2.appendChild(inputRow);

  // 总件数显示
  const totalRow = propRow('总件数', `${totalCount} 件`);
  sec2.appendChild(totalRow);
  dom.propContent.appendChild(sec2);

  // 套数变化时更新
  input.addEventListener('change', () => {
    let v = parseInt(input.value, 10);
    if (isNaN(v) || v < 1) v = 1;
    if (v > 999) v = 999;
    input.value = v;

    // 更新 bucketSets
    cs.bucketSets = cs.bucketSets || new Map();
    cs.bucketSets.set(node.nodeId, v);

    // 更新总件数显示
    const newTotal = (info.partCount || 0) * v;
    totalRow.querySelector('.v').textContent = `${newTotal} 件`;

    // 更新分组节点名称
    const grpItem = s.nodeIdToTreeItem.get(node.nodeId);
    if (grpItem) {
      const span = grpItem.querySelector('.tree-name');
      if (span) {
        span.textContent = `${info.typeName || '条料加工'}  (${info.partCount}件${v > 1 ? ` ×${v}套 = ${newTotal}件` : ''})`;
      }
    }

    // 更新所有桶和小结
    _updateAllBuckets(node, v);
  });

  // 提示
  const hint = document.createElement('div');
  hint.className = 'prop-hint';
  hint.textContent = '套数影响所有规格桶和小结的件数';
  dom.propContent.appendChild(hint);
}

/** 套数变化后更新所有桶节点和小结节点 */
function _updateAllBuckets(groupNode, sets) {
  // 同步更新 groupInfo.sets, 保持数据一致
  if (groupNode.groupInfo) {
    groupNode.groupInfo.sets = sets;
  }
  const bucketIds = (groupNode.groupInfo && groupNode.groupInfo.bucketIds) || [];
  for (const bucketId of bucketIds) {
    const bucketItem = s.nodeIdToTreeItem.get(bucketId);
    if (!bucketItem) continue;
    // 从 DOM 读取当前桶名称中的 key
    const bucketSpan = bucketItem.querySelector('.tree-name');
    if (!bucketSpan) continue;
    const text = bucketSpan.textContent;
    // 解析 key (如 "宽×厚 40.0×5.00  (3件)")
    const keyMatch = text.match(/宽×厚\s+([\d.]+×[\d.]+)/);
    const countMatch = text.match(/\((\d+)件/);
    if (!keyMatch || !countMatch) continue;
    const key = keyMatch[1];
    const partCount = parseInt(countMatch[1], 10);
    const totalCount = partCount * sets;

    // 更新桶名称
    bucketSpan.textContent = `宽×厚 ${key}  (${partCount}件${sets > 1 ? ` ×${sets}套` : ''})`;

    // 更新小结 (桶的下一个兄弟或子节点中的 summary)
    const childUl = bucketItem.querySelector(':scope > ul');
    if (childUl) {
      const summaryLi = [...childUl.children].find(li => li.querySelector('.tree-name.summary'));
      if (summaryLi) {
        const summarySpan = summaryLi.querySelector('.tree-name');
        if (summarySpan) {
          summarySpan.textContent = `- 小结: 宽×厚 ${key}  共 ${totalCount} 件${sets > 1 ? ` (×${sets}套)` : ''} -`;
        }
      }
    }
  }

  // 更新总重小结节点
  const weightSummaryId = groupNode.groupInfo && groupNode.groupInfo.weightSummaryNodeId;
  if (weightSummaryId) {
    const wsItem = s.nodeIdToTreeItem.get(weightSummaryId);
    if (wsItem) {
      const wsSpan = wsItem.querySelector('.tree-name');
      if (wsSpan) {
        // 从 groupInfo 读取 classify.js 缓存的体积和密度
        const vol = (groupNode.groupInfo && groupNode.groupInfo.totalVolume) || 0;
        const density = (groupNode.groupInfo && groupNode.groupInfo.density) || 8.96;
        // 重新计算重量: volume(mm³) / 1000 * density * sets
        const weight = (vol / 1000) * density * sets;
        wsSpan.textContent = `- 总重: ${weight.toFixed(2)} g (${(weight / 1000).toFixed(3)} kg), 密度 ${density} g/cm³${sets > 1 ? ` ×${sets}套` : ''} -`;

        // 同步更新 meshNode 上的 summaryInfo, 以便点击面板显示最新值
        const wsNode = findMeshNode(weightSummaryId);
        if (wsNode && wsNode.summaryInfo) {
          wsNode.summaryInfo.sets = sets;
          wsNode.summaryInfo.totalWeight = weight;
          wsNode.summaryInfo.density = density;
        }
      }
    }
  }
}

/** 材料变化后更新所有条料加工分组的总重小结 */
function _updateAllWeightSummaries(density, materialName, materialGrade) {
  if (!cs.originalMeshRoot || !cs.originalMeshRoot.children) return;
  for (const child of cs.originalMeshRoot.children) {
    if (!child.isTypeGroup || !child.groupInfo) continue;
    const gi = child.groupInfo;
    const vol = gi.totalVolume || 0;
    const sets = gi.sets || 1;
    const weight = (vol / 1000) * density * sets;
    // 更新缓存的密度
    gi.density = density;
    // 更新总重小结节点的显示文本
    const wsItem = s.nodeIdToTreeItem.get(gi.weightSummaryNodeId);
    if (wsItem) {
      const wsSpan = wsItem.querySelector('.tree-name');
      if (wsSpan) {
        wsSpan.textContent = `- 总重: ${weight.toFixed(2)} g (${(weight / 1000).toFixed(3)} kg), 密度 ${density} g/cm³${sets > 1 ? ` ×${sets}套` : ''} -`;
      }
    }
    // 同步更新 meshNode 上的 summaryInfo
    const wsNode = findMeshNode(gi.weightSummaryNodeId);
    if (wsNode && wsNode.summaryInfo) {
      wsNode.summaryInfo.density = density;
      wsNode.summaryInfo.material = materialName;
      wsNode.summaryInfo.materialGrade = materialGrade;
      wsNode.summaryInfo.totalWeight = weight;
    }
  }
}

// ============================================================
// 常见铜材料列表
// ============================================================
const COPPER_MATERIALS = [
  { name: '紫铜',       grade: 'T2',    density: 8.96, conductivity: 100, note: '纯铜, 导电导热极佳' },
  { name: '紫铜',       grade: 'T3',    density: 8.89, conductivity: 98,  note: '纯铜, 杂质略高' },
  { name: '黄铜',       grade: 'H62',   density: 8.43, conductivity: 27,  note: '铜锌合金, 强度好' },
  { name: '黄铜',       grade: 'H68',   density: 8.50, conductivity: 28,  note: '铜锌合金, 塑性好' },
  { name: '黄铜',       grade: 'H70',   density: 8.53, conductivity: 29,  note: '铜锌合金, 弹壳铜' },
  { name: '青铜',       grade: 'QSn6.5-0.1', density: 8.65, conductivity: 18, note: '锡青铜, 弹性耐磨' },
  { name: '青铜',       grade: 'QAl9-4',     density: 7.50, conductivity: 15, note: '铝青铜, 高强度' },
  { name: '铍铜',       grade: 'QBe2',  density: 8.23, conductivity: 23,  note: '弹性极佳, 导电好' },
  { name: '铜铁合金',   grade: 'C19400', density: 8.78, conductivity: 65,  note: '引线框架材料' },
];

// ============================================================
// 材料节点属性面板
// ============================================================
function renderMaterialPanel(node) {
  dom.propTitle.textContent = '材料设置';
  dom.propContent.innerHTML = '';

  // 取消当前选中高亮
  if (s.selectedNodeId) {
    const prevGroup = s.nodeIdToGroup.get(s.selectedNodeId);
    if (prevGroup) unhighlightGroup(prevGroup);
    const prevItem = s.nodeIdToTreeItem.get(s.selectedNodeId);
    if (prevItem) prevItem.querySelector('.tree-name')?.classList.remove('selected');
    s.selectedNodeId = null;
  }

  // 当前材料信息
  const currentName = cs.material || '紫铜';
  const currentGrade = cs.materialGrade || 'T2';
  const sec1 = propSection('当前材料');
  sec1.appendChild(propRow('材料', `${currentName} (${currentGrade})`));
  dom.propContent.appendChild(sec1);

  // 材料选择列表
  const sec2 = propSection('常见铜材料 (点击选择)');
  const list = document.createElement('div');
  list.className = 'summary-part-list';

  COPPER_MATERIALS.forEach((mat, i) => {
    const item = document.createElement('div');
    item.className = 'summary-part-item';
    item.style.cursor = 'pointer';
    // 用 grade 判断选中 (同名材料有多个 grade)
    if (mat.grade === currentGrade) {
      item.style.background = 'var(--bg-selected)';
      item.style.color = 'var(--accent)';
      item.style.fontWeight = '500';
    }
    item.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <span><strong>${mat.name}</strong> <span style="color:var(--text-muted); font-size:11px;">${mat.grade}</span></span>
        <span style="color:var(--text-muted); font-size:10px;">${mat.conductivity}% IACS</span>
      </div>
      <div style="color:var(--text-muted); font-size:10px; margin-top:2px;">密度 ${mat.density} g/cm³ · ${mat.note}</div>
    `;
    item.onclick = () => {
      cs.material = mat.name;
      cs.materialGrade = mat.grade;
      // 更新树节点名称
      const matItem = s.nodeIdToTreeItem.get('classify_material');
      if (matItem) {
        const span = matItem.querySelector('.tree-name');
        if (span) span.textContent = `材料: ${mat.name} (${mat.grade})`;
      }
      // 更新所有条料加工分组的总重小结 (密度变化 -> 重新计算总重)
      _updateAllWeightSummaries(mat.density, mat.name, mat.grade);
      // 重新渲染面板
      renderMaterialPanel(node);
    };
    list.appendChild(item);
  });
  sec2.appendChild(propRow('可选材料', list));
  dom.propContent.appendChild(sec2);

  // 提示
  const hint = document.createElement('div');
  hint.className = 'prop-hint';
  hint.textContent = '选择材料后, 树节点自动更新';
  dom.propContent.appendChild(hint);
}

// ============================================================
// 分类视图: 移除/单独渲染零件
// ============================================================
export function _classifyRemoveSinglePart() {
  if (cs.classifyShownNodeId) {
    const grp = s.nodeIdToGroup.get(cs.classifyShownNodeId);
    if (grp && grp.parent === s.rendererCtx.scene) {
      s.rendererCtx.scene.remove(grp);
    }
    cs.classifyShownNodeId = null;
  }
}

function _classifyShowSinglePart(nodeId) {
  _classifyRemoveSinglePart();
  if (!cs.classifyFullModel) return;
  cs.classifyFullModel.visible = false;

  let target = null;
  cs.classifyFullModel.traverse((obj) => {
    if (!target && obj.isGroup && obj.userData && obj.userData.nodeId === nodeId) {
      target = obj;
    }
  });
  if (!target) return;

  const clone = target.clone(true);
  s.rendererCtx.scene.add(clone);
  s.nodeIdToGroup.set(nodeId, clone);
  cs.classifyShownNodeId = nodeId;
  focusOnObject(s.rendererCtx.camera, s.rendererCtx.orbitState, clone);
}

// ============================================================
// 选择操作（双向同步）
// ============================================================
export function selectByNodeId(nodeId) {
  // ① 恢复上一个高亮
  if (s.selectedNodeId && s.selectedNodeId !== nodeId) {
    const prevGroup = s.nodeIdToGroup.get(s.selectedNodeId);
    if (prevGroup) unhighlightGroup(prevGroup);
    const prevItem = s.nodeIdToTreeItem.get(s.selectedNodeId);
    if (prevItem) prevItem.querySelector('.tree-name').classList.remove('selected');
  }

  // ② 重复点击 → 取消
  if (s.selectedNodeId === nodeId) {
    const group = s.nodeIdToGroup.get(s.selectedNodeId);
    if (group) unhighlightGroup(group);
    const item = s.nodeIdToTreeItem.get(s.selectedNodeId);
    if (item) item.querySelector('.tree-name').classList.remove('selected');
    s.selectedNodeId = null;
    _classifyRemoveSinglePart();
    dom.unfoldBtn.disabled = true;
    renderModelOverview();
    return;
  }

  // ③ 选中新节点
  s.selectedNodeId = nodeId;

  // 工程模式: 选中零件 → 确保所属装配体的 tab 已创建并激活
  ensureTabForPart(nodeId);

  if (cs.classificationView) {
    _classifyShowSinglePart(nodeId);
    const group = s.nodeIdToGroup.get(nodeId);
    if (group) highlightGroup(group);
  } else {
    const group = s.nodeIdToGroup.get(nodeId);
    if (group) {
      highlightGroup(group);
      focusOnObject(s.rendererCtx.camera, s.rendererCtx.orbitState, group);
    }
  }

  const item = s.nodeIdToTreeItem.get(nodeId);
  if (item) {
    item.querySelector('.tree-name').classList.add('selected');
    item.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  // 选中后启用展开按钮 — 动态获取 unfolderReady
  import('../app/state.js').then(({ unfoldState }) => {
    if (unfoldState.unfolderReady) {
      dom.unfoldBtn.disabled = false;
      dom.status.textContent = `已选中: ${getAppNodeByNodeId(nodeId)?.name || ''} — 点击"展开选中零件"`;
      dom.status.style.color = '#10b981';
    }
  });

  renderPropertyPanel(nodeId);
}

export function clearSelection() {
  if (s.selectedNodeId) {
    const group = s.nodeIdToGroup.get(s.selectedNodeId);
    if (group) unhighlightGroup(group);
    const item = s.nodeIdToTreeItem.get(s.selectedNodeId);
    if (item) item.querySelector('.tree-name').classList.remove('selected');
    s.selectedNodeId = null;
  }
  renderModelOverview();
}

// ============================================================
// 3D 画布点击 → 模型选择（区分拖拽和点击）
// ============================================================
let clickStartX = 0, clickStartY = 0;
const CLICK_THRESHOLD = 4;

dom.canvas3d.addEventListener('pointerdown', (e) => {
  clickStartX = e.clientX;
  clickStartY = e.clientY;
});

dom.canvas3d.addEventListener('pointerup', (e) => {
  const dx = e.clientX - clickStartX;
  const dy = e.clientY - clickStartY;
  if (dx * dx + dy * dy > CLICK_THRESHOLD * CLICK_THRESHOLD) return;
  if (e.button !== 0) return;

  // 测距模式: 拦截点击
  if (isMeasuring()) {
    handleMeasureClick(e);
    return;
  }

  const rect = dom.canvas3d.getBoundingClientRect();
  const mouse = new THREE.Vector2(
    ((e.clientX - rect.left) / rect.width) * 2 - 1,
    -((e.clientY - rect.top) / rect.height) * 2 + 1
  );

  const raycaster = new THREE.Raycaster();
  raycaster.setFromCamera(mouse, s.rendererCtx.camera);

  const meshes = [];
  const isVisible = (obj) => {
    let cur = obj;
    while (cur) {
      if (!cur.visible) return false;
      cur = cur.parent;
    }
    return true;
  };
  s.rendererCtx.scene.traverse((child) => {
    if (child.isMesh && child.userData.nodeId && isVisible(child)) {
      meshes.push(child);
    }
  });
  const intersects = raycaster.intersectObjects(meshes, false);

  if (intersects.length > 0) {
    const hit = intersects[0].object;
    const nodeId = hit.userData.nodeId;
    if (nodeId) {
      selectByNodeId(nodeId);
    }
  } else {
    clearSelection();
  }
});
