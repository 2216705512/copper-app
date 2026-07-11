// ============================================================
// lap-wire.js — 搭接线检测 (OCC WASM 调用 + Three.js 渲染)
// ============================================================
// 数据流:
//   1. 取当前装配体 STEP (从 cs.originalStepBytes 或 Converter.convertToStep)
//   2. 调用 lap_wire.wasm: _computeLapWires(stepBytes, size, distTol, minLen)
//   3. 解析返回 JSON: { partCount, lapPairs: [{partA, partB, laps}], totalLaps }
//   4. 在 three.js 场景叠加 TubeGeometry 渲染搭接线
// ============================================================
import * as THREE from 'three';
import { state, classifyState as cs, lapWireState, unfoldState } from '../app/state.js';
import { dom } from '../app/dom.js';
import { getWasm } from '../pipeline/wasm-parser.js';
import { getAppNodeByNodeId } from '../pipeline/shape-bridge.js';

const s = state;

// ============================================================
// 配置 (参数可由用户调整)
// ============================================================
const LAP_WIRE_CONFIG = {
  distTol: 0.01,        // 两面距离阈值 (mm)
  minLen: 0.1,          // 搭接线最短长度 (mm)
  tubeRadius: 0.8,      // 渲染管道半径 (mm)
  tubeColor: 0xfacc15,  // 黄色 (搭接线高亮)
  tubeSegments: 8,
};

// ============================================================
// WASM 模块懒加载 (首次调用时加载)
// ============================================================
let lapModPromise = null;

async function getLapMod() {
  if (lapWireState.lapMod) return lapWireState.lapMod;
  if (!lapModPromise) {
    lapModPromise = (async () => {
      const LapWireModule = await import('../../../CuPlateUnfolder/lap_wire/build/lap_wire.js');
      const wasmUrl = new URL(
        '../../../CuPlateUnfolder/lap_wire/build/lap_wire.wasm',
        import.meta.url
      ).href;
      const mod = await LapWireModule.default({
        print: t => console.log('[lap-wire]', t),
        printErr: t => console.error('[lap-wire]', t),
        instantiateWasm: function (imports, successCallback) {
          const xhr = new XMLHttpRequest();
          xhr.open('GET', wasmUrl, true);
          xhr.responseType = 'arraybuffer';
          xhr.onload = function () {
            if (xhr.status === 200 || xhr.status === 304 || xhr.status === 0) {
              WebAssembly.instantiate(xhr.response, imports).then(function (result) {
                successCallback(result.instance, result.module);
              }).catch(err => console.error('[lap-wire] WASM instantiate failed:', err));
            }
          };
          xhr.onerror = () => console.error('[lap-wire] WASM download failed');
          xhr.send();
          return {};
        },
      });
      lapWireState.lapMod = mod;
      return mod;
    })();
  }
  return lapModPromise;
}

// ============================================================
// 获取当前装配体的 STEP 字节
// ============================================================
function getCurrentStepBytes() {
  // 优先用 cs.originalStepBytes (独立装配体加载路径已保存)
  if (cs.originalStepBytes && cs.originalStepBytes.byteLength > 0) {
    return cs.originalStepBytes;
  }
  // 工程模式: 通过 nodeIdToGroup 找根 nodeId → getAppNodeByNodeId → collectShapes
  if (!s.currentModel) return null;
  const wasm = getWasm();

  // 找根 nodeId (currentModel 顶层 group 的 userData.nodeId)
  const rootGroupId = s.currentModel.userData?.nodeId;
  const rootAppNode = rootGroupId ? getAppNodeByNodeId(rootGroupId) : null;

  // 收集所有叶子 shape (递归遍历 AppNode 树)
  const shapes = [];
  function collectShapes(node) {
    if (!node) return;
    if (node.shape) shapes.push(node.shape);
    if (node.children?.length) node.children.forEach(collectShapes);
  }
  if (rootAppNode) {
    collectShapes(rootAppNode);
  } else {
    // fallback: 遍历 nodeIdToGroup 收集所有 AppNode
    for (const [nodeId] of s.nodeIdToGroup) {
      const an = getAppNodeByNodeId(nodeId);
      if (an?.shape) shapes.push(an.shape);
    }
  }
  if (shapes.length === 0) return null;

  const stepText = wasm.Converter.convertToStep(shapes);
  return stepText ? new TextEncoder().encode(stepText) : null;
}

