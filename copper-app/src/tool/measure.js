// ============================================================
// measure.js — 3D 测距工具 (两点距离, 循环测量, HTML 标签)
// 参考 chili3d/packages/app/src/commands/measure/length.ts
// ============================================================
import * as THREE from 'three';
import { state } from '../app/state.js';
import { dom } from '../app/dom.js';

const s = state;

let measuring = false;
let measureStep = 0;            // 0=未拾取, 1=已拾取第 1 点等待第 2 点
let measureP1 = null;
let measurePreviewLine = null;
let measurePreviewMarker = null;
let measureLabelLayer = null;
const measureResults = [];

// ============================================================
// raycast 到场景中的面 mesh, 返回世界坐标命中点
// ============================================================
function measureRaycast(clientX, clientY) {
  if (!s.rendererCtx || !s.currentModel) return null;
  const rect = dom.canvas3d.getBoundingClientRect();
  const mouse = new THREE.Vector2(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    -((clientY - rect.top) / rect.height) * 2 + 1
  );
  const raycaster = new THREE.Raycaster();
  raycaster.setFromCamera(mouse, s.rendererCtx.camera);
  const meshes = [];
  s.rendererCtx.scene.traverse(child => {
    if (child.isMesh && child.userData.nodeId) meshes.push(child);
  });
  const hits = raycaster.intersectObjects(meshes, false);
  return hits.length > 0 ? hits[0].point.clone() : null;
}

// ============================================================
// 创建固定像素大小的点 marker
// ============================================================
function createMeasurePoint(position, color = 0xff3366) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(position.toArray(), 3));
  const mat = new THREE.PointsMaterial({
    color, size: 10, sizeAttenuation: false,
    depthTest: false, transparent: true,
  });
  const points = new THREE.Points(geo, mat);
  points.renderOrder = 999;
  return points;
}

// ============================================================
// 创建测距线 (dashed=true 预览虚线, false 最终实线)
// ============================================================
function createMeasureLine(p1, p2, dashed = false) {
  const geo = new THREE.BufferGeometry().setFromPoints([p1, p2]);
  const mat = dashed
    ? new THREE.LineDashedMaterial({
        color: 0xff3366, dashSize: 0.5, gapSize: 0.3,
        depthTest: false, transparent: true,
      })
    : new THREE.LineBasicMaterial({
        color: 0xff3366, linewidth: 2,
        depthTest: false, transparent: true,
      });
  const line = new THREE.Line(geo, mat);
  line.renderOrder = 999;
  if (dashed) line.computeLineDistances();
  return line;
}

// ============================================================
// 3D 世界坐标 → 屏幕像素坐标
// ============================================================
function projectToScreen(point3D) {
  const v = point3D.clone().project(s.rendererCtx.camera);
  const rect = dom.canvas3d.getBoundingClientRect();
  return {
    x: (v.x * 0.5 + 0.5) * rect.width + rect.left,
    y: (-v.y * 0.5 + 0.5) * rect.height + rect.top,
    visible: v.z > -1 && v.z < 1,
  };
}

// ============================================================
// HTML 距离标签 (含删除按钮)
// ============================================================
function createMeasureLabel(text, anchor3D) {
  const el = document.createElement('div');
  el.className = 'measure-label';
  el.innerHTML = `<span class="txt">${text} mm</span><span class="del" title="删除此测量">×</span>`;
  el.dataset.ax = anchor3D.x;
  el.dataset.ay = anchor3D.y;
  el.dataset.az = anchor3D.z;
  return el;
}

function ensureMeasureLabelLayer() {
  if (!measureLabelLayer) {
    measureLabelLayer = document.createElement('div');
    measureLabelLayer.id = 'measureLabelLayer';
    measureLabelLayer.style.cssText =
      'position:fixed; top:0; left:0; width:0; height:0; pointer-events:none; z-index:50;';
    document.body.appendChild(measureLabelLayer);
  }
  return measureLabelLayer;
}

function updateMeasureLabels() {
  if (!measureLabelLayer || !s.rendererCtx) return;
  const labels = measureLabelLayer.querySelectorAll('.measure-label');
  labels.forEach(el => {
    const ax = parseFloat(el.dataset.ax);
    const ay = parseFloat(el.dataset.ay);
    const az = parseFloat(el.dataset.az);
    const screen = projectToScreen(new THREE.Vector3(ax, ay, az));
    if (screen.visible) {
      el.style.left = screen.x + 'px';
      el.style.top = screen.y + 'px';
      el.style.display = '';
    } else {
      el.style.display = 'none';
    }
  });
}

