// ============================================================
// compare.js — 原始 vs 展开对比视图 (双 canvas 分屏 + 孔着色 + 图例)
// ============================================================
import * as THREE from 'three';
import { state, classifyState as cs, compareState, lapWireState, unfoldState } from '../app/state.js';
import { dom } from '../app/dom.js';
import { getWasm, parseStepBytes } from '../pipeline/wasm-parser.js';
import { getAppNodeByNodeId } from '../pipeline/shape-bridge.js';
import { clearSelection, renderModelOverview } from '../ui/tree.js';

const s = state;
const cmp = compareState;

// 孔直径 → 颜色调色板 (12 色)
const HOLE_COLOR_PALETTE = [
  0xef4444, // 红
  0xf97316, // 橙
  0xf59e0b, // 琥珀
  0xeab308, // 黄
  0x84cc16, // 青柠
  0x22c55e, // 绿
  0x10b981, // 翡翠
  0x06b6d4, // 青
  0x3b82f6, // 蓝
  0x6366f1, // 靛蓝
  0x8b5cf6, // 紫
  0xec4899, // 粉
];

// 对比视图搭接线渲染配置 (青色, 区别于主视图黄色)
const CMP_LAP_CONFIG = {
  tubeColor: 0x06b6d4,  // 青色
  tubeRadius: 0.5,
  opacity: 0.95,
};