// ============================================================
// 调用 WASM 计算搭接线
// ============================================================
async function callLapWireWasm(stepBytes) {
  const mod = await getLapMod();
  const ptr = mod._malloc(stepBytes.byteLength);
  mod.writeArrayToMemory(stepBytes, ptr);
  try {
    const resultPtr = mod._computeLapWires(
      ptr, stepBytes.byteLength,
      LAP_WIRE_CONFIG.distTol,
      LAP_WIRE_CONFIG.minLen,
    );
    const resultStr = mod.UTF8ToString(resultPtr);
    const err = mod.UTF8ToString(mod._getLastError());
    mod._freeResult(resultPtr);

    if (!resultStr || resultStr.length < 2) {
      throw new Error(err || 'WASM 返回空');
    }
    return JSON.parse(resultStr);
  } finally {
    mod._free(ptr);
  }
}

// ============================================================
// Three.js 渲染搭接线
// ============================================================
export function renderLapWires(lapResult) {
  // 先清除已有标记
  clearLapWireMarkers();

  if (!s.rendererCtx || !lapResult?.lapPairs?.length) return 0;

  const lapGroup = new THREE.Group();
  lapGroup.name = 'lap-wire-group';
  lapGroup.userData.isLapWireGroup = true;

  let totalRendered = 0;

  lapResult.lapPairs.forEach(pair => {
    pair.laps.forEach(lap => {
      if (lap.type !== 'line' || !lap.vertices || lap.vertices.length < 2) return;

      // 顶点 → THREE.Vector3
      const points = lap.vertices.map(v => new THREE.Vector3(v[0], v[1], v[2]));

      // 短折线用 Line, 长折线用 Tube
      if (points.length === 2) {
        const geo = new THREE.BufferGeometry().setFromPoints(points);
        const mat = new THREE.LineBasicMaterial({
          color: LAP_WIRE_CONFIG.tubeColor,
          linewidth: 3,
          depthTest: false,
          transparent: true,
          opacity: 0.95,
        });
        const line = new THREE.Line(geo, mat);
        line.renderOrder = 999;
        line.userData.isLapWire = true;
        line.userData.pair = `${pair.partA.name} ↔ ${pair.partB.name}`;
        line.userData.length = lap.length;
        lapGroup.add(line);
      } else {
        // 多段折线 → CatmullRom → Tube
        const curve = new THREE.CatmullRomCurve3(points);
        const tube = new THREE.Mesh(
          new THREE.TubeGeometry(
            curve,
            Math.max(points.length * 2, 16),
            LAP_WIRE_CONFIG.tubeRadius,
            LAP_WIRE_CONFIG.tubeSegments,
            false,
          ),
          new THREE.MeshBasicMaterial({
            color: LAP_WIRE_CONFIG.tubeColor,
            depthTest: false,
            transparent: true,
            opacity: 0.95,
          }),
        );
        tube.renderOrder = 999;
        tube.userData.isLapWire = true;
        tube.userData.pair = `${pair.partA.name} ↔ ${pair.partB.name}`;
        tube.userData.length = lap.length;
        lapGroup.add(tube);
      }
      totalRendered++;
    });
  });

  if (totalRendered > 0) {
    s.rendererCtx.scene.add(lapGroup);
    lapWireState.lapWireGroup = lapGroup;
    lapWireState.lapWireResult = lapResult;
  }
  return totalRendered;
}

// ============================================================
// 清除搭接线标记 (彻底销毁)
// ============================================================
export function clearLapWireMarkers() {
  if (lapWireState.lapWireGroup) {
    lapWireState.lapWireGroup.traverse(obj => {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) obj.material.dispose();
    });
    if (s.rendererCtx) s.rendererCtx.scene.remove(lapWireState.lapWireGroup);
    lapWireState.lapWireGroup = null;
  }
  lapWireState.lapWireResult = null;
}

// ============================================================
// 隐藏搭接线标记 (保留数据, 用于返回装配体视图时恢复)
// ============================================================
export function hideLapWireMarkers() {
  if (lapWireState.lapWireGroup && s.rendererCtx) {
    s.rendererCtx.scene.remove(lapWireState.lapWireGroup);
  }
}

