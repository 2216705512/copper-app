// ============================================================
// export-feature.js - 零件结构化数据导出 (二维码 + JSON)
// ============================================================
// 职责:
//   1. 聚合零件所属的 9 类数据 (项目/装配/零件/规格/长度/孔/折弯/其他/工艺)
//   2. 生成紧凑 JSON (短字段名, 节省二维码容量)
//   3. 用本地内嵌的 nayuki qrcode-generator 生成二维码 (UTF-8 Byte mode 原生支持中文)
//   4. 若数据超容量, 降级为下载 JSON 文件
//
// 二维码容量 (ISO/IEC 18004 标准, Byte mode UTF-8):
//   Version 40 ECC=M: 2331 字节
//   Version 40 ECC=L: 2953 字节
// ============================================================

import { classifyState as cs } from '../app/state.js';
import { getAppNodeByNodeId } from '../pipeline/shape-bridge.js';
import { getWasm } from '../pipeline/wasm-parser.js';
import * as projectModel from '../ocaf/project-model.js';
import qrcodegen from './qrcode-generator.js';   // 本地内嵌, nayuki QR-Code-generator

// 常见铜材料密度表 (与 tree.js COPPER_MATERIALS 同步)
const COPPER_MATERIALS = [
  { name: '紫铜',     grade: 'T2',          density: 8.96 },
  { name: '紫铜',     grade: 'T3',          density: 8.89 },
  { name: '黄铜',     grade: 'H62',         density: 8.43 },
  { name: '黄铜',     grade: 'H68',         density: 8.50 },
  { name: '黄铜',     grade: 'H70',         density: 8.53 },
  { name: '青铜',     grade: 'QSn6.5-0.1',  density: 8.65 },
  { name: '青铜',     grade: 'QAl9-4',      density: 7.50 },
  { name: '铍铜',     grade: 'QBe2',        density: 8.23 },
  { name: '铜铁合金', grade: 'C19400',      density: 8.78 },
];

// 二维码容量上限 (ISO/IEC 18004 标准 Byte mode UTF-8)
const QR_MAX_BYTES_M = 2300;   // ECC=M 安全阈值 (标准 2331)
const QR_MAX_BYTES_L = 2900;   // ECC=L 安全阈值 (标准 2953)

let currentQrData = null;   // { partName, json, jsonSize, fitsInQr }

// ============================================================
// 装配体信息查询: 找出 nodeId 所属装配体, 返回 {tag, name}
// ============================================================
function findOwnerAssembly(nodeId) {
  const proj = projectModel.getCurrentProject();
  if (!proj) return null;
  for (const [tag, asm] of proj.assemblies) {
    if (asm && asm.appNodeRoot) {
      let found = false;
      (function walk(n) {
        if (found) return;
        if (n.nodeId === nodeId) { found = true; return; }
        if (n.children) n.children.forEach(walk);
      })(asm.appNodeRoot);
      if (found) return { tag, name: asm.name || `装配体${tag}` };
    }
  }
  return null;
}

// ============================================================
// 计算 STEP 几何体积 (mm³) -> 质量 (g)
// ============================================================
function computeShapeVolume(shape) {
  const wasm = getWasm();
  if (!shape) return 0;
  try {
    const solids = wasm.Shape.findSubShapes(shape, wasm.TopAbs_ShapeEnum.TopAbs_SOLID);
    if (!solids || solids.length === 0) return 0;
    let totalVol = 0;
    for (const solid of solids) {
      try {
        const topoSolid = wasm.TopoDS.solid(solid);
        totalVol += wasm.Solid.volume(topoSolid);
      } catch (e) { /* 跳过单个失败 */ }
    }
    return totalVol;
  } catch (e) {
    return 0;
  }
}

function computeMass(appNode) {
  if (!appNode?.shape) return { mass: 0, volume: 0, density: 0, materialName: '', materialGrade: '' };
  try {
    const volumeMm3 = computeShapeVolume(appNode.shape);
    const matGrade = cs.materialGrade || 'T2';
    const matInfo = COPPER_MATERIALS.find(m => m.grade === matGrade) || COPPER_MATERIALS[0];
    const density = matInfo.density;
    const volumeCm3 = volumeMm3 / 1000;
    const mass = volumeCm3 * density;
    return {
      mass: Math.round(mass * 100) / 100,
      volume: Math.round(volumeMm3 * 100) / 100,
      density,
      materialName: matInfo.name,
      materialGrade: matInfo.grade,
    };
  } catch (e) {
    return { mass: 0, volume: 0, density: 0, materialName: cs.material || '', materialGrade: cs.materialGrade || '' };
  }
}