// ============================================================
// 进入对比模式: 双 canvas 分屏
// ============================================================
export async function enterComparisonMode(nodeId) {
  if (!cs.unfoldFeaturesCache?.has(nodeId) && !cs.unfoldedStepCache?.has(nodeId)) {
    alert('请先展开此零件'); return;
  }

  const appNode = getAppNodeByNodeId(nodeId);
  if (!appNode) { alert('未找到零件'); return; }

  dom.loadingOverlay.classList.remove('hidden');
  dom.loadingText.textContent = '进入对比视图...';

  try {
    // ---- 解析原始零件 STEP ----
    const wasm = getWasm();
    const stepText = wasm.Converter.convertToStep([appNode.shape]);
    const stepBytes = new TextEncoder().encode(stepText);
    const parseResult = parseStepBytes(stepBytes);
    if (!parseResult) throw new Error('原始 STEP 解析失败');

    const { convertShapeNodeTree, registerAppNodeTree } = await import('../pipeline/shape-bridge.js');
    const { meshAppNodeTree } = await import('../pipeline/brep-mesher.js');
    const { buildThreeSceneTree, resetColorIndex } = await import('../pipeline/three-builder.js');

    resetColorIndex();
    const root = convertShapeNodeTree(parseResult.shapeNode, appNode.name + '_orig', true);
    registerAppNodeTree(root);
    const meshRoot = meshAppNodeTree(root);
    const stats = { meshCount: 0, faceCount: 0, edgeCount: 0 };
    const originalThree = buildThreeSceneTree(meshRoot, () => null, stats);

    // ---- 解析展开后 STEP ----
    const unfoldedBytes = cs.unfoldedStepCache.get(nodeId);
    if (!unfoldedBytes) throw new Error('展开 STEP 缓存不存在');

    const unfoldResult = parseStepBytes(unfoldedBytes);
    if (!unfoldResult) throw new Error('展开 STEP 解析失败');

    const unfoldRoot = convertShapeNodeTree(unfoldResult.shapeNode, appNode.name + '_unfold', true);
    registerAppNodeTree(unfoldRoot);
    const unfoldMeshRoot = meshAppNodeTree(unfoldRoot);
    const unfoldThree = buildThreeSceneTree(unfoldMeshRoot, () => null, stats);

    // ---- 收集孔信息, 生成直径 → 颜色映射 ----
    let feat = cs.unfoldFeaturesCache?.get(nodeId);

    // ---- 若有搭接线检测结果, 重新计算 feature (含 vecLapFace) ----
    console.log('[compare] lapWireResult=', !!lapWireState.lapWireResult,
      'lapPairs=', lapWireState.lapWireResult?.lapPairs?.length,
      'unfolderReady=', unfoldState.unfolderReady);
    if (lapWireState.lapWireResult?.lapPairs?.length) {
      try {
        const origBox = new THREE.Box3().setFromObject(originalThree);
        console.log('[compare] origBox:', 
          `X[${origBox.min.x.toFixed(2)},${origBox.max.x.toFixed(2)}]`,
          `Y[${origBox.min.y.toFixed(2)},${origBox.max.y.toFixed(2)}]`,
          `Z[${origBox.min.z.toFixed(2)},${origBox.max.z.toFixed(2)}]`);
        const { recomputeFeatureWithLaps } = await import('./lap-wire.js');
        const newFeat = await recomputeFeatureWithLaps(stepBytes, origBox);
        if (newFeat) {
          feat = newFeat;
          cs.unfoldFeaturesCache.set(nodeId, newFeat);
          console.log('[compare] feature updated with lap faces:', newFeat.vecLapFace?.length || 0);
        } else {
          console.log('[compare] recomputeFeatureWithLaps returned null');
        }
      } catch (e) {
        console.warn('[compare] recomputeFeatureWithLaps failed:', e);
      }
    }

    const holeColorMap = new Map(); // diameter -> color
    const holeList = [];
    if (feat?.vecHole?.length > 0) {
      const diameters = new Set();
      feat.vecHole.forEach(h => {
        if (h.diameter && h.diameter > 0) diameters.add(Math.round(h.diameter * 10) / 10);
      });
      const sortedDiameters = [...diameters].sort((a, b) => a - b);
      sortedDiameters.forEach((d, i) => {
        const color = HOLE_COLOR_PALETTE[i % HOLE_COLOR_PALETTE.length];
        holeColorMap.set(d, color);
      });
      feat.vecHole.forEach((h, i) => {
        const d = h.diameter ? Math.round(h.diameter * 10) / 10 : null;
        holeList.push({
          idx: i + 1,
          type: h.type,
          diameter: d,
          length: h.length,
          color: d ? holeColorMap.get(d) : null,
        });
      });
    }

    // ---- 创建两个独立场景 + 相机 + 渲染器 ----
    const origScene = new THREE.Scene();
    origScene.background = new THREE.Color(0xf8fafc);
    const unfoldScene = new THREE.Scene();
    unfoldScene.background = new THREE.Color(0xf8fafc);

    // 灯光
    const addLights = (scene) => {
      scene.add(new THREE.AmbientLight(0xffffff, 0.4));
      const d1 = new THREE.DirectionalLight(0xffffff, 0.8);
      d1.position.set(100, 200, 300);
      scene.add(d1);
      const d2 = new THREE.DirectionalLight(0xffffff, 0.3);
      d2.position.set(-100, -200, -100);
      scene.add(d2);
    };
    addLights(origScene);
    addLights(unfoldScene);

    origScene.add(originalThree);
    unfoldScene.add(unfoldThree);

    // ---- 在展开模型场景添加坐标轴指示器 (原点 + X/Y/Z 轴) ----
    // 使用 THREE.AxesHelper (红线=X, 绿线=Y, 蓝线=Z), 长度自适应
    const axisLen = Math.max((feat?.length || 100) * 0.15, 20);
    const unfoldAxes = new THREE.AxesHelper(axisLen);
    unfoldAxes.material.depthTest = false;
    unfoldAxes.material.depthWrite = false;
    unfoldAxes.renderOrder = 2000;
    unfoldScene.add(unfoldAxes);
    // 原始模型也加一个 (方便对照)
    const origAxes = new THREE.AxesHelper(axisLen);
    origAxes.material.depthTest = false;
    origAxes.material.depthWrite = false;
    origAxes.renderOrder = 2000;
    origScene.add(origAxes);

    // ---- 给展开模型所有 mesh 设为基础灰色 (让孔标记更醒目) ----
    unfoldThree.traverse(o => {
      if (o.isMesh && o.material) {
        o.material = o.material.clone();
        o.material.color.setHex(0x94a3b8); // slate-400 基础色
      }
    });

    // ---- 在展开模型上叠加孔标记 (按直径着色) ----
    const holeMarkers = [];
    if (feat?.vecHole?.length > 0) {
      feat.vecHole.forEach(h => {
        const d = h.diameter ? Math.round(h.diameter * 10) / 10 : null;
        const color = d ? holeColorMap.get(d) : null;
        if (!color) return;
        const r = Math.max((h.diameter || 1) / 2, 0.5);
        // 圆柱高度 = 展开厚度, Z 范围 [0, thick]; openEnded=true 不生成顶/底盖, 只保留侧面壁
        const cylHeight = feat?.thick || 2;
        const cyl = new THREE.Mesh(
          new THREE.CylinderGeometry(r, r, cylHeight, 32, 1, true),
          new THREE.MeshBasicMaterial({
            color, side: THREE.DoubleSide,
            transparent: true, opacity: 0.85,
            depthTest: false,  // ★ 关键: 不做深度测试, 始终显示在最上层
            depthWrite: false,
          }),
        );
        cyl.renderOrder = 999;
        // 圆柱默认沿 Y 轴, 旋转使其沿 Z 轴 (与展开模型厚度方向一致)
        cyl.rotation.x = Math.PI / 2;
        // 位置: X 用 hole.x (相对模型左下角, 与 Three.js 一致)
        //       Y 加 width/2 (C++ 端 hole.y 相对模型中心, Three.js 模型未中心化)
        //       Z 中心 = cylHeight/2, 使圆柱范围在 [0, thick]
        const halfWidth = (feat?.width || 0) / 2;
        cyl.position.set(h.x || 0, (h.y || 0) + halfWidth, cylHeight / 2);
        cyl.userData.isHoleMarker = true;
        unfoldThree.add(cyl);
        holeMarkers.push(cyl);
      });
      console.log('[compare] hole markers added:', holeMarkers.length, 'diameters:', [...holeColorMap.keys()]);
    }

    // ---- 在展开模型上叠加"折弯受力面"标记 (仅平弯 FlatBend) ----
    // 矩形: 10mm (X, 沿展开方向) × width (Y, 沿板宽)
    // 两条 10mm 边中点连线位于 x = bend.x
    // angle > 0 → 上表面 (Z = thick); angle < 0 → 下表面 (Z = 0)
    const bendMarkers = [];
    const BEND_FORCE_FACE_LEN = 10;                      // mm, 沿 X 方向长度
    const BEND_FORCE_FACE_COLOR_UP = 0xf97316;           // 橙色 - 上表面 (angle > 0)
    const BEND_FORCE_FACE_COLOR_DOWN = 0xec4899;         // 粉色 - 下表面 (angle < 0)
    const bendForceFaces = [];                            // 供图例/列表使用

    if (feat?.vecBend?.length > 0) {
      const halfWidth = (feat?.width || 0) / 2;
      feat.vecBend.forEach((b, i) => {
        if (b.type !== 'Flat') return;                   // 仅平弯
        const angle = b.angle || 0;
        if (angle === 0) return;                         // 无角度跳过

        const isUpper = angle > 0;
        const color = isUpper ? BEND_FORCE_FACE_COLOR_UP : BEND_FORCE_FACE_COLOR_DOWN;
        const zPos = isUpper ? (feat?.thick || 2) : 0;

        // PlaneGeometry(10, width) 默认在 XY 平面, 中心在原点
        const plane = new THREE.Mesh(
          new THREE.PlaneGeometry(BEND_FORCE_FACE_LEN, feat?.width || 10),
          new THREE.MeshBasicMaterial({
            color, side: THREE.DoubleSide,
            transparent: true, opacity: 0.7,
            depthTest: false,    // 始终显示在最上层
            depthWrite: false,
          }),
        );
        plane.renderOrder = 998;
        // 中心: X=bend.x, Y=width/2 (model Y∈[0,width]), Z=上/下表面
        plane.position.set(b.x || 0, halfWidth, zPos);
        plane.userData.isBendForceFace = true;
        plane.userData.bendAngle = angle;
        plane.userData.bendIdx = i + 1;
        unfoldThree.add(plane);
        bendMarkers.push(plane);
        bendForceFaces.push({ idx: i + 1, x: b.x, angle, isUpper, color });
      });
      console.log('[compare] bend force face markers added:', bendMarkers.length);
    }

    // ---- 在展开模型上叠加"搭接面边线"标记 (来自 vecLapFace) ----
    // 每个搭接面绘制两条平行线 (x1, x2), 沿 Y 方向跨整个板宽
    // Z 位置: isTop → 上表面 (Z = thick); !isTop → 下表面 (Z = 0)
    const lapFaceMarkers = [];
    const LAP_FACE_COLOR_TOP = 0x06b6d4;     // 青色 - 上表面
    const LAP_FACE_COLOR_BOT = 0x8b5cf6;     // 紫色 - 下表面
    const lapFaceList = [];

    if (feat?.vecLapFace?.length > 0) {
      const halfWidth = (feat?.width || 0) / 2;
      const w = feat?.width || 10;
      const thick = feat?.thick || 2;
      // 去重: 同一个搭接面的短边和长边都被配对时, x1 会相同, 只保留 x2 更小的 (更合理)
      const seen = [];
      const deduped = [];
      feat.vecLapFace.forEach((lf, i) => {
        if (Math.abs(lf.x1 - lf.x2) < 0.5) return; // 过滤退化
        const dup = seen.find(s => Math.abs(s.x1 - lf.x1) < 1.0);
        if (dup) {
          // x1 相同, 保留 x2 更小的
          if (lf.x2 < dup.x2) {
            const idx = deduped.indexOf(dup);
            deduped[idx] = lf;
            Object.assign(dup, lf);
          }
        } else {
          seen.push({ x1: lf.x1, x2: lf.x2 });
          deduped.push(lf);
        }
      });
      console.log('[compare] deduped lap faces:', deduped.length, '(orig:', feat.vecLapFace.length, ')');
      deduped.forEach((lf, i) => {
        const isTop = !!lf.isTop;
        const color = isTop ? LAP_FACE_COLOR_TOP : LAP_FACE_COLOR_BOT;
        const zPos = isTop ? thick : 0;
        [lf.x1, lf.x2].forEach((xVal, k) => {
          // 用 TubeGeometry 替代 Line, 保证可见性 (Line linewidth 在 WebGL 中被限制为 1px)
          const p1 = new THREE.Vector3(xVal || 0, 0, zPos);
          const p2 = new THREE.Vector3(xVal || 0, w, zPos);
          const tubeRadius = Math.max(thick * 0.08, 0.3); // 半径随板厚变化
          const tube = new THREE.Mesh(
            new THREE.TubeGeometry(
              new THREE.LineCurve3(p1, p2),
              1, tubeRadius, 8, false,
            ),
            new THREE.MeshBasicMaterial({
              color,
              depthTest: false, transparent: true, opacity: 0.95,
              depthWrite: false,
            }),
          );
          tube.renderOrder = 999;
          tube.userData.isLapFaceMarker = true;
          tube.userData.lapIdx = i + 1;
          tube.userData.edgeIdx = k + 1;   // 1 = 前边线 (x1), 2 = 后边线 (x2)
          tube.userData.isTop = isTop;
          unfoldThree.add(tube);
          lapFaceMarkers.push(tube);
        });
        lapFaceList.push({
          idx: i + 1,
          x1: lf.x1, x2: lf.x2,
          isTopOrgModel: !!lf.isTopOrgModel,
          isTop,
          color,
        });
      });
      console.log('[compare] lap face markers added:', lapFaceMarkers.length,
                  '(faces:', feat.vecLapFace.length, ')');
    }

    // ---- 在原始模型上叠加搭接线 (从装配体检测结果中筛选属于当前零件的) ----
    const lapMarkers = [];
    const lapResult = lapWireState.lapWireResult;
    if (lapResult?.lapPairs?.length) {
      // 计算原始零件包围盒, 用于过滤属于当前零件的搭接线
      const origBox = new THREE.Box3().setFromObject(originalThree);
      const tol = 0.5;  // mm 容差
      origBox.min.x -= tol; origBox.min.y -= tol; origBox.min.z -= tol;
      origBox.max.x += tol; origBox.max.y += tol; origBox.max.z += tol;
      const containsPoint = (v) =>
        v[0] >= origBox.min.x && v[0] <= origBox.max.x &&
        v[1] >= origBox.min.y && v[1] <= origBox.max.y &&
        v[2] >= origBox.min.z && v[2] <= origBox.max.z;

      let lapCount = 0;
      lapResult.lapPairs.forEach(pair => {
        pair.laps.forEach(lap => {
          if (lap.type !== 'line' || !lap.vertices || lap.vertices.length < 2) return;
          if (!lap.vertices.some(containsPoint)) return;
          const points = lap.vertices.map(v => new THREE.Vector3(v[0], v[1], v[2]));
          if (points.length === 2) {
            const geo = new THREE.BufferGeometry().setFromPoints(points);
            const mat = new THREE.LineBasicMaterial({
              color: CMP_LAP_CONFIG.tubeColor,
              linewidth: 3, depthTest: false,
              transparent: true, opacity: CMP_LAP_CONFIG.opacity,
            });
            const line = new THREE.Line(geo, mat);
            line.renderOrder = 999;
            line.userData.isLapMarker = true;
            line.userData.pair = `${pair.partA.name} ↔ ${pair.partB.name}`;
            originalThree.add(line);
            lapMarkers.push(line);
          } else {
            const curve = new THREE.CatmullRomCurve3(points);
            const tube = new THREE.Mesh(
              new THREE.TubeGeometry(curve, Math.max(points.length * 2, 16),
                CMP_LAP_CONFIG.tubeRadius, 8, false),
              new THREE.MeshBasicMaterial({
                color: CMP_LAP_CONFIG.tubeColor,
                depthTest: false, transparent: true, opacity: CMP_LAP_CONFIG.opacity,
              }),
            );
            tube.renderOrder = 999;
            tube.userData.isLapMarker = true;
            tube.userData.pair = `${pair.partA.name} ↔ ${pair.partB.name}`;
            originalThree.add(tube);
            lapMarkers.push(tube);
          }
          lapCount++;
        });
      });
      console.log('[compare] lap wire markers added:', lapCount);
    }

    // 相机
    const aspect = (window.innerWidth / 2) / window.innerHeight;
    const origCam = new THREE.PerspectiveCamera(50, aspect, 0.1, 1e6);
    origCam.up.set(0, 0, 1);
    const unfoldCam = new THREE.PerspectiveCamera(50, aspect, 0.1, 1e6);
    unfoldCam.up.set(0, 0, 1);

    // 渲染器
    const origRenderer = new THREE.WebGLRenderer({ canvas: dom.compareCanvasOriginal, antialias: true });
    origRenderer.setPixelRatio(window.devicePixelRatio);

    const unfoldRenderer = new THREE.WebGLRenderer({ canvas: dom.compareCanvasUnfolded, antialias: true });
    unfoldRenderer.setPixelRatio(window.devicePixelRatio);

    // ---- Fit-All 显示: 把两个模型完整显示在各自窗口中 ----
    const origTarget = new THREE.Vector3();
    const unfoldTarget = new THREE.Vector3();
    fitAllToCamera(origCam, originalThree, origTarget);
    fitAllToCamera(unfoldCam, unfoldThree, unfoldTarget);

    // 轨道控制器 (左右各自独立)
    const origOrbit = createOrbitControls(dom.compareCanvasOriginal, origCam, origTarget);
    const unfoldOrbit = createOrbitControls(dom.compareCanvasUnfolded, unfoldCam, unfoldTarget);

    // 同步视角
    let syncEnabled = dom.compareSyncToggle?.checked || false;
    const onSyncToggle = () => { syncEnabled = dom.compareSyncToggle.checked; };
    dom.compareSyncToggle?.addEventListener('change', onSyncToggle);

    const syncFromTo = (from, toCam, toOrbit) => {
      toOrbit.spherical.radius = from.spherical.radius;
      toOrbit.spherical.phi = from.spherical.phi;
      toOrbit.spherical.theta = from.spherical.theta;
      toOrbit.target.copy(from.target);
      toOrbit.updateCamera();
    };
    const origUpdateOrig = origOrbit.updateCamera;
    origOrbit.updateCamera = function() {
      origUpdateOrig();
      if (syncEnabled) syncFromTo(origOrbit, unfoldCam, unfoldOrbit);
    };
    const unfoldUpdateOrig = unfoldOrbit.updateCamera;
    unfoldOrbit.updateCamera = function() {
      unfoldUpdateOrig();
      if (syncEnabled) syncFromTo(unfoldOrbit, origCam, origOrbit);
    };

    // 渲染循环
    let rafId = null;
    const animate = () => {
      rafId = requestAnimationFrame(animate);
      origRenderer.render(origScene, origCam);
      unfoldRenderer.render(unfoldScene, unfoldCam);
    };
    animate();

    // resize
    const onResize = () => {
      const w = window.innerWidth / 2;
      const h = window.innerHeight;
      origCam.aspect = w / h; origCam.updateProjectionMatrix();
      unfoldCam.aspect = w / h; unfoldCam.updateProjectionMatrix();
      origRenderer.setSize(w, h);
      unfoldRenderer.setSize(w, h);
    };
    onResize(); // 初始化大小
    window.addEventListener('resize', onResize);

    // 关闭按钮
    const onClose = () => exitComparisonMode();
    dom.compareCloseBtn?.addEventListener('click', onClose);

    // 保存状态
    cmp.compareOrigGroup = originalThree;
    cmp.compareUnfoldGroup = unfoldThree;
    cmp.compareRendererOrig = origRenderer;
    cmp.compareRendererUnfold = unfoldRenderer;
    cmp.compareOverlay = {
      origScene, unfoldScene, origCam, unfoldCam, origOrbit, unfoldOrbit,
      rafId, onResize, onClose, onSyncToggle, holeMarkers, bendMarkers, lapMarkers,
      lapFaceMarkers,
    };
    cmp.nodeId = nodeId;
    cmp.comparisonMode = true;

    // 显示对比覆盖层
    dom.compareOverlay?.classList.remove('hidden');

    clearSelection();
    dom.propTitle.textContent = '对比视图';
    dom.propContent.innerHTML = '';

    // ---- 对比信息 ----
    const sec = document.createElement('div');
    sec.className = 'prop-section';
    const t = document.createElement('div'); t.className = 'sec-title'; t.textContent = '对比信息';
    sec.appendChild(t);
    sec.innerHTML += `<div class="prop-row"><span class="k">零件</span><span class="v">${appNode.name}</span></div>`;
    sec.innerHTML += `<div class="prop-row"><span class="k">左窗口</span><span class="v" style="color:#3b82f6;">原始模型</span></div>`;
    sec.innerHTML += `<div class="prop-row"><span class="k">右窗口</span><span class="v" style="color:#10b981;">展开模型</span></div>`;
    sec.innerHTML += `<div class="prop-row"><span class="k">操作</span><span class="v">勾选"同步视角"可同步旋转</span></div>`;
    dom.propContent.appendChild(sec);

    // ---- 孔图例 ----
    if (holeColorMap.size > 0) {
      const secLegend = document.createElement('div');
      secLegend.className = 'prop-section';
      const tL = document.createElement('div'); tL.className = 'sec-title';
      tL.textContent = `孔直径图例 (${holeColorMap.size} 种)`;
      secLegend.appendChild(tL);

      const legendBox = document.createElement('div');
      legendBox.style.cssText = 'display:grid;grid-template-columns:repeat(2,1fr);gap:4px 8px;font-size:11px;padding:4px 0;';
      [...holeColorMap.entries()].forEach(([d, color]) => {
        const item = document.createElement('div');
        item.style.cssText = 'display:flex;align-items:center;gap:6px;';
        const swatch = document.createElement('span');
        swatch.style.cssText = `display:inline-block;width:14px;height:14px;background:#${color.toString(16).padStart(6, '0')};border:1px solid #475569;border-radius:2px;`;
        const label = document.createElement('span');
        label.textContent = `Ø${d.toFixed(1)} mm`;
        item.appendChild(swatch);
        item.appendChild(label);
        legendBox.appendChild(item);
      });
      secLegend.appendChild(legendBox);
      dom.propContent.appendChild(secLegend);

      // 孔列表
      const secHoles = document.createElement('div');
      secHoles.className = 'prop-section';
      const tH = document.createElement('div'); tH.className = 'sec-title';
      tH.textContent = `孔列表 (${holeList.length})`;
      secHoles.appendChild(tH);

      const HOLE_TYPE_NAMES = { CircleType: '圆孔', WaistShapeType: '腰形', PolygonType: '多边形', PolygonSlotType: '多边形槽' };
      const tbl = document.createElement('table');
      tbl.className = 'prop-table';
      tbl.innerHTML = '<thead><tr><td>#</td><td>色</td><td>类型</td><td>Ø</td><td>L</td></tr></thead>';
      const tbody = document.createElement('tbody');
      holeList.forEach(h => {
        const tr = document.createElement('tr');
        const colorHex = h.color ? '#' + h.color.toString(16).padStart(6, '0') : '#94a3b8';
        tr.innerHTML = `<td>${h.idx}</td>`
          + `<td><span style="display:inline-block;width:12px;height:12px;background:${colorHex};border:1px solid #475569;border-radius:2px;"></span></td>`
          + `<td>${HOLE_TYPE_NAMES[h.type] || h.type}</td>`
          + `<td>${h.diameter?.toFixed(1) ?? '-'}</td>`
          + `<td>${h.length?.toFixed(1) ?? '-'}</td>`;
        tbody.appendChild(tr);
      });
      tbl.appendChild(tbody);
      secHoles.appendChild(tbl);
      dom.propContent.appendChild(secHoles);
    }

    // ---- 折弯受力面图例 (仅平弯) ----
    if (bendForceFaces.length > 0) {
      const upCount = bendForceFaces.filter(f => f.isUpper).length;
      const downCount = bendForceFaces.length - upCount;
      const secBend = document.createElement('div');
      secBend.className = 'prop-section';
      const bL = document.createElement('div'); bL.className = 'sec-title';
      bL.textContent = `折弯受力面 (仅平弯, ${bendForceFaces.length} 个)`;
      secBend.appendChild(bL);

      const legend = document.createElement('div');
      legend.style.cssText = 'font-size:11px;padding:4px 0;color:#94a3b8;';
      legend.innerHTML = `<span style="display:inline-block;width:10px;height:10px;background:#${BEND_FORCE_FACE_COLOR_UP.toString(16).padStart(6,'0')};vertical-align:middle;margin-right:4px;"></span>上表面 (${upCount})`
        + `&nbsp;&nbsp;<span style="display:inline-block;width:10px;height:10px;background:#${BEND_FORCE_FACE_COLOR_DOWN.toString(16).padStart(6,'0')};vertical-align:middle;margin-right:4px;"></span>下表面 (${downCount})`;
      secBend.appendChild(legend);

      // 折弯受力面列表
      const bH = document.createElement('div');
      bH.className = 'prop-label';
      bH.style.marginTop = '8px';
      bH.textContent = `受力面列表 (${BEND_FORCE_FACE_LEN}mm × ${feat?.width?.toFixed(1) ?? '-'}mm)`;
      secBend.appendChild(bH);

      const bTbl = document.createElement('table');
      bTbl.style.cssText = 'width:100%;border-collapse:collapse;font-size:12px;';
      const bThead = document.createElement('thead');
      bThead.innerHTML = '<tr style="background:#1e293b;color:#cbd5e1;">'
        + '<th style="padding:4px;border:1px solid #475569;">#</th>'
        + '<th style="padding:4px;border:1px solid #475569;">位置 X (mm)</th>'
        + '<th style="padding:4px;border:1px solid #475569;">角度 (°)</th>'
        + '<th style="padding:4px;border:1px solid #475569;">所在面</th>'
        + '</tr>';
      bTbl.appendChild(bThead);
      const bTbody = document.createElement('tbody');
      bendForceFaces.forEach(f => {
        const tr = document.createElement('tr');
        const colorHex = '#' + f.color.toString(16).padStart(6, '0');
        tr.innerHTML =
          `<td style="padding:4px;border:1px solid #475569;text-align:center;">${f.idx}</td>`
          + `<td style="padding:4px;border:1px solid #475569;text-align:center;">${(f.x ?? 0).toFixed(2)}</td>`
          + `<td style="padding:4px;border:1px solid #475569;text-align:center;">${((f.angle ?? 0) * 180 / Math.PI).toFixed(1)}</td>`
          + `<td style="padding:4px;border:1px solid #475569;text-align:center;"><span style="display:inline-block;width:10px;height:10px;background:${colorHex};border:1px solid #475569;border-radius:2px;vertical-align:middle;margin-right:4px;"></span>${f.isUpper ? '上表面' : '下表面'}</td>`;
        bTbody.appendChild(tr);
      });
      bTbl.appendChild(bTbody);
      secBend.appendChild(bTbl);
      dom.propContent.appendChild(secBend);
    }

    dom.status.textContent = `对比视图: ${appNode.name} — 左:原始  右:展开`;
    dom.status.style.color = '#6366f1';
  } catch (e) {
    alert('对比视图失败: ' + e.message);
    dom.status.textContent = `✗ 对比失败: ${e.message}`;
    dom.status.style.color = '#ef4444';
  } finally {
    dom.loadingOverlay.classList.add('hidden');
  }
}

