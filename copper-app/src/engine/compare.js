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
    // 保存重建后的 B-Rep shape，与网格坐标系一致（STEP 往返烘焙了变换）
    const originalBrepShape = parseResult.shapeNode.shape;
    // 提取所有面的类型信息到纯 JS 数组（避免 WASM 对象生命周期问题）
    // faceTypes[faceIdx] = { isPlane: bool, isCylinder: bool }
    let faceTypes = null;
    if (originalBrepShape && !originalBrepShape.isNull()) {
      try {
        const w = getWasm();
        const allFaces = w.Shape.findSubShapes(originalBrepShape,
          w.TopAbs_ShapeEnum.TopAbs_FACE);
        faceTypes = [];
        for (let i = 0; i < allFaces.length; i++) {
          const surface = w.Face.surface(allFaces[i]);
          faceTypes.push({
            isPlane: w.Transient.isInstance(surface, "Geom_Plane"),
            isCylinder: w.Transient.isInstance(surface, "Geom_CylindricalSurface"),
          });
        }
        console.log('[measure] B-Rep faces:', faceTypes.length,
          'planes:', faceTypes.filter(f => f.isPlane).length,
          'cylinders:', faceTypes.filter(f => f.isCylinder).length);
      } catch (e) {
        console.warn('[measure] 面类型提取失败:', e.message);
      }
    } else {
      console.warn('[measure] originalBrepShape is null');
    }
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

    // ---- 若有搭接线检测结果, 补 vecLapFace ----
    //   v1 零件: recomputeFeatureWithLaps 重算整个 feature (含 vecLapFace)
    //   V2 零件: 用 flatTransform 投影 3D 搭接边 → vecLapFace (不重算, 保留 V2 feature)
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
        if (feat?.flatTransform) {
          // V2/v2-flat: 用 flatTransform 计算 vecLapFace (保留原 V2 feature, 只补 vecLapFace)
          const { computeVecLapFaceForV2 } = await import('./lap-wire.js');
          const vecLapFace = await computeVecLapFaceForV2(feat, origBox);
          if (vecLapFace && vecLapFace.length > 0) {
            feat.vecLapFace = vecLapFace;
            cs.unfoldFeaturesCache.set(nodeId, feat);
            console.log('[compare] V2 vecLapFace:', vecLapFace.length);
          } else {
            console.log('[compare] V2 vecLapFace: 无搭接面');
          }
        } else {
          // v1: recomputeFeatureWithLaps 重算 feature (含 vecLapFace)
          const { recomputeFeatureWithLaps } = await import('./lap-wire.js');
          const newFeat = await recomputeFeatureWithLaps(stepBytes, origBox);
          if (newFeat) {
            feat = newFeat;
            cs.unfoldFeaturesCache.set(nodeId, newFeat);
            console.log('[compare] feature updated with lap faces:', newFeat.vecLapFace?.length || 0);
          } else {
            console.log('[compare] recomputeFeatureWithLaps returned null');
          }
        }
      } catch (e) {
        console.warn('[compare] vecLapFace computation failed:', e);
      }
    }

    // ---- 标注压铆 isclinching: 基于 vecLapFace 按 X 区间判定 (无搭接面则全 false) ----
    try {
      const { annotateHolesClinching } = await import('./lap-wire.js');
      annotateHolesClinching(feat);
      const clinchCount = (feat?.vecHole || []).filter(h => h.isclinching).length;
      console.log('[compare] annotated isclinching:', clinchCount, '/', feat?.vecHole?.length || 0,
        '(lapFaces:', feat?.vecLapFace?.length || 0, ')');
    } catch (e) {
      (feat?.vecHole || []).forEach(h => { h.isclinching = false; });
      console.warn('[compare] annotateHolesClinching failed:', e);
    }

    // ---- 收集孔信息 (单色标记, 不再按直径着色) ----
    const HOLE_MARKER_COLOR = 0x3b82f6; // 蓝色 - 所有孔统一颜色
    const holeList = [];
    if (feat?.vecHole?.length > 0) {
      feat.vecHole.forEach((h, i) => {
        const d = h.diameter ? Math.round(h.diameter * 10) / 10 : null;
        holeList.push({
          idx: i + 1,
          type: h.type,
          diameter: d,
          length: h.length,
          isclinching: !!h.isclinching,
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

    // ---- 展开模型保留原始颜色 (与原始模型一致, 不再覆盖灰色) ----
    // 孔标记 (圆柱) 使用 depthTest:false 始终显示在最上层, 颜色醒目不受影响

    // ---- 在展开模型上叠加孔标记 (统一蓝色) ----
    const holeMarkers = [];
    if (feat?.vecHole?.length > 0) {
      feat.vecHole.forEach(h => {
        const r = Math.max((h.diameter || 1) / 2, 0.5);
        // 圆柱高度 = 展开厚度, Z 范围 [0, thick]; openEnded=true 不生成顶/底盖, 只保留侧面壁
        const cylHeight = feat?.thick || 2;
        const cyl = new THREE.Mesh(
          new THREE.CylinderGeometry(r, r, cylHeight, 32, 1, true),
          new THREE.MeshBasicMaterial({
            color: HOLE_MARKER_COLOR, side: THREE.DoubleSide,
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
      console.log('[compare] hole markers added:', holeMarkers.length);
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
            transparent: true, opacity: 0.5,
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
      const tol = 5.0;  // mm 容差 (mesh 精度 + 搭接线可能略超出零件边界)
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
          // 要求所有顶点都在零件包围盒内 (否则是其他零件间的搭接, 距离较远)
          if (!lap.vertices.every(containsPoint)) return;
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

    // 相机 (三列布局: 两个 canvas + 图例面板, canvas 各占约 (100%-240px)/2)
    const canvasWidth = Math.max((window.innerWidth - 240) / 2, 100);
    const aspect = canvasWidth / window.innerHeight;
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

    // 渲染循环
    let rafId = null;
    const animate = () => {
      rafId = requestAnimationFrame(animate);
      origRenderer.render(origScene, origCam);
      unfoldRenderer.render(unfoldScene, unfoldCam);
    };
    animate();

    // CAD 模式标记 (需在 onResize 之前声明, 避免 TDZ)
    let cadMode = false;

    // resize (三列布局: 两个 canvas + 240px 图例面板)
    const onResize = () => {
      const w = Math.max((window.innerWidth - 240) / 2, 100);
      const h = window.innerHeight;
      origCam.aspect = w / h; origCam.updateProjectionMatrix();
      unfoldCam.aspect = w / h; unfoldCam.updateProjectionMatrix();
      origRenderer.setSize(w, h);
      unfoldRenderer.setSize(w, h);
      // CAD canvas 也会随 resize 重绘
      if (cadMode) { cadVB.w = 0; renderCad(); }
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
      rafId, onResize, onClose, holeMarkers, bendMarkers, lapMarkers,
      lapFaceMarkers, // onToggle3D/onToggleCAD 稍后补充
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
    sec.innerHTML += `<div class="prop-row"><span class="k">中窗口</span><span class="v" style="color:#10b981;">展开模型</span></div>`;
    sec.innerHTML += `<div class="prop-row"><span class="k">右面板</span><span class="v">标注颜色图例</span></div>`;
    dom.propContent.appendChild(sec);

    // ---- 右侧图例面板: 所有标注颜色说明 ----
    const hex = (c) => '#' + c.toString(16).padStart(6, '0');
    const legendItem = (color, text) => {
      const div = document.createElement('div');
      div.className = 'compare-legend-item';
      div.innerHTML = `<span class="compare-legend-swatch" style="background:${color}"></span><span>${text}</span>`;
      return div;
    };
    const legendEl = dom.compareLegend;
    if (legendEl) {
      legendEl.innerHTML = '';
      const title = document.createElement('div');
      title.className = 'compare-legend-title';
      title.textContent = '标注颜色图例';
      legendEl.appendChild(title);

      // 1. 孔标记
      const secHole = document.createElement('div');
      secHole.className = 'compare-legend-section';
      secHole.innerHTML = '<div class="compare-legend-section-title">孔标记</div>';
      secHole.appendChild(legendItem(hex(HOLE_MARKER_COLOR), `孔 (${holeList.length} 个)`));
      legendEl.appendChild(secHole);

      // 2. 折弯受力面
      if (bendForceFaces.length > 0) {
        const upCount = bendForceFaces.filter(f => f.isUpper).length;
        const downCount = bendForceFaces.length - upCount;
        const secBend = document.createElement('div');
        secBend.className = 'compare-legend-section';
        secBend.innerHTML = '<div class="compare-legend-section-title">折弯受力面 (仅平弯)</div>';
        secBend.appendChild(legendItem(hex(BEND_FORCE_FACE_COLOR_UP), `上表面 (${upCount} 个)`));
        secBend.appendChild(legendItem(hex(BEND_FORCE_FACE_COLOR_DOWN), `下表面 (${downCount} 个)`));
        legendEl.appendChild(secBend);
      }

      // 3. 搭接面边线
      if (lapFaceList.length > 0) {
        const topCount = lapFaceList.filter(f => f.isTop).length;
        const botCount = lapFaceList.length - topCount;
        const secLap = document.createElement('div');
        secLap.className = 'compare-legend-section';
        secLap.innerHTML = '<div class="compare-legend-section-title">搭接面边线</div>';
        secLap.appendChild(legendItem(hex(LAP_FACE_COLOR_TOP), `上表面 (${topCount} 组)`));
        secLap.appendChild(legendItem(hex(LAP_FACE_COLOR_BOT), `下表面 (${botCount} 组)`));
        legendEl.appendChild(secLap);
      }

      // 4. 原始模型搭接线
      if (lapMarkers.length > 0) {
        const secLapWire = document.createElement('div');
        secLapWire.className = 'compare-legend-section';
        secLapWire.innerHTML = '<div class="compare-legend-section-title">原始模型搭接线</div>';
        secLapWire.appendChild(legendItem(hex(CMP_LAP_CONFIG.tubeColor), `搭接线 (${lapMarkers.length} 条)`));
        legendEl.appendChild(secLapWire);
      }
    }

    // ---- 2D CAD 图纸视图 (SVG) ----
    const cadSvg = dom.compareCadSvg;
    // CAD 视图状态: viewBox 定义可视区域 (世界坐标, Y 轴向上)
    const cadVB = { x: 0, y: 0, w: 200, h: 100 };
    const L = feat?.length || 100;
    const W = feat?.width || 50;

    // SVG 命名空间
    const SVG_NS = 'http://www.w3.org/2000/svg';

    // 计算当前 zoom 因子: 屏幕像素 / 世界坐标单位
    function cadZoom() {
      const sw = cadSvg.clientWidth;
      return sw > 0 ? sw / cadVB.w : 1;
    }

    // 文字在世界坐标中的字号 (按零件长比例, 随缩放自然变化)
    function cadFontSize() {
      return Math.max(3, L * 0.025);
    }
    // 线宽在世界坐标中 (按零件长比例)
    function cadStrokeW(fraction = 0.002) {
      return Math.max(0.3, L * fraction);
    }

    // 保存 Y 方向尺寸标注偏移 (避免重叠)
    let yDimBottom = 0, yDimTop = 0;
    // 保存 X 方向尺寸标注偏移
    let xDimLeft = 0, xDimRight = 0;

    // 初始 Fit-All: 预留标注空间 (纯基于零件尺寸, 与容器大小无关)
    function cadFitAll() {
      const sw = cadSvg.clientWidth || 800;
      const sh = cadSvg.clientHeight || 500;
      const aspect = sw / sh;
      // 字号与 renderCad 一致: fs = L * 0.025
      const bendCount = (feat?.vecBend || []).filter(b => b.type === 'Flat').length;
      const holeCount = (feat?.vecHole || []).length;
      const lapCount = (feat?.vecLapFace || []).reduce((s, lf) => s + 2, 0);
      const fs = L * 0.025;
      // X 方向主要标注在左侧 (孔 Y 坐标), 右侧标注较少
      const annPadX = Math.max(L * 0.18, holeCount * fs * 2.5);
      // Y 方向标注在上下两侧 (孔 X / 折弯 / 搭接 / 总长总宽)
      const annLinesTop = bendCount + 1; // 折弯线 + 总长
      const annLinesBot = holeCount + 1; // 孔 X + 总宽
      const annPadY = Math.max(W * 0.2, Math.max(annLinesTop, annLinesBot) * fs * 2.5);
      const worldW = L + annPadX * 2;
      const worldH = W + annPadY * 2;
      const worldAspect = worldW / worldH;
      if (worldAspect > aspect) {
        cadVB.w = worldW;
        cadVB.h = worldW / aspect;
      } else {
        cadVB.h = worldH;
        cadVB.w = worldH * aspect;
      }
      cadVB.x = -(cadVB.w - L) / 2;
      cadVB.y = -(cadVB.h - W) / 2;
    }

    // SVG 元素工厂 (供 renderCad / addXDim / addYDim 共用)
    function svgEl(tag, attrs = {}, inner = '') {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null) el.setAttribute(k, String(v));
      }
      if (inner) el.textContent = inner;
      return el;
    }

    // 渲染 CAD
    function renderCad() {
      const sw = cadSvg.clientWidth;
      const sh = cadSvg.clientHeight;
      if (sw === 0 || sh === 0) return;
      if (cadVB.w === 0) cadFitAll();

      const fs = cadFontSize();
      const fsSmall = fs * 0.85;
      const fsBold = fs * 1.1;

      // 重置标注偏移
      yDimBottom = -L * 0.12;
      yDimTop = W + L * 0.12;
      xDimLeft = -W * 0.15;
      xDimRight = L + W * 0.15;

      // 构建 SVG 内容
      cadVB.h = cadVB.w * (sh / sw);
      cadSvg.setAttribute('viewBox', `${cadVB.x} ${cadVB.y} ${cadVB.w} ${cadVB.h}`);

      // 清空并重建
      while (cadSvg.firstChild) cadSvg.removeChild(cadSvg.firstChild);

      // ── defs: 箭头标记 ──
      const defs = svgEl('defs');
      const arrowSz = Math.max(fs * 0.55, 3);
      // 左箭头
      const mLeft = svgEl('marker', { id: 'cad-arr-l', markerWidth: arrowSz, markerHeight: arrowSz * 0.8,
        refX: 0, refY: arrowSz * 0.4, orient: 'auto-start-reverse' });
      mLeft.appendChild(svgEl('path', { d: `M${arrowSz},0 L0,${arrowSz * 0.4} L${arrowSz},${arrowSz * 0.8} Z`, fill: '#64748b' }));
      defs.appendChild(mLeft);
      // 右箭头
      const mRight = svgEl('marker', { id: 'cad-arr-r', markerWidth: arrowSz, markerHeight: arrowSz * 0.8,
        refX: arrowSz, refY: arrowSz * 0.4, orient: 'auto' });
      mRight.appendChild(svgEl('path', { d: `M0,0 L${arrowSz},${arrowSz * 0.4} L0,${arrowSz * 0.8} Z`, fill: '#64748b' }));
      defs.appendChild(mRight);
      cadSvg.appendChild(defs);

      // ── 主绘图组 (Y 轴向上) ──
      const mainG = svgEl('g', { transform: `matrix(1,0,0,-1,0,${W})` });
      cadSvg.appendChild(mainG);

      // ── 零件轮廓矩形 ──
      mainG.appendChild(svgEl('rect', {
        x: 0, y: 0, width: L, height: W,
        fill: 'none', stroke: '#1e293b', 'stroke-width': cadStrokeW(0.003),
      }));

      // ── 折弯线 ──
      //   仅平弯 (type=Flat) 在展开俯视图中显示为竖直线
      {
        const flatBends = (feat?.vecBend || []).filter(b => b.type === 'Flat');
        console.log('[CAD] 折弯线: 总数', (feat?.vecBend || []).length, 'Flat', flatBends.length,
          '各type:', (feat?.vecBend || []).map(b => b.type));
        flatBends.forEach((b, i) => {
          try {
            const bx = Number(b.x || 0);
            // V1 输出弧度, V2 输出角度; 统一转为角度显示
            const rawAngle = Number(b.angle || 0);
            const angle = feat?._source === 'v2' ? rawAngle : rawAngle * 180 / Math.PI;
            const hasAngle = angle !== 0;
            const isUp = hasAngle && angle > 0;
            const lw = cadStrokeW(0.002);

            // 折弯线
            const lineColor = hasAngle ? (isUp ? '#f97316' : '#ec4899') : '#94a3b8';
            mainG.appendChild(svgEl('line', {
              x1: bx, y1: 0, x2: bx, y2: W,
              stroke: lineColor, 'stroke-width': lw,
              'stroke-dasharray': `${L*0.015},${L*0.007},${L*0.005},${L*0.007}`,
                  }));
            // 受力方向 (仅角度非零)
            if (hasAngle) {
              const gText = svgEl('g', { transform: `scale(1,-1) translate(0,${-(W/2 + fsBold * 0.4)})` });
              gText.appendChild(svgEl('text', {
                x: bx, y: 0, 'font-size': fsBold, fill: isUp ? '#f97316' : '#ec4899',
                'text-anchor': 'middle', 'font-weight': 'bold'
              }, isUp ? '↑上' : '↓下'));
              mainG.appendChild(gText);
            }
            // 标注
            const angleStr = angle !== 0 ? `${Math.abs(angle).toFixed(1)}°` : '—';
            const rOuter = b.radius != null ? `R${Number(b.radius).toFixed(1)}` : '';
            const rInner = (b.minRadius != null) ? ` R内${Number(b.minRadius).toFixed(1)}` : '';
            const dimLabel = `B${i + 1} ∠${angleStr} ${rOuter}${rInner} X=${bx.toFixed(1)}`;
            addXDim(0, bx, yDimTop, dimLabel);
            yDimTop += fs * 2.2;
          } catch (e) { console.warn('[CAD] 折弯 B' + (i + 1) + ' 失败:', e, b); }
        });
      }

      // ── 圆孔 ──
      //   C++ 端 h.y 以板中心为原点 (范围 [-W/2, W/2])
      //   转为以板底边为原点的绝对 Y (范围 [0, W])
      {
        const halfW = W / 2;
        const holes = feat?.vecHole || [];
        // 孔 X 定位参考: 原点(0) 或指定折弯线 X
        const flatBendsForRef = (feat?.vecBend || []).filter(b => b.type === 'Flat');
        let holeRefX = 0, holeRefLabel = '';
        if (cadDimRef !== '_origin') {
          const bi = parseInt(cadDimRef.slice(1), 10);
          if (flatBendsForRef[bi]) {
            holeRefX = Number(flatBendsForRef[bi].x || 0);
            holeRefLabel = `B${bi + 1}`;
          }
        }
        console.log('[CAD] 圆孔: 总数', holes.length, '参考:', cadDimRef, 'refX:', holeRefX,
          '数据:', holes.map(h => ({x:h.x,y:h.y,d:h.diameter})));
        holes.forEach((h, i) => {
          try {
            const d = Number(h.diameter || 0);
            const r = d / 2;
            const hx = Number(h.x || 0);
            const hyRel = Number(h.y || 0);
            const hyAbs = hyRel + halfW;
            const lw = cadStrokeW(0.002);
            const halfCross = Math.max(1.2, fsSmall * 0.35);

            mainG.appendChild(svgEl('circle', {
              cx: hx, cy: hyAbs, r,
              fill: 'none', stroke: '#3b82f6',
              'stroke-width': lw
            }));
            mainG.appendChild(svgEl('line', {
              x1: hx - halfCross, y1: hyAbs, x2: hx + halfCross, y2: hyAbs,
              stroke: '#3b82f6', 'stroke-width': lw * 0.7,
                  }));
            mainG.appendChild(svgEl('line', {
              x1: hx, y1: hyAbs - halfCross, x2: hx, y2: hyAbs + halfCross,
              stroke: '#3b82f6', 'stroke-width': lw * 0.7,
                  }));
            // 直径标注: 显示在圆孔上方
            const dimLabelY = hyAbs + r + fs * 0.5;
            const gt = svgEl('g', { transform: `scale(1,-1) translate(0,${-dimLabelY})` });
            gt.appendChild(svgEl('text', {
              x: hx, y: 0, 'font-size': fsSmall, fill: '#3b82f6',
              'text-anchor': 'middle'
            }, `Ø${d.toFixed(1)}`));
            mainG.appendChild(gt);
            const dx = Math.abs(hx - holeRefX);
            const xLabel = holeRefLabel
              ? `H${i + 1} Δ${holeRefLabel}=${dx.toFixed(1)}`
              : `H${i + 1} X${hx.toFixed(1)}`;
            addXDim(holeRefX, hx, yDimBottom, xLabel);
            yDimBottom -= fs * 2.0;
            addYDim(0, hyAbs, xDimLeft, `H${i + 1} Y${hyAbs.toFixed(1)}`);
            xDimLeft -= fs * 2.0;
          } catch (e) { console.warn('[CAD] 孔 H' + (i + 1) + ' 失败:', e, h); }
        });
      }

      // ── 搭接面边线 ──
      {
        const laps = feat?.vecLapFace || [];
        console.log('[CAD] 搭接面: 总数', laps.length);
        laps.forEach((lf, li) => {
          [lf.x1, lf.x2].forEach((xVal, k) => {
            try {
              const xv = Number(xVal || 0);
              const lw = cadStrokeW(0.0015);
              mainG.appendChild(svgEl('line', {
                x1: xv, y1: 0, x2: xv, y2: W,
                stroke: lf.isTop ? '#06b6d4' : '#8b5cf6',
                'stroke-width': lw,
                'stroke-dasharray': `${L*0.01},${L*0.01}`,
                      }));
              if (lf.isTop) {
                addXDim(0, xv, yDimTop, `L${li + 1}.${k + 1} X=${xv.toFixed(1)}`);
                yDimTop += fs * 2.2;
              } else {
                addXDim(0, xv, yDimBottom, `L${li + 1}.${k + 1} X=${xv.toFixed(1)}`);
                yDimBottom -= fs * 2.2;
              }
            } catch (e) { console.warn('[CAD] 搭接面 L' + (li+1) + '.' + (k+1) + ' 失败:', e); }
          });
        });
      }

      // ── 总长/总宽尺寸 ──
      addXDim(0, L, yDimBottom - fs * 0.5, `总长 L=${L.toFixed(1)}`);
      addYDim(0, W, xDimLeft - fs * 0.5, `总宽 W=${W.toFixed(1)}`);

      // ── 坐标原点标记 ──
      // 红点直接在 mainG 的 (0,0) = 展开矩形的左下角
      mainG.appendChild(svgEl('circle', {
        cx: 0, cy: 0, r: Math.max(1.5, fs * 0.3), fill: '#ef4444'
      }));
      // 文字单独翻转 (mainG 已翻转 Y, 文字需再翻转回来可读)
      const ogText = svgEl('g', { transform: `scale(1,-1) translate(0,${-fsSmall * 0.3})` });
      ogText.appendChild(svgEl('text', {
        x: fs * 0.5, y: 0, 'font-size': fsSmall,
        fill: '#ef4444', 'text-anchor': 'start'
      }, 'O(0,0)'));
      mainG.appendChild(ogText);
    }

    // ── X 方向尺寸标注 (水平) ──
    function addXDim(x1, x2, yOffset, label) {
      const fs = cadFontSize();
      const lw = cadStrokeW(0.0015);
      const gap = Math.max(2.5, fs * 0.25);
      // 延伸线
      mainG().appendChild(svgEl('line', {
        x1, y1: 0, x2: x1, y2: yOffset,
        stroke: '#94a3b8', 'stroke-width': cadStrokeW(0.001),
      }));
      mainG().appendChild(svgEl('line', {
        x1: x2, y1: 0, x2: x2, y2: yOffset,
        stroke: '#94a3b8', 'stroke-width': cadStrokeW(0.001),
      }));
      // 尺寸线
      mainG().appendChild(svgEl('line', {
        x1, y1: yOffset, x2, y2: yOffset,
        stroke: '#64748b', 'stroke-width': lw,
        'marker-start': 'url(#cad-arr-l)', 'marker-end': 'url(#cad-arr-r)'
      }));
      // 文字 (un-flip)
      const sign = yOffset > 0 ? -1 : 1;
      const gt = svgEl('g', { transform: `scale(1,-1) translate(0,${-yOffset})` });
      gt.appendChild(svgEl('text', {
        x: (x1 + x2) / 2, y: sign * (gap + fs * 0.5),
        'font-size': fs, fill: '#334155', 'text-anchor': 'middle'
      }, label));
      mainG().appendChild(gt);
    }

    // ── Y 方向尺寸标注 (垂直) ──
    function addYDim(y1, y2, xOffset, label) {
      const fs = cadFontSize();
      const lw = cadStrokeW(0.0015);
      // 延伸线
      mainG().appendChild(svgEl('line', {
        x1: 0, y1: y1, x2: xOffset, y2: y1,
        stroke: '#94a3b8', 'stroke-width': cadStrokeW(0.001),
      }));
      mainG().appendChild(svgEl('line', {
        x1: 0, y1: y2, x2: xOffset, y2: y2,
        stroke: '#94a3b8', 'stroke-width': cadStrokeW(0.001),
      }));
      // 尺寸线
      mainG().appendChild(svgEl('line', {
        x1: xOffset, y1: y1, x2: xOffset, y2: y2,
        stroke: '#64748b', 'stroke-width': lw,
        'marker-start': 'url(#cad-arr-l)', 'marker-end': 'url(#cad-arr-r)'
      }));
      // 文字 (旋转 -90°)
      if (label) {
        const midY = (y1 + y2) / 2;
        const gt = svgEl('g', {
          transform: `scale(1,-1) translate(${xOffset},${-midY}) rotate(-90)`
        });
        gt.appendChild(svgEl('text', {
          x: 0, y: -(fs * 0.7), 'font-size': fs,
          fill: '#334155', 'text-anchor': 'middle'
        }, label));
        mainG().appendChild(gt);
      }
    }

    // 获取主绘图组的辅助函数
    function mainG() { return cadSvg.querySelector('g'); }

    // ── pan/zoom 交互 ──
    let cadDragging = false, cadLastX = 0, cadLastY = 0;
    cadSvg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      cadDragging = true;
      cadLastX = e.clientX; cadLastY = e.clientY;
      cadSvg.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    cadSvg.addEventListener('pointerup', (e) => {
      cadDragging = false;
      cadSvg.releasePointerCapture(e.pointerId);
    });
    cadSvg.addEventListener('pointermove', (e) => {
      if (!cadDragging) return;
      const dx = e.clientX - cadLastX;
      const dy = e.clientY - cadLastY;
      cadLastX = e.clientX; cadLastY = e.clientY;
      const scale = cadSvg.clientWidth / cadVB.w;
      cadVB.x -= dx / scale;
      cadVB.y -= dy / scale;
      renderCad();
    });
    cadSvg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = cadSvg.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      // 鼠标指向的世界坐标
      const wx = cadVB.x + (mx / cadSvg.clientWidth) * cadVB.w;
      const wy = cadVB.y + (my / cadSvg.clientHeight) * cadVB.h;
      const factor = e.deltaY > 0 ? 1.12 : 0.89;
      const newW = cadVB.w * factor;
      cadVB.w = Math.max(L * 0.15, Math.min(L * 15, newW));
      // 保持鼠标位置不变
      cadVB.x = wx - (mx / cadSvg.clientWidth) * cadVB.w;
      cadVB.y = wy - (my / cadSvg.clientHeight) * cadVB.h;
      renderCad();
    }, { passive: false });

    // ── 3D/CAD 切换 ──
    // 孔定位参考: '_origin' = 原点, 或折弯线索引 'b0','b1'...
    let cadDimRef = '_origin';
    const onToggle3D = () => {
      cadMode = false;
      dom.compareCanvasUnfolded.classList.remove('hidden');
      dom.compareCadSvg.classList.add('hidden');
      dom.compareView3DBtn.classList.add('active');
      dom.compareViewCADBtn.classList.remove('active');
      dom.compareDimRef.classList.add('hidden');
      dom.compareCadFitBtn.classList.add('hidden');
    };
    const onToggleCAD = () => {
      cadMode = true;
      dom.compareCanvasUnfolded.classList.add('hidden');
      dom.compareCadSvg.classList.remove('hidden');
      dom.compareView3DBtn.classList.remove('active');
      dom.compareViewCADBtn.classList.add('active');
      // 填充折弯线参考选项
      populateDimRefOptions();
      dom.compareDimRef.classList.remove('hidden');
      dom.compareCadFitBtn.classList.remove('hidden');
      cadVB.w = 0; // 触发重新 fit
      renderCad();
    };
    // 填充孔定位参考下拉选项
    const populateDimRefOptions = () => {
      const sel = dom.compareDimRef;
      if (!sel) return;
      sel.innerHTML = '<option value="_origin">原点 O(0,0)</option>';
      const flatBends = (feat?.vecBend || []).filter(b => b.type === 'Flat');
      flatBends.forEach((b, i) => {
        const bx = Number(b.x || 0);
        sel.innerHTML += `<option value="b${i}">折弯线 B${i + 1} (X=${bx.toFixed(1)})</option>`;
      });
      // 恢复之前的选择（如果该折弯线仍存在）
      const prevVal = sel.getAttribute('data-prev') || '_origin';
      const hasOption = sel.querySelector(`option[value="${prevVal}"]`);
      sel.value = hasOption ? prevVal : '_origin';
      cadDimRef = sel.value;
    };
    dom.compareDimRef?.addEventListener('change', () => {
      cadDimRef = dom.compareDimRef.value;
      dom.compareDimRef.setAttribute('data-prev', cadDimRef);
      renderCad();
    });
    dom.compareCadFitBtn?.addEventListener('click', () => {
      cadVB.w = 0; // 触发 fit-all
      renderCad();
    });
    dom.compareView3DBtn?.addEventListener('click', onToggle3D);
    dom.compareViewCADBtn?.addEventListener('click', onToggleCAD);

    // 补充 toggle 引用到 compareOverlay (供 exitComparisonMode 清理)
    if (cmp.compareOverlay) {
      cmp.compareOverlay.onToggle3D = onToggle3D;
      cmp.compareOverlay.onToggleCAD = onToggleCAD;
    }

    // ── 右窗格全屏/复原 ──
    const rightPane = dom.compareOverlay.querySelector('.compare-split > .compare-pane:nth-of-type(2)');
    let rightFullscreen = false;
    const enterFullscreen = () => {
      rightFullscreen = true;
      rightPane.classList.add('right-fullscreen');
      dom.compareFullscreenBtn.textContent = '⛶ 复原';
      dom.compareFullscreenBtn.classList.add('active');
      // 重新适配渲染器和 CAD 视图
      const w = rightPane.clientWidth, h = rightPane.clientHeight;
      unfoldRenderer.setSize(w, h);
      unfoldCam.aspect = w / Math.max(h, 1);
      unfoldCam.updateProjectionMatrix();
      if (cadMode) { cadVB.w = 0; renderCad(); }
    };
    const exitFullscreen = () => {
      rightFullscreen = false;
      rightPane.classList.remove('right-fullscreen');
      dom.compareFullscreenBtn.textContent = '⛶ 全屏';
      dom.compareFullscreenBtn.classList.remove('active');
      const w = rightPane.clientWidth, h = rightPane.clientHeight;
      unfoldRenderer.setSize(w, h);
      unfoldCam.aspect = w / Math.max(h, 1);
      unfoldCam.updateProjectionMatrix();
      if (cadMode) { cadVB.w = 0; renderCad(); }
    };
    const onToggleFullscreen = () => {
      rightFullscreen ? exitFullscreen() : enterFullscreen();
    };
    dom.compareFullscreenBtn?.addEventListener('click', onToggleFullscreen);

    // ESC 退出全屏
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && rightFullscreen) exitFullscreen();
    };
    document.addEventListener('keydown', onKeyDown);

    // 补充引用
    if (cmp.compareOverlay) {
      cmp.compareOverlay.onToggleFullscreen = onToggleFullscreen;
      cmp.compareOverlay.exitFullscreen = exitFullscreen;
      cmp.compareOverlay._onFullscreenKey = onKeyDown;
    }

    // ── 面到面测量功能 ──
    const measureRaycaster = new THREE.Raycaster();
    const measureMouse = new THREE.Vector2();
    let measureMode = false;
    let measurePickStep = 0;          // 0=未拾取, 1=已拾取第1个面等待第2个
    let measureFace1 = null;          // { type, point, normal, axis, radius, mesh }
    let measureHighlight1 = null;     // 高亮 mesh
    let measurePreviewLine = null;    // 预览线
    const measureResults = [];        // 所有已完成测量结果

    /**
     * 拾取面信息: 射线检测 + group 数组 → B-Rep Face 精确定类型
     *
     * 新思路 (彻底绕开 findFaceContainsPoint 坐标匹配问题):
     *   1. Three.js Raycaster → hit.faceIndex (三角形索引)
     *   2. group 数组 (纯数值) → faceIdx → allBrepFaces[faceIdx]
     *   3. wasm.Face.surface + Transient.isInstance → 精确判断平面/圆柱面
     *
     * 优势: group 数组是纯数值映射，100% 可靠；B-Rep Face 直接按索引取
     *
     * @returns { type: 'plane'|'cylinder', point, normal, axis?, radius?, faceMeshData?, faceIdx? } 或 null
     */
    function pickFace(clientX, clientY) {
      const rect = dom.compareCanvasOriginal.getBoundingClientRect();
      measureMouse.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      measureMouse.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      measureRaycaster.setFromCamera(measureMouse, origCam);
      const intersects = measureRaycaster.intersectObject(originalThree, true);
      if (intersects.length === 0) return null;

      const hit = intersects[0];
      const mesh = hit.object;
      const point = hit.point.clone();
      const geom = mesh.geometry;
      const faceMeshData = mesh.userData.faceMeshData;

      // ── 第1步: group 数组 → faceIdx (纯数值映射, 总是可靠) ──
      let faceIdx = -1;
      let groupInfo = '';
      if (faceMeshData?.group) {
        const indexPos = hit.faceIndex * 3;
        for (let i = 0; i < faceMeshData.group.length; i += 2) {
          const start = faceMeshData.group[i];
          const count = faceMeshData.group[i + 1];
          if (indexPos >= start && indexPos < start + count) {
            faceIdx = i / 2;
            groupInfo = `groups=${faceMeshData.group.length / 2} start=${start} count=${count}`;
            break;
          }
        }
      }
      console.log('[measure] hit faceIndex=', hit.faceIndex, 'faceIdx=', faceIdx,
        'faceTypes=', faceTypes ? faceTypes.length : 'null', groupInfo);

      // ── 第2步: faceTypes[faceIdx] → 精确面类型 (纯 JS, 无 WASM 生命周期问题) ──
      if (faceIdx >= 0 && faceTypes && faceIdx < faceTypes.length) {
        try {
          const typeInfo = faceTypes[faceIdx];
          console.log('[measure] faceIdx=', faceIdx, 'isPlane=', typeInfo.isPlane, 'isCylinder=', typeInfo.isCylinder);

          if (typeInfo.isCylinder) {
            const cylInfo = estimateCylinderFromMesh(geom, mesh.matrixWorld, point);
            if (cylInfo) {
              return {
                type: 'cylinder', point,
                normal: cylInfo.avgNormal,
                axis: cylInfo.axis,
                radius: cylInfo.radius,
                axisPoint: cylInfo.axisPoint,
                mesh, faceMeshData, faceIdx,
              };
            }
          } else if (typeInfo.isPlane) {
            const normal = new THREE.Vector3();
            if (hit.face) {
              normal.copy(hit.face.normal);
              normal.applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld)).normalize();
            }
            return { type: 'plane', point, normal, mesh, faceMeshData, faceIdx };
          }

          // 其他曲面类型, 暂按平面处理
          const normal = new THREE.Vector3();
          if (hit.face) {
            normal.copy(hit.face.normal);
            normal.applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld)).normalize();
          }
          return { type: 'plane', point, normal, mesh, faceMeshData, faceIdx };
        } catch (e) {
          console.warn('[measure] 面类型查找失败:', e.message);
        }
      }

      // ── 回退: 网格法向量采样 ──
      return pickFaceFromMesh(hit, mesh, point, geom);
    }

    /**
     * 从网格法向量估算圆柱面参数 (轴线 + 半径)
     */
    function estimateCylinderFromMesh(geom, worldMatrix, point) {
      const posAttr = geom.attributes.position;
      const normAttr = geom.attributes.normal;
      if (!posAttr || posAttr.count < 3) return null;
      const normalMatrix = new THREE.Matrix3().getNormalMatrix(worldMatrix);

      const box = new THREE.Box3().setFromObject(originalThree);
      const sampleRadius = box.getSize(new THREE.Vector3()).length() * 0.05;

      const normals = [];
      const tmpV = new THREE.Vector3();
      const tmpN = new THREE.Vector3();
      for (let i = 0; i < posAttr.count; i++) {
        tmpV.set(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
        tmpV.applyMatrix4(worldMatrix);
        if (tmpV.distanceTo(point) < sampleRadius) {
          if (normAttr) {
            tmpN.set(normAttr.getX(i), normAttr.getY(i), normAttr.getZ(i));
            tmpN.applyMatrix3(normalMatrix).normalize();
          }
          normals.push(tmpN.clone());
        }
      }

      if (normals.length < 3) return null;

      const avgNormal = new THREE.Vector3();
      normals.forEach(n => avgNormal.add(n));
      avgNormal.divideScalar(normals.length).normalize();

      // 圆柱轴线 = 法向量叉乘的平均
      const axis = new THREE.Vector3();
      for (let i = 0; i < normals.length; i++) {
        for (let j = i + 1; j < normals.length; j++) {
          const cross = normals[i].clone().cross(normals[j]);
          if (cross.lengthSq() > 1e-8) axis.add(cross.normalize());
        }
      }
      if (axis.lengthSq() < 1e-6) return null;
      axis.normalize();

      const radialDir = avgNormal.clone().sub(axis.clone().multiplyScalar(avgNormal.dot(axis))).normalize();
      const radius = point.clone().sub(point.clone().projectOnVector(axis)).length();
      const axisPoint = point.clone().sub(radialDir.clone().multiplyScalar(radius));

      return { axis, avgNormal, radius, axisPoint };
    }

    /**
     * 回退: 纯网格法向量采样判断面类型
     */
    function pickFaceFromMesh(hit, mesh, point, geom) {
      const worldMatrix = mesh.matrixWorld;
      const normalMatrix = new THREE.Matrix3().getNormalMatrix(worldMatrix);
      const posAttr = geom.attributes.position;
      const normAttr = geom.attributes.normal;

      // 无 normal 属性时, 直接用 hit 面法向量 (平面)
      if (!normAttr) {
        const normal = hit.face
          ? hit.face.normal.clone().applyNormalMatrix(normalMatrix).normalize()
          : new THREE.Vector3(0, 0, 1).applyNormalMatrix(normalMatrix).normalize();
        return { type: 'plane', point, normal, mesh };
      }

      const normals = [];
      const box = new THREE.Box3().setFromObject(originalThree);
      const sampleRadius = box.getSize(new THREE.Vector3()).length() * 0.05;
      const tmpV = new THREE.Vector3();
      const tmpN = new THREE.Vector3();
      for (let i = 0; i < posAttr.count; i++) {
        tmpV.set(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
        tmpV.applyMatrix4(worldMatrix);
        if (tmpV.distanceTo(point) < sampleRadius) {
          tmpN.set(normAttr.getX(i), normAttr.getY(i), normAttr.getZ(i));
          tmpN.applyMatrix3(normalMatrix).normalize();
          normals.push(tmpN.clone());
        }
      }

      const avgNormal = new THREE.Vector3();
      normals.forEach(n => avgNormal.add(n));
      avgNormal.divideScalar(normals.length).normalize();

      if (normals.length < 3) {
        const normal = hit.face ? hit.face.normal.clone().applyNormalMatrix(normalMatrix).normalize() : avgNormal;
        return { type: 'plane', point, normal, mesh };
      }

      let variance = 0;
      normals.forEach(n => { variance += 1.0 - Math.abs(n.dot(avgNormal)); });
      variance /= normals.length;

      if (variance < 0.02) {
        return { type: 'plane', point, normal: avgNormal, mesh };
      }

      const cylInfo = estimateCylinderFromMesh(geom, worldMatrix, point);
      if (cylInfo) {
        return { type: 'cylinder', point, normal: cylInfo.avgNormal, axis: cylInfo.axis, radius: cylInfo.radius, axisPoint: cylInfo.axisPoint, mesh };
      }
      return { type: 'plane', point, normal: avgNormal, mesh };
    }

    /**
     * 创建高亮面 mesh (用线框包裹选中面)
     * 优先使用 B-Rep face range 精确高亮, 回退到距离选择
     */
    function createFaceHighlight(faceInfo, color = 0xff8800) {
      const mesh = faceInfo.mesh;
      const origGeom = mesh.geometry;
      const posAttr = origGeom.attributes.position;
      const worldMatrix = mesh.matrixWorld;
      const indexAttr = origGeom.index;

      const highlightPositions = [];

      // ── 优先: 使用 B-Rep face range 精确提取该面的所有三角形 ──
      if (faceInfo.faceMeshData && faceInfo.faceIdx >= 0) {
        const range = faceInfo.faceMeshData.getFaceRange(faceInfo.faceIdx);
        if (range) {
          // range.start / range.count 是 index 数组中的位置 (顶点索引位置, 非三角形索引)
          // 每 3 个顶点索引 = 1 个三角形
          for (let i = range.start; i < range.start + range.count; i += 3) {
            if (indexAttr) {
              const ia = indexAttr.getX(i);
              const ib = indexAttr.getX(i + 1);
              const ic = indexAttr.getX(i + 2);
              const va = new THREE.Vector3(posAttr.getX(ia), posAttr.getY(ia), posAttr.getZ(ia)).applyMatrix4(worldMatrix);
              const vb = new THREE.Vector3(posAttr.getX(ib), posAttr.getY(ib), posAttr.getZ(ib)).applyMatrix4(worldMatrix);
              const vc = new THREE.Vector3(posAttr.getX(ic), posAttr.getY(ic), posAttr.getZ(ic)).applyMatrix4(worldMatrix);
              highlightPositions.push(va.x, va.y, va.z, vb.x, vb.y, vb.z, vc.x, vc.y, vc.z);
            } else {
              const va = new THREE.Vector3(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i)).applyMatrix4(worldMatrix);
              const vb = new THREE.Vector3(posAttr.getX(i + 1), posAttr.getY(i + 1), posAttr.getZ(i + 1)).applyMatrix4(worldMatrix);
              const vc = new THREE.Vector3(posAttr.getX(i + 2), posAttr.getY(i + 2), posAttr.getZ(i + 2)).applyMatrix4(worldMatrix);
              highlightPositions.push(va.x, va.y, va.z, vb.x, vb.y, vb.z, vc.x, vc.y, vc.z);
            }
          }
        }
      }

      // ── 回退: 距离选择 (无 B-Rep 数据时) ──
      if (highlightPositions.length === 0) {
        const point = faceInfo.point;
        const box = new THREE.Box3().setFromObject(originalThree);
        const sampleRadius = box.getSize(new THREE.Vector3()).length() * 0.05;
        const tmpCenter = new THREE.Vector3();
        const triCount = indexAttr ? indexAttr.count : posAttr.count;
        for (let i = 0; i < triCount; i += 3) {
          const ia = indexAttr ? indexAttr.getX(i) : i;
          const ib = indexAttr ? indexAttr.getX(i + 1) : i + 1;
          const ic = indexAttr ? indexAttr.getX(i + 2) : i + 2;
          const va = new THREE.Vector3(posAttr.getX(ia), posAttr.getY(ia), posAttr.getZ(ia)).applyMatrix4(worldMatrix);
          const vb = new THREE.Vector3(posAttr.getX(ib), posAttr.getY(ib), posAttr.getZ(ib)).applyMatrix4(worldMatrix);
          const vc = new THREE.Vector3(posAttr.getX(ic), posAttr.getY(ic), posAttr.getZ(ic)).applyMatrix4(worldMatrix);
          tmpCenter.copy(va).add(vb).add(vc).divideScalar(3);
          if (tmpCenter.distanceTo(point) < sampleRadius) {
            highlightPositions.push(va.x, va.y, va.z, vb.x, vb.y, vb.z, vc.x, vc.y, vc.z);
          }
        }
      }

      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(highlightPositions, 3));
      const mat = new THREE.MeshBasicMaterial({
        color, wireframe: true, transparent: true, opacity: 0.6,
        depthTest: false, depthWrite: false,
      });
      const highlight = new THREE.Mesh(geom, mat);
      highlight.matrixAutoUpdate = false;
      highlight.matrix.identity();
      origScene.add(highlight);
      return highlight;
    }

    /**
     * 计算两个面之间的距离
     */
    function computeFaceDistance(f1, f2) {
      // 平面 ↔ 平面
      if (f1.type === 'plane' && f2.type === 'plane') {
        const n1 = f1.normal, n2 = f2.normal;
        const dot = Math.abs(n1.dot(n2));
        if (dot > 0.995) {
          // 平行平面: 垂直距离
          const d = Math.abs(f2.point.dot(n2) - f1.point.dot(n1));
          return { distance: d, label: `面面距离 = ${d.toFixed(2)} mm (平行)` };
        } else {
          // 非平行: 取两点直线距离
          const d = f1.point.distanceTo(f2.point);
          return { distance: d, label: `面面距离 = ${d.toFixed(2)} mm (非平行)` };
        }
      }

      // 圆柱面 ↔ 平面
      if (f1.type === 'cylinder' && f2.type === 'plane') {
        return cylPlaneDistance(f1, f2);
      }
      if (f1.type === 'plane' && f2.type === 'cylinder') {
        return cylPlaneDistance(f2, f1);
      }

      // 圆柱面 ↔ 圆柱面
      if (f1.type === 'cylinder' && f2.type === 'cylinder') {
        // 轴线平行时算轴距 - 半径和
        const dotAxes = Math.abs(f1.axis.dot(f2.axis));
        if (dotAxes > 0.99) {
          const axisDist = f1.axisPoint.distanceTo(f2.axisPoint.clone().projectOnPlane(f1.axis).add(f1.axisPoint.clone().projectOnVector(f1.axis)));
          const d = Math.abs(axisDist - f1.radius - f2.radius);
          return { distance: d, label: `孔间距 = ${d.toFixed(2)} mm (轴-轴 减半径)` };
        }
        const d = f1.point.distanceTo(f2.point);
        return { distance: d, label: `面面距离 = ${d.toFixed(2)} mm` };
      }

      const d = f1.point.distanceTo(f2.point);
      return { distance: d, label: `距离 = ${d.toFixed(2)} mm` };
    }

    function cylPlaneDistance(cyl, plane) {
      // 圆柱轴线到平面的距离 - 半径 = 孔壁到平面的最短距离
      const planeDist = cyl.axisPoint.dot(plane.normal) - plane.point.dot(plane.normal);
      const absDist = Math.abs(planeDist);
      const wallDist = absDist - cyl.radius;
      return {
        distance: wallDist,
        label: `孔壁->面 = ${wallDist.toFixed(2)} mm (轴心距 ${absDist.toFixed(2)} - R${cyl.radius.toFixed(2)})`,
      };
    }

    /**
     * 创建拟合几何可视化
     * - 圆柱面: 画轴线 (两端延伸) + 半径圆环
     * - 平面: 画平面矩形 + 法向量箭头
     */
    function createFitVisualization(faceInfo, color) {
      const group = new THREE.Group();
      const lineMat = new THREE.LineBasicMaterial({ color, depthTest: false });

      // 根据模型包围盒自适应可视化大小
      const box = new THREE.Box3().setFromObject(originalThree);
      const modelSize = box.getSize(new THREE.Vector3()).length();
      const visSize = modelSize * 0.15; // 平面矩形边长 / 法向量箭头长度

      if (faceInfo.type === 'cylinder') {
        const { axis, axisPoint, radius, point } = faceInfo;
        // 轴线长度: 根据模型大小和半径取较大值
        const len = Math.max(radius * 4, visSize * 0.5);
        const p1 = axisPoint.clone().add(axis.clone().multiplyScalar(len));
        const p2 = axisPoint.clone().sub(axis.clone().multiplyScalar(len));
        const axisGeom = new THREE.BufferGeometry().setFromPoints([p1, p2]);
        const axisLine = new THREE.Line(axisGeom, lineMat);
        axisLine.renderOrder = 3002;
        group.add(axisLine);

        // 半径圆环 (在交点处, 垂直于轴线)
        const radialDir = faceInfo.normal.clone().sub(axis.clone().multiplyScalar(faceInfo.normal.dot(axis))).normalize();
        const tangent = axis.clone().cross(radialDir).normalize();
        const circlePoints = [];
        const segs = 32;
        for (let i = 0; i <= segs; i++) {
          const a = (i / segs) * Math.PI * 2;
          const p = point.clone()
            .add(radialDir.clone().multiplyScalar(Math.cos(a) * radius))
            .add(tangent.clone().multiplyScalar(Math.sin(a) * radius));
          circlePoints.push(p);
        }
        const circleGeom = new THREE.BufferGeometry().setFromPoints(circlePoints);
        const circleLine = new THREE.Line(circleGeom, lineMat);
        circleLine.renderOrder = 3002;
        group.add(circleLine);

      } else if (faceInfo.type === 'plane') {
        // 平面矩形 (以交点为中心, 大小自适应)
        const n = faceInfo.normal;
        const size = visSize;
        let u;
        if (Math.abs(n.x) < 0.9) {
          u = new THREE.Vector3().crossVectors(n, new THREE.Vector3(1, 0, 0)).normalize();
        } else {
          u = new THREE.Vector3().crossVectors(n, new THREE.Vector3(0, 1, 0)).normalize();
        }
        const v = new THREE.Vector3().crossVectors(n, u).normalize();
        const p = faceInfo.point;
        const s = size / 2;
        const corners = [
          p.clone().add(u.clone().multiplyScalar(s)).add(v.clone().multiplyScalar(s)),
          p.clone().sub(u.clone().multiplyScalar(s)).add(v.clone().multiplyScalar(s)),
          p.clone().sub(u.clone().multiplyScalar(s)).sub(v.clone().multiplyScalar(s)),
          p.clone().add(u.clone().multiplyScalar(s)).sub(v.clone().multiplyScalar(s)),
          p.clone().add(u.clone().multiplyScalar(s)).add(v.clone().multiplyScalar(s)),
        ];
        const planeGeom = new THREE.BufferGeometry().setFromPoints(corners);
        const planeLine = new THREE.Line(planeGeom, lineMat);
        planeLine.renderOrder = 3002;
        group.add(planeLine);

        // 法向量箭头
        const arrowEnd = p.clone().add(n.clone().multiplyScalar(visSize * 0.3));
        const arrowGeom = new THREE.BufferGeometry().setFromPoints([p, arrowEnd]);
        const arrowLine = new THREE.Line(arrowGeom, lineMat);
        arrowLine.renderOrder = 3002;
        group.add(arrowLine);
      }

      group.userData.isFitViz = true;
      origScene.add(group);
      return group;
    }

    /**
     * 创建测量结果可视化 (线 + 两端标记 + 标签 + 拟合几何)
     */
    function createMeasureResult(p1, p2, label, face1Info, face2Info) {
      const group = new THREE.Group();

      // 模型大小 (用于自适应标记球大小)
      const box = new THREE.Box3().setFromObject(originalThree);
      const modelSize = box.getSize(new THREE.Vector3()).length();

      // 测量线
      const lineGeom = new THREE.BufferGeometry().setFromPoints([p1, p2]);
      const lineMat = new THREE.LineBasicMaterial({ color: 0xff3366, linewidth: 2, depthTest: false });
      const line = new THREE.Line(lineGeom, lineMat);
      line.renderOrder = 3000;
      group.add(line);

      // 两端标记球 (大小自适应)
      const sphereR = Math.max(modelSize * 0.005, 0.3);
      [p1, p2].forEach(p => {
        const sg = new THREE.SphereGeometry(sphereR, 12, 12);
        const sm = new THREE.MeshBasicMaterial({ color: 0xff3366, depthTest: false });
        const sphere = new THREE.Mesh(sg, sm);
        sphere.position.copy(p);
        sphere.renderOrder = 3001;
        group.add(sphere);
      });

      origScene.add(group);

      // 拟合几何可视化
      const fitVizs = [];
      if (face1Info) fitVizs.push(createFitVisualization(face1Info, 0xff8800));
      if (face2Info) fitVizs.push(createFitVisualization(face2Info, 0x00ff88));

      // HTML 标签
      const mid = p1.clone().add(p2).multiplyScalar(0.5);
      const labelEl = document.createElement('div');
      labelEl.className = 'measure-label';
      labelEl.textContent = label;
      labelEl.style.cssText = 'position:absolute;background:rgba(255,51,102,0.9);color:#fff;padding:2px 8px;border-radius:4px;font-size:12px;pointer-events:auto;cursor:pointer;z-index:1000;white-space:nowrap;';
      labelEl.title = '点击删除此测量';
      labelEl.addEventListener('click', () => {
        origScene.remove(group);
        lineGeom.dispose(); lineMat.dispose();
        group.children.forEach(c => { c.geometry?.dispose(); c.material?.dispose(); });
        fitVizs.forEach(fv => {
          origScene.remove(fv);
          fv.children.forEach(c => { c.geometry?.dispose(); c.material?.dispose(); });
        });
        labelEl.remove();
        const idx = measureResults.indexOf(result);
        if (idx >= 0) measureResults.splice(idx, 1);
      });
      dom.compareOverlay.appendChild(labelEl);

      const result = { group, labelEl, mid, fitVizs };
      measureResults.push(result);
      return result;
    }

    // 更新标签位置 (每帧)
    function updateMeasureLabels() {
      measureResults.forEach(r => {
        const v = r.mid.clone().project(origCam);
        const rect = dom.compareCanvasOriginal.getBoundingClientRect();
        const x = (v.x * 0.5 + 0.5) * rect.width + rect.left;
        const y = (-v.y * 0.5 + 0.5) * rect.height + rect.top;
        r.labelEl.style.left = `${x}px`;
        r.labelEl.style.top = `${y}px`;
      });
    }

    // 原始 canvas 点击事件 (测量模式)
    const onMeasureClick = (e) => {
      if (!measureMode) return;
      const faceInfo = pickFace(e.clientX, e.clientY);
      if (!faceInfo) {
        dom.status.textContent = '未拾取到面, 请点击模型表面';
        dom.status.style.color = '#f59e0b';
        return;
      }

      if (measurePickStep === 0) {
        // 第1个面
        measureFace1 = faceInfo;
        measureHighlight1 = createFaceHighlight(faceInfo);
        measurePickStep = 1;
        const typeStr = faceInfo.type === 'cylinder' ? `圆柱面 R${faceInfo.radius?.toFixed(2)}` : '平面';
        dom.status.textContent = `已选第1个面 (${typeStr}), 请点击第2个面`;
        dom.status.style.color = '#f59e0b';
      } else if (measurePickStep === 1) {
        // 第2个面
        const highlight2 = createFaceHighlight(faceInfo, 0x00ff88);
        const result = computeFaceDistance(measureFace1, faceInfo);
        createMeasureResult(measureFace1.point, faceInfo.point, result.label, measureFace1, faceInfo);

        // 清理高亮
        origScene.remove(measureHighlight1);
        measureHighlight1.geometry?.dispose();
        measureHighlight1.material?.dispose();
        origScene.remove(highlight2);
        highlight2.geometry?.dispose();
        highlight2.material?.dispose();

        dom.status.textContent = `${result.label} - 继续点击开始新测量, 或按 ESC 退出`;
        dom.status.style.color = '#10b981';

        measurePickStep = 0;
        measureFace1 = null;
        measureHighlight1 = null;
      }
    };

    // 鼠标移动预览
    const onMeasureMove = (e) => {
      if (!measureMode || measurePickStep !== 1) return;
      const faceInfo = pickFace(e.clientX, e.clientY);
      if (!faceInfo) return;

      // 更新预览线
      if (measurePreviewLine) {
        origScene.remove(measurePreviewLine);
        measurePreviewLine.geometry.dispose();
        measurePreviewLine.material.dispose();
      }
      const geom = new THREE.BufferGeometry().setFromPoints([measureFace1.point, faceInfo.point]);
      const mat = new THREE.LineDashedMaterial({ color: 0xff3366, dashSize: 2, gapSize: 1, transparent: true, opacity: 0.5, depthTest: false });
      const line = new THREE.Line(geom, mat);
      line.computeLineDistances();
      line.renderOrder = 2999;
      origScene.add(line);
      measurePreviewLine = line;

      // 实时显示距离
      const d = measureFace1.point.distanceTo(faceInfo.point);
      dom.status.textContent = `预览距离 = ${d.toFixed(2)} mm - 点击确认第2个面`;
      dom.status.style.color = '#f59e0b';
    };

    // 标签位置更新循环
    let measureLabelRaf = null;
    const measureLabelLoop = () => {
      measureLabelRaf = requestAnimationFrame(measureLabelLoop);
      updateMeasureLabels();
    };

    // 进入/退出测量模式
    const enterMeasureMode = () => {
      measureMode = true;
      measurePickStep = 0;
      measureFace1 = null;
      dom.compareMeasureBtn.classList.add('active');
      dom.compareMeasureBtn.textContent = '✓ 退出测量';
      origOrbit.enabled = false; // 禁用轨道控制, 避免冲突
      dom.compareCanvasOriginal.style.cursor = 'crosshair';
      dom.status.textContent = '测量模式: 点击模型表面选择第1个面 (圆柱面或平面)';
      dom.status.style.color = '#f59e0b';
      measureLabelLoop();
    };

    const exitMeasureMode = () => {
      measureMode = false;
      measurePickStep = 0;
      measureFace1 = null;
      dom.compareMeasureBtn.classList.remove('active');
      dom.compareMeasureBtn.textContent = '📏 测量';
      origOrbit.enabled = true;
      dom.compareCanvasOriginal.style.cursor = '';
      // 清理预览
      if (measurePreviewLine) {
        origScene.remove(measurePreviewLine);
        measurePreviewLine.geometry.dispose();
        measurePreviewLine.material.dispose();
        measurePreviewLine = null;
      }
      if (measureHighlight1) {
        origScene.remove(measureHighlight1);
        measureHighlight1.geometry?.dispose();
        measureHighlight1.material?.dispose();
        measureHighlight1 = null;
      }
      if (measureLabelRaf) {
        cancelAnimationFrame(measureLabelRaf);
        measureLabelRaf = null;
      }
      dom.status.textContent = measureResults.length > 0
        ? `已退出测量 (共 ${measureResults.length} 条结果)`
        : '已退出测量';
      dom.status.style.color = '#6366f1';
    };

    const onToggleMeasure = () => {
      if (measureMode) {
        exitMeasureMode();
      } else {
        // 如果已有测量结果, 再次点击则清除
        if (measureResults.length > 0) {
          measureResults.forEach(r => {
            origScene.remove(r.group);
            r.group.children.forEach(c => { c.geometry?.dispose(); c.material?.dispose(); });
            r.fitVizs?.forEach(fv => {
              origScene.remove(fv);
              fv.children.forEach(c => { c.geometry?.dispose(); c.material?.dispose(); });
            });
            r.labelEl.remove();
          });
          measureResults.length = 0;
          dom.status.textContent = '已清除所有测量结果';
          dom.status.style.color = '#6366f1';
        } else {
          enterMeasureMode();
        }
      }
    };

    dom.compareMeasureBtn?.addEventListener('click', onToggleMeasure);
    dom.compareCanvasOriginal.addEventListener('click', onMeasureClick);
    dom.compareCanvasOriginal.addEventListener('mousemove', onMeasureMove);

    // ESC 退出测量模式
    const onMeasureKey = (e) => {
      if (e.key === 'Escape' && measureMode) {
        e.stopPropagation();
        exitMeasureMode();
      }
    };
    document.addEventListener('keydown', onMeasureKey, true);

    // 保存引用供 exitComparisonMode 清理
    if (cmp.compareOverlay) {
      cmp.compareOverlay.onToggleMeasure = onToggleMeasure;
      cmp.compareOverlay.onMeasureClick = onMeasureClick;
      cmp.compareOverlay.onMeasureMove = onMeasureMove;
      cmp.compareOverlay.onMeasureKey = onMeasureKey;
      cmp.compareOverlay.measureLabelRaf = () => measureLabelRaf;
      cmp.compareOverlay.exitMeasureMode = exitMeasureMode;
      cmp.compareOverlay.clearMeasureResults = () => {
        measureResults.forEach(r => {
          origScene.remove(r.group);
          r.group.children.forEach(c => { c.geometry?.dispose(); c.material?.dispose(); });
          r.fitVizs?.forEach(fv => {
            origScene.remove(fv);
            fv.children.forEach(c => { c.geometry?.dispose(); c.material?.dispose(); });
          });
          r.labelEl.remove();
        });
        measureResults.length = 0;
      };
    }

    dom.status.textContent = `对比视图: ${appNode.name} - 左:原始  中:展开  右:图例`;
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
  // CAD toggle 事件清理
  if (cmp.compareOverlay?.onToggle3D) dom.compareView3DBtn?.removeEventListener('click', cmp.compareOverlay.onToggle3D);
  if (cmp.compareOverlay?.onToggleCAD) dom.compareViewCADBtn?.removeEventListener('click', cmp.compareOverlay.onToggleCAD);
  if (cmp.compareOverlay?.onToggleFullscreen) dom.compareFullscreenBtn?.removeEventListener('click', cmp.compareOverlay.onToggleFullscreen);
  if (cmp.compareOverlay?._onFullscreenKey) document.removeEventListener('keydown', cmp.compareOverlay._onFullscreenKey);
  // 测量功能清理
  if (cmp.compareOverlay?.exitMeasureMode) cmp.compareOverlay.exitMeasureMode();
  if (cmp.compareOverlay?.clearMeasureResults) cmp.compareOverlay.clearMeasureResults();
  if (cmp.compareOverlay?.onToggleMeasure) dom.compareMeasureBtn?.removeEventListener('click', cmp.compareOverlay.onToggleMeasure);
  if (cmp.compareOverlay?.onMeasureClick) dom.compareCanvasOriginal?.removeEventListener('click', cmp.compareOverlay.onMeasureClick);
  if (cmp.compareOverlay?.onMeasureMove) dom.compareCanvasOriginal?.removeEventListener('mousemove', cmp.compareOverlay.onMeasureMove);
  if (cmp.compareOverlay?.onMeasureKey) document.removeEventListener('keydown', cmp.compareOverlay.onMeasureKey, true);
  dom.compareMeasureBtn?.classList.remove('active');
  dom.compareMeasureBtn && (dom.compareMeasureBtn.textContent = '📏 测量');
  // 重置全屏状态
  const rightPane = dom.compareOverlay?.querySelector('.compare-split > .compare-pane:last-child');
  rightPane?.classList.remove('right-fullscreen');
  dom.compareFullscreenBtn && (dom.compareFullscreenBtn.textContent = '⛶ 全屏');
  dom.compareFullscreenBtn?.classList.remove('active');
  // 重置 CAD SVG 可见性
  dom.compareCadSvg?.classList.add('hidden');
  dom.compareCanvasUnfolded?.classList.remove('hidden');
  dom.compareView3DBtn?.classList.add('active');
  dom.compareViewCADBtn?.classList.remove('active');
  // 隐藏孔定位参考选择器及 Fit 按钮
  dom.compareDimRef?.classList.add('hidden');
  dom.compareCadFitBtn?.classList.add('hidden');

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
    camera.position.copy(target).add(offset);
    camera.lookAt(target);
  }
  updateCamera();

  let enabled = true;

  // 鼠标旋转
  canvas.addEventListener('pointerdown', (e) => {
    if (!enabled) return;
    if (e.button === 0) isRotating = true;
    if (e.button === 2 || e.button === 1) isPanning = true;
    lastX = e.clientX; lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!enabled || (!isRotating && !isPanning)) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    if (isRotating) {
      spherical.theta -= dx * 0.01;
      spherical.phi -= dy * 0.01;
      spherical.phi = Math.max(0.01, Math.min(Math.PI - 0.01, spherical.phi));
      updateCamera();
    }
    if (isPanning) {
      const panSpeed = spherical.radius * 0.001;
      const right = new THREE.Vector3();
      camera.getWorldDirection(right);
      right.cross(new THREE.Vector3(0, 0, 1)).normalize();
      const up = new THREE.Vector3(0, 0, 1);
      target.addScaledVector(right, -dx * panSpeed);
      target.addScaledVector(up, dy * panSpeed);
      updateCamera();
    }
  });
  canvas.addEventListener('pointerup', (e) => {
    isRotating = false; isPanning = false;
    canvas.releasePointerCapture(e.pointerId);
  });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  // 滚轮缩放
  canvas.addEventListener('wheel', (e) => {
    if (!enabled) return;
    e.preventDefault();
    const scale = e.deltaY > 0 ? 1.1 : 0.9;
    spherical.radius = Math.max(0.1, spherical.radius * scale);
    updateCamera();
  }, { passive: false });

  return {
    get target() { return target; },
    set enabled(v) { enabled = v; if (!v) { isRotating = false; isPanning = false; } },
    get enabled() { return enabled; },
    update: updateCamera,
  };
}