// ============================================================
// 聚合 9 类结构化数据
// ============================================================
export function buildPartStructuredData(nodeId) {
  const appNode = getAppNodeByNodeId(nodeId);
  const proj = projectModel.getCurrentProject();
  const feat = cs.unfoldFeaturesCache?.get(nodeId);
  const classifyInfo = cs.partClassifyCache?.get(nodeId);
  const ownerAsm = findOwnerAssembly(nodeId);
  const massInfo = computeMass(appNode);

  // 1. 项目/工程信息
  const project = proj ? { n: proj.name, t: proj.updatedAt } : null;

  // 2. 装配体(设备)信息
  const assembly = ownerAsm ? { t: ownerAsm.tag, n: ownerAsm.name } : null;

  // 3. 零件信息
  const part = {
    n: appNode?.name || '(未命名)',
    m: massInfo.mass,
    mat: massInfo.materialName,
    g: massInfo.materialGrade,
  };

  // 4. 规格
  const spec = {
    tk: round2(feat?.thick ?? classifyInfo?.thick ?? 0),
    w: round2(feat?.width ?? classifyInfo?.width ?? 0),
  };

  // 5. 长度
  const length = round2(feat?.length ?? 0);

  // 6. 孔特征 [type, d, l, x, y, a]
  const HOLES_T = { CircleType: 1, WaistShapeType: 2, PolygonType: 3, PolygonSlotType: 4 };
  const holes = (feat?.vecHole || []).map(h => [
    HOLES_T[h.type] || 0,
    round2(h.diameter),
    round2(h.length),
    round2(h.x),
    round2(h.y),
    round2(h.angle),
  ]);

  // 7. 折弯特征 [type, angle, x] / 平弯额外追加 minRadius: [type, angle, x, minRadius]
  // 平弯 (type=1) 的 minRadius = 两个圆柱面中半径较小的 R 值
  // WASM 输出 type 首字母大写: "Flat"/"Vertical"/"Twist"
  const BEND_T = { Flat: 1, Vertical: 2, Twist: 3 };
  const bends = (feat?.vecBend || []).map(b => {
    const arr = [BEND_T[b.type] || 0, round2(b.angle), round2(b.x)];
    if (b.type === 'Flat') arr.push(round2(b.minRadius));
    return arr;
  });

  // 8. 其他特征 [isFillet, dim, locate]
  const CHAM_T = { BOTTOM_LEFT: 1, BOTTOM_RIGHT: 2, TOP_RIGHT: 3, TOP_LEFT: 4 };
  const others = (feat?.vecChamfer || []).map(c => [
    c.isFillet ? 1 : 0,
    round2(c.dim),
    CHAM_T[c.locate] || 0,
  ]);

  // 9. 工艺配置
  const up = proj?.unfoldParams || projectModel.DEFAULT_UNFOLD_PARAMS;
  const process = {
    fK: up.flatK, fR: up.flatR,
    vK: up.vertK, vR: up.vertR,
    tC: up.twistC,
  };

  return {
    v: 1,
    p: project,
    a: assembly,
    pt: part,
    sp: spec,
    L: length,
    h: holes,
    b: bends,
    o: others,
    pc: process,
  };
}

function round2(v) {
  if (v == null || isNaN(v)) return 0;
  return Math.round(v * 100) / 100;
}