// ============================================================
// 退出对比模式
// ============================================================
export function exitComparisonMode() {
  if (!cmp.comparisonMode) return;

  dom.compareOverlay?.classList.add('hidden');

  if (cmp.compareOverlay?.rafId) {
    cancelAnimationFrame(cmp.compareOverlay.rafId);
  }

  if (cmp.compareOverlay?.onResize) {
    window.removeEventListener('resize', cmp.compareOverlay.onResize);
  }
  dom.compareCloseBtn?.removeEventListener('click', cmp.compareOverlay?.onClose);
  dom.compareSyncToggle?.removeEventListener('change', cmp.compareOverlay?.onSyncToggle);

  if (cmp.compareRendererOrig) {
    cmp.compareRendererOrig.dispose();
    cmp.compareRendererOrig = null;
  }
  if (cmp.compareRendererUnfold) {
    cmp.compareRendererUnfold.dispose();
    cmp.compareRendererUnfold = null;
  }

  // 释放孔标记资源
  if (cmp.compareOverlay?.holeMarkers) {
    cmp.compareOverlay.holeMarkers.forEach(m => {
      m.geometry.dispose();
      m.material.dispose();
    });
  }

  // 释放折弯受力面标记资源
  if (cmp.compareOverlay?.bendMarkers) {
    cmp.compareOverlay.bendMarkers.forEach(m => {
      m.geometry.dispose();
      m.material.dispose();
    });
  }

  // 释放搭接线标记资源
  if (cmp.compareOverlay?.lapMarkers) {
    cmp.compareOverlay.lapMarkers.forEach(m => {
      m.geometry.dispose();
      m.material.dispose();
    });
  }

  // 释放搭接面边线标记资源
  if (cmp.compareOverlay?.lapFaceMarkers) {
    cmp.compareOverlay.lapFaceMarkers.forEach(m => {
      m.geometry.dispose();
      m.material.dispose();
    });
  }

  cmp.compareOrigGroup = null;
  cmp.compareUnfoldGroup = null;
  cmp.compareOverlay = null;
  cmp.nodeId = null;
  cmp.comparisonMode = false;

  renderModelOverview();
  dom.status.textContent = '已退出对比视图';
  dom.status.style.color = '#10b981';
}