// ============================================================
// 处理一次点击 (测距模式下的状态机)
// ============================================================
export function handleMeasureClick(e) {
  const pt = measureRaycast(e.clientX, e.clientY);
  if (!pt) {
    dom.status.textContent = '📏 测距: 未命中模型表面, 请点击模型';
    dom.status.style.color = '#f59e0b';
    return;
  }

  if (measureStep === 0) {
    // ── 第 1 点 ──
    measureP1 = pt;
    measureStep = 1;
    measurePreviewMarker = createMeasurePoint(pt);
    s.rendererCtx.scene.add(measurePreviewMarker);
    measurePreviewLine = createMeasureLine(pt, pt, true);
    s.rendererCtx.scene.add(measurePreviewLine);
    dom.status.textContent = '📏 测距: 已拾取第 1 点, 移动鼠标预览, 点击第 2 点完成';
    dom.status.style.color = '#db2777';
  } else if (measureStep === 1) {
    // ── 第 2 点: 完成一次测量 ──
    const p1 = measureP1, p2 = pt;
    const distance = p1.distanceTo(p2);

    // 清除预览对象
    if (measurePreviewLine) {
      s.rendererCtx.scene.remove(measurePreviewLine);
      measurePreviewLine.geometry.dispose();
      measurePreviewLine.material.dispose();
      measurePreviewLine = null;
    }
    if (measurePreviewMarker) {
      s.rendererCtx.scene.remove(measurePreviewMarker);
      measurePreviewMarker.geometry.dispose();
      measurePreviewMarker.material.dispose();
      measurePreviewMarker = null;
    }

    // 添加最终结果
    const m1 = createMeasurePoint(p1);
    const m2 = createMeasurePoint(p2);
    const line = createMeasureLine(p1, p2, false);
    s.rendererCtx.scene.add(m1, m2, line);

    const mid = p1.clone().add(p2).multiplyScalar(0.5);
    const labelEl = createMeasureLabel(distance.toFixed(2), mid);
    ensureMeasureLabelLayer().appendChild(labelEl);

    // 删除按钮
    const result = { p1, p2, line, marker1: m1, marker2: m2, labelEl };
    labelEl.querySelector('.del').addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeMeasureResult(result);
    });
    measureResults.push(result);

    dom.status.textContent =
      `📏 距离 = ${distance.toFixed(2)} mm — 继续点击下一点开始新测量, 或按 ESC 退出`;
    dom.status.style.color = '#db2777';

    // 重置, 进入下一次测量 (循环模式)
    measureStep = 0;
    measureP1 = null;
  }
}

// ============================================================
// 删除/清除测量结果
// ============================================================
function removeMeasureResult(r) {
  s.rendererCtx.scene.remove(r.marker1, r.marker2, r.line);
  r.marker1.geometry.dispose(); r.marker1.material.dispose();
  r.marker2.geometry.dispose(); r.marker2.material.dispose();
  r.line.geometry.dispose(); r.line.material.dispose();
  r.labelEl.remove();
  const i = measureResults.indexOf(r);
  if (i >= 0) measureResults.splice(i, 1);
}

export function clearAllMeasureResults() {
  while (measureResults.length > 0) {
    removeMeasureResult(measureResults[0]);
  }
}

function clearMeasurePreview() {
  if (measurePreviewLine) {
    s.rendererCtx.scene.remove(measurePreviewLine);
    measurePreviewLine.geometry.dispose();
    measurePreviewLine.material.dispose();
    measurePreviewLine = null;
  }
  if (measurePreviewMarker) {
    s.rendererCtx.scene.remove(measurePreviewMarker);
    measurePreviewMarker.geometry.dispose();
    measurePreviewMarker.material.dispose();
    measurePreviewMarker = null;
  }
}

// ============================================================
// 进入/退出测距模式
// ============================================================
export function enterMeasureMode() {
  if (!s.currentModel) {
    dom.status.textContent = '请先加载模型再测距';
    dom.status.style.color = '#f59e0b';
    return;
  }
  measuring = true;
  measureStep = 0;
  measureP1 = null;
  dom.measureBtn.classList.add('active');
  dom.measureBtn.textContent = '✓ 退出测距';
  dom.canvas3d.style.cursor = 'crosshair';
  dom.status.textContent = '📏 测距: 点击模型表面拾取第 1 点 (ESC 退出)';
  dom.status.style.color = '#db2777';
}

export function exitMeasureMode() {
  measuring = false;
  measureStep = 0;
  measureP1 = null;
  clearMeasurePreview();
  dom.measureBtn.classList.remove('active');
  dom.measureBtn.textContent = '📏 测距';
  dom.canvas3d.style.cursor = '';
  dom.status.textContent =
    measureResults.length > 0
      ? `已退出测距 (共 ${measureResults.length} 条结果, 再次点击测距按钮可清除)`
      : '已退出测距';
  dom.status.style.color = '#6b7280';
}

export function isMeasuring() {
  return measuring;
}

// ============================================================
// 按钮点击: 进入 / 退出 / 清除
// ============================================================
dom.measureBtn.addEventListener('click', () => {
  if (!measuring) {
    if (measureResults.length > 0) {
      clearAllMeasureResults();
      dom.status.textContent = '已清除所有测量结果';
      dom.status.style.color = '#6b7280';
      return;
    }
    enterMeasureMode();
  } else {
    exitMeasureMode();
  }
});

// ESC 退出测距
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && measuring) exitMeasureMode();
});

// 鼠标移动: 更新预览线终点 + 实时距离
dom.canvas3d.addEventListener('pointermove', (e) => {
  if (!measuring || measureStep !== 1) return;
  const pt = measureRaycast(e.clientX, e.clientY);
  if (!pt) return;
  const positions = measurePreviewLine.geometry.attributes.position.array;
  positions[3] = pt.x;
  positions[4] = pt.y;
  positions[5] = pt.z;
  measurePreviewLine.geometry.attributes.position.needsUpdate = true;
  const d = measureP1.distanceTo(pt);
  dom.status.textContent = `📏 测距: 第 2 点预览距离 = ${d.toFixed(2)} mm — 点击确认`;
});

// 标签位置更新循环 (相机旋转/缩放时, HTML 标签跟随 3D 锚点)
function measureLabelLoop() {
  requestAnimationFrame(measureLabelLoop);
  updateMeasureLabels();
}
measureLabelLoop();