// ============================================================
// 主入口: 打开导出弹窗
// ============================================================
export async function openQrExportModal(nodeId) {
  const data = buildPartStructuredData(nodeId);
  const jsonStr = JSON.stringify(data);
  const jsonBytes = new TextEncoder().encode(jsonStr).length;

  // 判断用哪种容错级别能装下, 都装不下则降级
  // qrcodegen 原生支持 UTF-8 Byte mode, 直接传 JSON 字符串即可
  let eccLevel = null;
  let eccName = '';
  if (jsonBytes <= QR_MAX_BYTES_M) {
    eccLevel = qrcodegen.QrCode.Ecc.MEDIUM;
    eccName = 'M(中)';
  } else if (jsonBytes <= QR_MAX_BYTES_L) {
    eccLevel = qrcodegen.QrCode.Ecc.LOW;
    eccName = 'L(低)';
  }

  currentQrData = {
    partName: data.pt.n,
    json: jsonStr,
    jsonSize: jsonBytes,
    fitsInQr: eccLevel !== null,
  };

  // 填标题
  const titleEl = document.getElementById('qrPartTitle');
  titleEl.textContent = `零件: ${data.pt.n}  ·  ${data.pt.mat} ${data.pt.g}  ·  ${data.L}×${data.sp.w}×${data.sp.tk} mm`;

  // 填 JSON 预览
  document.getElementById('qrJsonPreview').textContent = jsonStr;

  // 生成二维码
  const container = document.getElementById('qrCodeContainer');
  container.innerHTML = '';

  if (eccLevel !== null) {
    try {
      const qr = qrcodegen.QrCode.encodeText(jsonStr, eccLevel);
      const canvas = renderQrToCanvas(qr, 8, 4);   // 每模块8像素, 边距4模块
      container.appendChild(canvas);
      container.title = `${jsonBytes} 字节 · ECC=${eccName} · Version ${qr.version}`;
    } catch (err) {
      console.warn('QRCode 生成失败, 降级为下载:', err);
      renderQrError(container, jsonBytes, err);
      currentQrData.fitsInQr = false;
    }
  } else {
    renderQrOverflowWarning(container, jsonBytes);
  }

  document.getElementById('qrExportModal').classList.remove('hidden');
  document.getElementById('qrDownloadPng').disabled = !currentQrData.fitsInQr;
  document.getElementById('qrDownloadPng').style.opacity = currentQrData.fitsInQr ? '1' : '0.5';
}

// ============================================================
// 把 qrcodegen 的 QrCode 对象渲染到 Canvas
// (nayuki 库只输出 0/1 矩阵, 需自己画到 Canvas)
// ============================================================
function renderQrToCanvas(qr, scale, border) {
  const size = (qr.size + border * 2) * scale;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000000';
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (qr.getModule(x, y)) {
        ctx.fillRect((x + border) * scale, (y + border) * scale, scale, scale);
      }
    }
  }
  return canvas;
}

// 数据超容时的降级提示 UI
function renderQrOverflowWarning(container, jsonBytes) {
  const warn = document.createElement('div');
  warn.style.cssText = 'color:#ef4444;text-align:center;padding:40px 12px;font-size:13px;line-height:1.6;';
  warn.innerHTML = `⚠ 数据过大 (${jsonBytes} 字节)<br>`
    + `二维码容量上限 (M=${QR_MAX_BYTES_M} / L=${QR_MAX_BYTES_L} 字节)<br>`
    + `请使用下方"下载 JSON"按钮获取完整数据`;
  container.appendChild(warn);
}

// qrcodegen 抛错时的提示 UI
function renderQrError(container, jsonBytes, err) {
  const warn = document.createElement('div');
  warn.style.cssText = 'color:#ef4444;text-align:center;padding:30px 12px;font-size:13px;line-height:1.6;';
  const errMsg = String(err?.message || err).slice(0, 120);
  warn.innerHTML = `⚠ 二维码生成失败 (${jsonBytes} 字节)<br>`
    + `<span style="font-size:11px;color:#9ca3af;">错误: ${escapeHtmlSafe(errMsg)}</span><br>`
    + `请使用下方"下载 JSON"按钮获取完整数据`;
  container.appendChild(warn);
}

function escapeHtmlSafe(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  })[c]);
}

// ============================================================
// 关闭弹窗
// ============================================================
function closeQrExportModal() {
  document.getElementById('qrExportModal').classList.add('hidden');
  const container = document.getElementById('qrCodeContainer');
  if (container) container.innerHTML = '';
  currentQrData = null;
}