// ============================================================
// 恢复显示搭接线标记 (返回装配体视图时调用)
// ============================================================
export function showLapWireMarkers() {
  if (lapWireState.lapWireGroup && s.rendererCtx) {
    if (!s.rendererCtx.scene.children.includes(lapWireState.lapWireGroup)) {
      s.rendererCtx.scene.add(lapWireState.lapWireGroup);
    }
  }
}

// ============================================================
// 从保存的检测结果恢复搭接线 (打开工程时调用)
// ============================================================
export function restoreLapWires(lapResult) {
  if (!lapResult?.lapPairs?.length) return;
  lapWireState.lapWireResult = lapResult;
  const rendered = renderLapWires(lapResult);
  if (rendered > 0) {
    dom.status.textContent = `已恢复搭接检测: ${lapResult.partCount} 零件, ${lapResult.lapPairs.length} 对, ${rendered} 条搭接线`;
  }
}

// ============================================================
// 主入口: 检测搭接线并渲染
// ============================================================
export async function detectLapWires() {
  if (!s.currentModel) {
    alert('请先加载装配体');
    return;
  }

  dom.loadingOverlay.classList.remove('hidden');
  dom.loadingText.textContent = '搭接线检测中...';

  // 让出一帧, 确保加载遮罩先渲染到屏幕, 再执行同步阻塞的 WASM 调用
  // (convertToStep 和 _computeLapWires 前半段是同步的, 不让帧会导致界面"卡一下")
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  try {
    // 1. 获取 STEP
    const stepBytes = getCurrentStepBytes();
    if (!stepBytes) {
      throw new Error('无法获取当前装配体的 STEP 数据');
    }

    // 2. 调用 WASM
    console.log(`[lap-wire] STEP ${stepBytes.byteLength} bytes, distTol=${LAP_WIRE_CONFIG.distTol}mm, minLen=${LAP_WIRE_CONFIG.minLen}mm`);
    const t0 = performance.now();
    const result = await callLapWireWasm(stepBytes);
    const dt = (performance.now() - t0).toFixed(1);
    console.log(`[lap-wire] WASM done in ${dt}ms: ${result.partCount} parts, ${result.lapPairs?.length || 0} pairs, ${result.totalLaps || 0} laps`);

    // 3. 渲染
    const rendered = renderLapWires(result);

    // 4. 显示结果面板
    showLapWireResultPanel(result, rendered);

    dom.status.textContent = `搭接检测完成: ${result.partCount} 零件, ${result.lapPairs?.length || 0} 对, ${rendered} 条搭接线 (耗时 ${dt}ms)`;
    dom.status.style.color = rendered > 0 ? '#10b981' : '#f59e0b';
  } catch (err) {
    console.error('[lap-wire] failed:', err);
    alert('搭接检测失败: ' + err.message);
    dom.status.textContent = `✗ 搭接检测失败: ${err.message}`;
    dom.status.style.color = '#ef4444';
  } finally {
    dom.loadingOverlay.classList.add('hidden');
  }
}