// ============================================================
// 辅助函数
// ============================================================

// Fit-All (等轴测视角): 把整个模型完整显示在相机视口内, 同时返回目标点 (模型中心)
function fitAllToCamera(camera, obj, outTarget) {
  const box = new THREE.Box3().setFromObject(obj);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z);
  if (maxDim === 0) return;

  // 计算合适的相机距离 (考虑 FOV 和长宽比), 让模型占视口 80%
  const fov = camera.fov * Math.PI / 180;
  const aspect = camera.aspect;
  const fitDistance = (maxDim / 2) / Math.tan(fov / 2) / Math.max(aspect, 0.5) * 1.2;

  // 等轴测视角: 方位角 45°, 俯角 35.264° (即 atan(1/sqrt(2)))
  const az = Math.PI / 4;                  // 45°
  const el = Math.atan(1 / Math.SQRT2);   // ≈ 35.264°
  const dir = new THREE.Vector3(
    Math.cos(el) * Math.cos(az),
    Math.cos(el) * Math.sin(az),
    Math.sin(el),
  );

  camera.position.copy(center).addScaledVector(dir, fitDistance);
  camera.up.set(0, 0, 1);
  camera.lookAt(center);
  camera.near = maxDim * 0.001;
  camera.far = maxDim * 1000;
  camera.updateProjectionMatrix();

  if (outTarget) outTarget.copy(center);
}