// ============================================================
// 下载 JSON 文件
// ============================================================
function downloadJson() {
  if (!currentQrData) return;
  const blob = new Blob([currentQrData.json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const safeName = (currentQrData.partName || 'part').replace(/[^\w\u4e00-\u9fa5-]/g, '_');
  a.download = `${safeName}_${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

// ============================================================
// 导出加工端逆向建模数据 (manufacture_feature.json 格式)
// 与 unfolder_Res/manufacture_feature.json 结构一致:
//   { length, width, thick, vecBend:[{type,angle,x,minRadius?}], vecHole, vecChamfer }
// 平弯 (type=Flat) 额外输出 minRadius = 两个圆柱面中半径较小的 R 值
// 浏览器无法直写服务器路径, 这里触发下载 (文件名: 零件名_manufacture_feature.json)
// ============================================================
export function exportManufactureFeatureJson(nodeId) {
  const feat = cs.unfoldFeaturesCache?.get(nodeId);
  if (!feat) {
    alert('请先展开此零件以生成制造特征');
    return;
  }
  const appNode = getAppNodeByNodeId(nodeId);
  // 确保 isclinching 字段存在 (compare.js 已基于搭接面 vecLapFace 标注; 未展开/无搭接面时兜底 false)
  (feat.vecHole || []).forEach(h => { if (h.isclinching == null) h.isclinching = false; });
  const out = {
    length: feat.length,
    width: feat.width,
    thick: feat.thick,
    vecBend: (feat.vecBend || []).map(b => {
      const o = { type: b.type, angle: b.angle, x: b.x };
      // 平弯额外输出 minRadius (两个圆柱面中半径较小的 R 值)
      if (b.type === 'Flat') o.minRadius = (b.minRadius != null ? b.minRadius : 0);
      return o;
    }),
    vecHole: feat.vecHole || [],
    vecChamfer: feat.vecChamfer || [],
  };
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  // 文件名: 零件名_manufacture_feature.json (与 downloadJson 同样的非法字符过滤)
  const safeName = (appNode?.name || 'part').replace(/[^\w\u4e00-\u9fa5-]/g, '_');
  a.download = `${safeName}_manufacture_feature.json`;
  a.click();
  URL.revokeObjectURL(url);
}

// ============================================================
// 导出零件 STEP 模型 (从 AppNode.shape 转换为 STEP 文本并下载)
// 装配体节点无独立 shape, 仅对零件节点可用
// ============================================================
export function exportStepModel(nodeId) {
  const appNode = getAppNodeByNodeId(nodeId);
  if (!appNode || !appNode.hasShape()) {
    alert('该节点无几何形状, 无法导出 STEP');
    return;
  }
  try {
    const wasm = getWasm();
    const stepText = wasm.Converter.convertToStep([appNode.shape]);
    if (!stepText) {
      alert('STEP 导出失败 (返回空)');
      return;
    }
    const blob = new Blob([stepText], { type: 'application/step' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeName = (appNode.name || 'part').replace(/[^\w\u4e00-\u9fa5-]/g, '_');
    a.download = `${safeName}.step`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    alert('STEP 导出失败: ' + (e?.message || e));
  }
}

// ============================================================
// 下载二维码 PNG
// ============================================================
function downloadPng() {
  if (!currentQrData?.fitsInQr) return;
  const container = document.getElementById('qrCodeContainer');
  const canvas = container.querySelector('canvas');
  if (!canvas) return;
  const url = canvas.toDataURL('image/png');
  const a = document.createElement('a');
  a.href = url;
  const safeName = (currentQrData.partName || 'part').replace(/[^\w\u4e00-\u9fa5-]/g, '_');
  a.download = `${safeName}_QR_${Date.now()}.png`;
  a.click();
}

// ============================================================
// 绑定事件 (只绑定一次)
// ============================================================
let eventsBound = false;
export function bindQrExportEvents() {
  if (eventsBound) return;
  eventsBound = true;
  document.getElementById('qrExportClose').addEventListener('click', closeQrExportModal);
  document.getElementById('qrDownloadJson').addEventListener('click', downloadJson);
  document.getElementById('qrDownloadPng').addEventListener('click', downloadPng);
  const toggle = document.getElementById('qrJsonToggle');
  const preview = document.getElementById('qrJsonPreview');
  let collapsed = false;
  toggle.addEventListener('click', () => {
    collapsed = !collapsed;
    preview.style.display = collapsed ? 'none' : 'block';
    toggle.textContent = collapsed ? '查看 JSON 数据 ▸' : '查看 JSON 数据 ▾';
  });
  document.getElementById('qrExportModal').addEventListener('click', (e) => {
    if (e.target.id === 'qrExportModal') closeQrExportModal();
  });
}