// ============================================================
// 结果面板 (属性面板)
// ============================================================
function showLapWireResultPanel(result, rendered) {
  dom.propTitle.textContent = '搭接线检测结果';
  dom.propContent.innerHTML = '';

  // 概览
  const sec1 = document.createElement('div');
  sec1.className = 'prop-section';
  sec1.appendChild(propRow('零件数', result.partCount));
  sec1.appendChild(propRow('搭接对数', result.lapPairs?.length || 0));
  sec1.appendChild(propRow('搭接线条数', rendered));
  sec1.appendChild(propRow('距离阈值', `${LAP_WIRE_CONFIG.distTol} mm`));
  sec1.appendChild(propRow('最短长度', `${LAP_WIRE_CONFIG.minLen} mm`));
  dom.propContent.appendChild(sec1);

  // 配色图例
  const secLeg = document.createElement('div');
  secLeg.className = 'prop-section';
  const legLabel = document.createElement('div');
  legLabel.className = 'prop-label';
  legLabel.textContent = '图例';
  secLeg.appendChild(legLabel);
  const legend = document.createElement('div');
  legend.style.cssText = 'display:flex;gap:12px;flex-wrap:wrap;font-size:12px;margin:6px 0;';
  const colorHex = '#' + LAP_WIRE_CONFIG.tubeColor.toString(16).padStart(6, '0');
  legend.innerHTML = `<span><span style="display:inline-block;width:14px;height:6px;background:${colorHex};vertical-align:middle;margin-right:4px;"></span>搭接线 (管道半径 ${LAP_WIRE_CONFIG.tubeRadius}mm)</span>`;
  secLeg.appendChild(legend);
  dom.propContent.appendChild(secLeg);

  // 配置调整 (允许用户改阈值后重算)
  const secCfg = document.createElement('div');
  secCfg.className = 'prop-section';
  const cfgLabel = document.createElement('div');
  cfgLabel.className = 'prop-label';
  cfgLabel.textContent = '参数 (修改后点"重新检测")';
  secCfg.appendChild(cfgLabel);

  const cfgGrid = document.createElement('div');
  cfgGrid.style.cssText = 'display:grid;grid-template-columns:auto 1fr;gap:6px 8px;align-items:center;margin:6px 0;font-size:12px;';
  cfgGrid.innerHTML = `
    <label>距离阈值 (mm)</label>
    <input type="number" id="lapDistTol" value="${LAP_WIRE_CONFIG.distTol}" step="0.001" min="0" style="width:100%;">
    <label>最短长度 (mm)</label>
    <input type="number" id="lapMinLen" value="${LAP_WIRE_CONFIG.minLen}" step="0.1" min="0" style="width:100%;">
  `;
  secCfg.appendChild(cfgGrid);

  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:8px;margin-top:6px;';
  const reBtn = document.createElement('button');
  reBtn.textContent = '🔁 重新检测';
  reBtn.style.cssText = 'flex:1;padding:6px;background:#3b82f6;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:12px;';
  reBtn.onclick = () => {
    const dt = parseFloat(document.getElementById('lapDistTol').value);
    const ml = parseFloat(document.getElementById('lapMinLen').value);
    if (!isNaN(dt) && dt > 0) LAP_WIRE_CONFIG.distTol = dt;
    if (!isNaN(ml) && ml >= 0) LAP_WIRE_CONFIG.minLen = ml;
    detectLapWires();
  };
  btnRow.appendChild(reBtn);

  const clearBtn = document.createElement('button');
  clearBtn.textContent = '✕ 清除标记';
  clearBtn.style.cssText = 'flex:1;padding:6px;background:#64748b;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:12px;';
  clearBtn.onclick = () => {
    clearLapWireMarkers();
    dom.propTitle.textContent = '模型总览';
    dom.propContent.innerHTML = '';
    dom.status.textContent = '已清除搭接线标记';
    dom.status.style.color = '#6366f1';
  };
  btnRow.appendChild(clearBtn);
  secCfg.appendChild(btnRow);
  dom.propContent.appendChild(secCfg);

  // 搭接对详情
  if (result.lapPairs?.length > 0) {
    const secPairs = document.createElement('div');
    secPairs.className = 'prop-section';
    const pairsLabel = document.createElement('div');
    pairsLabel.className = 'prop-label';
    pairsLabel.textContent = `搭接对列表 (${result.lapPairs.length})`;
    secPairs.appendChild(pairsLabel);

    const tbl = document.createElement('table');
    tbl.style.cssText = 'width:100%;border-collapse:collapse;font-size:12px;';
    const thead = document.createElement('thead');
    thead.innerHTML = '<tr style="background:#1e293b;color:#cbd5e1;">'
      + '<th style="padding:4px;border:1px solid #475569;">#</th>'
      + '<th style="padding:4px;border:1px solid #475569;">零件 A</th>'
      + '<th style="padding:4px;border:1px solid #475569;">零件 B</th>'
      + '<th style="padding:4px;border:1px solid #475569;">线条数</th>'
      + '<th style="padding:4px;border:1px solid #475569;">总长 (mm)</th>'
      + '</tr>';
    tbl.appendChild(thead);
    const tbody = document.createElement('tbody');
    result.lapPairs.forEach((p, i) => {
      const tr = document.createElement('tr');
      const totalLen = p.laps.reduce((s, l) => s + (l.length || 0), 0);
      tr.innerHTML =
        `<td style="padding:4px;border:1px solid #475569;text-align:center;">${i + 1}</td>`
        + `<td style="padding:4px;border:1px solid #475569;">${p.partA.name}</td>`
        + `<td style="padding:4px;border:1px solid #475569;">${p.partB.name}</td>`
        + `<td style="padding:4px;border:1px solid #475569;text-align:center;">${p.laps.length}</td>`
        + `<td style="padding:4px;border:1px solid #475569;text-align:center;">${totalLen.toFixed(2)}</td>`;
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    secPairs.appendChild(tbl);
    dom.propContent.appendChild(secPairs);
  }
}

function propRow(label, value) {
  const row = document.createElement('div');
  row.className = 'prop-row';
  const k = document.createElement('span');
  k.className = 'prop-key';
  k.textContent = label;
  const v = document.createElement('span');
  v.className = 'prop-val';
  v.textContent = value;
  row.appendChild(k);
  row.appendChild(v);
  return row;
}

// ============================================================
// 工具栏按钮绑定
// ============================================================
dom.lapWireBtn?.addEventListener('click', () => {
  detectLapWires();
});

// ============================================================
// 将属于指定零件的搭接边线分组并调用 SheetMetalUnfolderCore 重新计算
// 制造特征 (含 vecLapFace 的 x1/x2/isTop)
// ============================================================
// 流程:
//   1. 从 lapWireState.lapWireResult 中筛选属于当前零件的搭接边线
//      (顶点落在零件包围盒内的 lap)
//   2. 按"方向平行"关系两两配对 (同一搭接面的两条平行边线)
//   3. 把配对结果序列化为 Float64Array (每组 12 个 double)
//   4. 调用 _computeManufactureFeatureWithLaps 重新计算 feature
//   5. 返回新的 feature (含 vecLapFace), 失败返回 null
//
// 参数:
//   stepBytes: 当前零件的 STEP 字节 (Uint8Array)
//   origBox:   THREE.Box3 当前零件原始模型包围盒
//   flatK/flatR/vertK/vertR/twistC: 展开参数 (与 doUnfold 一致)
// ============================================================

function groupLapEdgesForPart(lapResult, origBox) {
  const tol = 0.5; // mm
  const minX = origBox.min.x - tol, maxX = origBox.max.x + tol;
  const minY = origBox.min.y - tol, maxY = origBox.max.y + tol;
  const minZ = origBox.min.z - tol, maxZ = origBox.max.z + tol;
  console.log('[lap-wire] groupLapEdgesForPart: box=', 
    `X[${minX.toFixed(2)},${maxX.toFixed(2)}]`,
    `Y[${minY.toFixed(2)},${maxY.toFixed(2)}]`,
    `Z[${minZ.toFixed(2)},${maxZ.toFixed(2)}]`,
    'pairs=', lapResult.lapPairs?.length);
  const containsPoint = (v) =>
    v[0] >= minX && v[0] <= maxX &&
    v[1] >= minY && v[1] <= maxY &&
    v[2] >= minZ && v[2] <= maxZ;

  // 收集属于当前零件的所有 lap 边线 (取首尾两点)
  // 过滤条件: 边线中点必须在零件包围盒内 (用 some 会误匹配跨越多个零件的边线)
  // 注意: 同一条搭接边线可能在多个 lapPair 中重复出现, 需要去重
  const edges = [];
  const edgeKeys = new Set(); // 用于去重
  let totalLaps = 0, matchedLaps = 0, duplicateCount = 0;
  lapResult.lapPairs.forEach(pair => {
    pair.laps.forEach(lap => {
      totalLaps++;
      if (lap.type !== 'line' || !lap.vertices || lap.vertices.length < 2) return;
      // 用边线中点判断是否属于当前零件 (避免匹配到相邻零件上的搭接线)
      const v0 = lap.vertices[0];
      const v1 = lap.vertices[lap.vertices.length - 1];
      const midX = (v0[0] + v1[0]) / 2;
      const midY = (v0[1] + v1[1]) / 2;
      const midZ = (v0[2] + v1[2]) / 2;
      if (!containsPoint([midX, midY, midZ])) return;
      matchedLaps++;

      // 去重: 用排序后的端点坐标作为 key (忽略方向)
      const key1 = `${v0[0].toFixed(3)},${v0[1].toFixed(3)},${v0[2].toFixed(3)}|${v1[0].toFixed(3)},${v1[1].toFixed(3)},${v1[2].toFixed(3)}`;
      const key2 = `${v1[0].toFixed(3)},${v1[1].toFixed(3)},${v1[2].toFixed(3)}|${v0[0].toFixed(3)},${v0[1].toFixed(3)},${v0[2].toFixed(3)}`;
      if (edgeKeys.has(key1) || edgeKeys.has(key2)) {
        duplicateCount++;
        return;
      }
      edgeKeys.add(key1);

      const dir = new THREE.Vector3(v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2]);
      if (dir.length() < 1e-6) return;
      dir.normalize();
      edges.push({ v0, v1, dir });
    });
  });
  console.log(`[lap-wire] groupLapEdgesForPart: totalLaps=${totalLaps}, matchedLaps=${matchedLaps}, duplicates=${duplicateCount}, edges=${edges.length}`);

  // 两两配对: 方向平行 (|dot| > 0.99) 且 中点连线方向与边线方向垂直 (|dot| < 0.2)
  // 中点连线垂直于边线方向, 保证两条边线是搭接面的"两端", 而不是同一条线上的两段
  // 注意: 同一条搭接线可能在多个 lapPair 中重复出现, 需要排除重合的边线
  const used = new Array(edges.length).fill(false);
  const pairs = [];
  for (let i = 0; i < edges.length; i++) {
    if (used[i]) continue;
    let bestJ = -1, bestDist = Infinity;
    for (let j = i + 1; j < edges.length; j++) {
      if (used[j]) continue;
      const dot = Math.abs(edges[i].dir.dot(edges[j].dir));
      if (dot < 0.99) continue;
      // 计算中点连线方向
      const midI = new THREE.Vector3(
        (edges[i].v0[0] + edges[i].v1[0]) / 2,
        (edges[i].v0[1] + edges[i].v1[1]) / 2,
        (edges[i].v0[2] + edges[i].v1[2]) / 2);
      const midJ = new THREE.Vector3(
        (edges[j].v0[0] + edges[j].v1[0]) / 2,
        (edges[j].v0[1] + edges[j].v1[1]) / 2,
        (edges[j].v0[2] + edges[j].v1[2]) / 2);
      const midVec = new THREE.Vector3().subVectors(midJ, midI);
      const midLen = midVec.length();
      if (midLen < 1e-6) continue; // 中点重合, 跳过
      midVec.normalize();
      // 中点连线方向必须与边线方向垂直 (否则两条边线共线, 不是搭接面的两端)
      const midDot = Math.abs(midVec.dot(edges[i].dir));
      if (midDot > 0.2) continue; // 不垂直, 跳过
      // 选距离最近的垂直平行边线作为配对
      if (midLen < bestDist) { bestDist = midLen; bestJ = j; }
    }
    if (bestJ >= 0) {
      pairs.push({ e1: edges[i], e2: edges[bestJ] });
      // 诊断日志: 配对的两条边线
      const midI = new THREE.Vector3(
        (edges[i].v0[0] + edges[i].v1[0]) / 2,
        (edges[i].v0[1] + edges[i].v1[1]) / 2,
        (edges[i].v0[2] + edges[i].v1[2]) / 2);
      const midJ = new THREE.Vector3(
        (edges[bestJ].v0[0] + edges[bestJ].v1[0]) / 2,
        (edges[bestJ].v0[1] + edges[bestJ].v1[1]) / 2,
        (edges[bestJ].v0[2] + edges[bestJ].v1[2]) / 2);
      const dist = midI.distanceTo(midJ);
      console.log(`[lap-wire] pair ${pairs.length-1}: dist=${dist.toFixed(4)}`
        + ` e1=[${edges[i].v0.map(v=>v.toFixed(2))}]→[${edges[i].v1.map(v=>v.toFixed(2))}]`
        + ` e2=[${edges[bestJ].v0.map(v=>v.toFixed(2))}]→[${edges[bestJ].v1.map(v=>v.toFixed(2))}]`);
      used[i] = true;
      used[bestJ] = true;
    }
  }
  return pairs;
}

export async function recomputeFeatureWithLaps(stepBytes, origBox) {
  const lapResult = lapWireState.lapWireResult;
  if (!lapResult?.lapPairs?.length) {
    console.log('[lap-wire] recomputeFeatureWithLaps: no lapResult');
    return null;
  }
  console.log('[lap-wire] recomputeFeatureWithLaps: lapPairs=', lapResult.lapPairs.length,
    'stepBytes=', stepBytes?.byteLength);

  const pairs = groupLapEdgesForPart(lapResult, origBox);
  if (pairs.length === 0) {
    console.log('[lap-wire] no lap edge pairs found for this part');
    return null;
  }
  console.log(`[lap-wire] grouped ${pairs.length} lap edge pair(s)`);

  // 序列化: 每个 pair 12 个 double
  const lapsData = new Float64Array(pairs.length * 12);
  pairs.forEach((p, i) => {
    const off = i * 12;
    lapsData[off + 0]  = p.e1.v0[0]; lapsData[off + 1]  = p.e1.v0[1]; lapsData[off + 2]  = p.e1.v0[2];
    lapsData[off + 3]  = p.e1.v1[0]; lapsData[off + 4]  = p.e1.v1[1]; lapsData[off + 5]  = p.e1.v1[2];
    lapsData[off + 6]  = p.e2.v0[0]; lapsData[off + 7]  = p.e2.v0[1]; lapsData[off + 8]  = p.e2.v0[2];
    lapsData[off + 9]  = p.e2.v1[0]; lapsData[off + 10] = p.e2.v1[1]; lapsData[off + 11] = p.e2.v1[2];
  });

  const mod = unfoldState.unfolderMod;
  console.log('[lap-wire] unfolderMod=', !!mod, 
    'has _computeManufactureFeatureWithLaps=', !!mod?._computeManufactureFeatureWithLaps);
  if (!mod || !mod._computeManufactureFeatureWithLaps) {
    console.warn('[lap-wire] unfolder WASM 未就绪或缺少 _computeManufactureFeatureWithLaps');
    return null;
  }

  const stepPtr = mod._malloc(stepBytes.byteLength);
  const lapsPtr = mod._malloc(lapsData.byteLength);
  mod.writeArrayToMemory(stepBytes, stepPtr);
  mod.HEAPU8.set(new Uint8Array(lapsData.buffer), lapsPtr);

  try {
    const flatK = parseFloat(dom.flatK?.value) || -1;
    const flatR = parseFloat(dom.flatR?.value) || -1;
    const vertK = parseFloat(dom.vertK?.value) || -1;
    const vertR = parseFloat(dom.vertR?.value) || -1;
    const twistC = parseFloat(dom.twistC?.value) || 1.0;

    const resultPtr = mod._computeManufactureFeatureWithLaps(
      stepPtr, stepBytes.byteLength,
      flatK, flatR, vertK, vertR, twistC,
      lapsPtr, pairs.length,
    );
    const resultStr = mod.UTF8ToString(resultPtr);
    const err = mod.UTF8ToString(mod._getLastError());
    mod._freeResult(resultPtr);

    console.log('[lap-wire] WASM returned: resultLen=', resultStr?.length,
      'err=', err?.substring(0, 200));
    if (resultStr && resultStr.length > 0) {
      console.log('[lap-wire] WASM result preview:', resultStr.substring(0, 300));
    }

    // 获取 WASM 内部 std::cerr/std::cout 捕获的调试日志 (含 [judgeLapIsTop] 等)
    if (mod._getDebugLog) {
      const debugLog = mod.UTF8ToString(mod._getDebugLog());
      if (debugLog && debugLog.length > 0) {
        // 按行分割输出, 避免浏览器 console 截断长字符串
        const lines = debugLog.split('\n');
        console.log(`[lap-wire] WASM debug log (${lines.length} lines):`);
        for (const line of lines) {
          if (line.length > 0) console.log(line);
        }
      }
    }

    if (!resultStr || resultStr.length < 2) {
      console.error('[lap-wire] recomputeFeatureWithLaps failed:', err);
      return null;
    }
    const feature = JSON.parse(resultStr);
    console.log(`[lap-wire] recomputed feature with ${feature.vecLapFace?.length || 0} lap face(s)`,
      'vecLapFace=', JSON.stringify(feature.vecLapFace),
      'length=', feature.length, 'width=', feature.width, 'thick=', feature.thick);
    return feature;
  } catch (e) {
    console.error('[lap-wire] recomputeFeatureWithLaps exception:', e);
    return null;
  } finally {
    mod._free(stepPtr);
    mod._free(lapsPtr);
  }
}