// 简化版轨道控制器 (传入 target 模型中心)
// 使用 Z-up 球坐标 (与 camera.up = (0,0,1) 一致)
function createOrbitControls(canvas, camera, target) {
  let isRotating = false, isPanning = false;
  let lastX, lastY;
  if (!target) target = new THREE.Vector3(0, 0, 0);

  // Z-up 球坐标: phi=0 → +Z, phi=PI/2 → XY 平面
  // theta: XY 平面内的方位角 (从 +Y 开始, 朝 +X 方向增加)
  function sphericalFromOffset(offset) {
    const r = offset.length();
    const phi = Math.acos(Math.max(-1, Math.min(1, offset.z / Math.max(r, 1e-9))));
    const theta = Math.atan2(offset.x, offset.y);
    return { radius: r, phi, theta };
  }
  function offsetFromSpherical(sph) {
    const r = sph.radius;
    const sp = Math.sin(sph.phi);
    return new THREE.Vector3(
      r * sp * Math.sin(sph.theta),  // x
      r * sp * Math.cos(sph.theta),  // y
      r * Math.cos(sph.phi)           // z
    );
  }

  const initial = sphericalFromOffset(camera.position.clone().sub(target));
  const spherical = { radius: initial.radius, phi: initial.phi, theta: initial.theta };

  function updateCamera() {
    const offset = offsetFromSpherical(spherical);
    camera.position.copy(target.clone().add(offset));
    camera.lookAt(target);
  }

  canvas.addEventListener('mousedown', (e) => {
    if (e.button === 0) isRotating = true;
    if (e.button === 2 || e.button === 1) isPanning = true;
    lastX = e.clientX; lastY = e.clientY;
    e.preventDefault();
  });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('mousemove', (e) => {
    if (!isRotating && !isPanning) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    if (isRotating) {
      // 鼠标右拖 -> 视角右移 (场景左转); 鼠标下拖 -> 相机抬高 (phi 减小)
      spherical.theta += dx * 0.005;
      spherical.phi -= dy * 0.005;
      spherical.phi = Math.max(0.1, Math.min(Math.PI - 0.1, spherical.phi));
      updateCamera();
    }
    if (isPanning) {
      // 使用相机的实际右向量和上向量 (屏幕空间), 不是世界 up
      camera.updateMatrixWorld();
      const right = new THREE.Vector3();
      const up = new THREE.Vector3();
      camera.matrixWorld.extractBasis(right, up, new THREE.Vector3());
      const panSpeed = spherical.radius * 0.002;
      target.add(right.multiplyScalar(-dx * panSpeed));
      target.add(up.multiplyScalar(dy * panSpeed));
      updateCamera();
    }
  });
  window.addEventListener('mouseup', () => { isRotating = false; isPanning = false; });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1.1 : 0.9;
    spherical.radius *= factor;
    spherical.radius = Math.max(1, Math.min(1e5, spherical.radius));
    updateCamera();
  }, { passive: false });

  updateCamera();
  return { target, spherical, updateCamera };
}
