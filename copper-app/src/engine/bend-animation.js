// ============================================================
// bend-animation.js — 折弯动画视图 (单 canvas + ShaderMaterial 变换链)
// ============================================================
// 着色器变换链设计 (N 折弯, max 16):
//   预计算: 对每个折弯 k (x排序), 计算 bEnd[k]=center+L/2 和 arcEndLocal[k]
//           (在 "bends 0..k-1 undone" 帧中的弧端 vec3)
//   链循环: 对每个 active 折弯 k (angle≠0 且 ox>bs):
//     1. undo bends 0..k-1 (ALL, 含 inactive, rotY(p-arcEndLocal[i],thi))
//     2. xShift=bEnd[k-1] 恢复 flat x
//     3. doBend(p, ox, center[k], th[k], R[k])
//     4. undo xShift
//     5. redo bends k-1..0 (rotY(p,-thj)+arcEndLocal[j])
//   inactive 折弯(angle=0)的 undo 是纯平移(arcEndLocal=(cLocal,0,0)), 不能 skip.
//   用户选的顺序只控制动画时间线, shader 始终按 x 排序施加.
// ============================================================
import * as THREE from 'three';
import { state, classifyState as cs, bendAnimState as bas } from '../app/state.js';
import { dom } from '../app/dom.js';
import { getAppNodeByNodeId } from '../pipeline/shape-bridge.js';
import { clearSelection, renderModelOverview } from '../ui/tree.js';

const MAX_BENDS = 16;

// ============================================================
// 着色器源码
// ============================================================

const BEND_HELPERS = `
// 绕 Y 轴旋转 (+X 转 +Z)
vec3 rotY(vec3 v, float a) {
  float c = cos(a), s = sin(a);
  return vec3(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}

// 在局部展开空间中折弯 (位置)
vec3 doBend(vec3 p, float origX, float centerX, float theta, float R) {
  if (abs(theta) < 0.001) return p;
  float absT = abs(theta);
  float flipZ = theta < 0.0 ? -1.0 : 1.0;
  float L = R * absT;
  float bs = centerX - L * 0.5;
  float be = centerX + L * 0.5;
  float pz = p.z * flipZ;
  if (origX <= bs) {
    return p;
  } else if (origX <= be) {
    float t = (origX - bs) / max(L, 0.0001);
    float a = t * absT;
    float sa = sin(a), ca = cos(a);
    return vec3(bs + (R - pz) * sa, p.y, (R * (1.0 - ca) + pz * ca) * flipZ);
  } else {
    float dx = origX - be;
    float st = sin(absT), ct = cos(absT);
    return vec3(bs + R * st + dx * ct - pz * st, p.y, (R * (1.0 - ct) + dx * st + pz * ct) * flipZ);
  }
}

// 在局部展开空间中折弯 (法线)
vec3 doBendNormal(vec3 n, float origX, float centerX, float theta, float R) {
  if (abs(theta) < 0.001) return n;
  float absT = abs(theta);
  float flipZ = theta < 0.0 ? -1.0 : 1.0;
  float L = R * absT;
  float bs = centerX - L * 0.5;
  float be = centerX + L * 0.5;
  float nz = n.z * flipZ;
  float alpha = 0.0;
  if (origX <= bs) return n;
  else if (origX <= be) { float t = (origX - bs) / max(L, 0.0001); alpha = t * absT; }
  else alpha = absT;
  float sa = sin(alpha), ca = cos(alpha);
  return vec3(n.x * ca - nz * sa, n.y, (n.x * sa + nz * ca) * flipZ);
}
`;

const BEND_UNIFORMS_DECL = `
uniform float uBendAngle[16];
uniform float uBendRadius[16];
uniform float uBendCenter[16];
uniform int uBendCount;
`;

// 预计算 + 施加折弯链 (位置 + 法线)
const BEND_APPLY = `
  // ---- 预计算 ----
  float bAbsT[16];
  float bFlipZ[16];
  float bL[16];
  float bBs[16];
  float bBe[16];
  vec3 arcEndLocal[16];
  float prevBEnd = 0.0;

  for (int k = 0; k < 16; k++) {
    if (k >= uBendCount) break;
    float r = max(uBendRadius[k], 0.01);
    bAbsT[k] = abs(uBendAngle[k]);
    bFlipZ[k] = uBendAngle[k] < 0.0 ? -1.0 : 1.0;
    bL[k] = r * bAbsT[k];
    bBs[k] = uBendCenter[k] - bL[k] * 0.5;
    bBe[k] = uBendCenter[k] + bL[k] * 0.5;
    float cLocal = uBendCenter[k] - prevBEnd;
    float bsLocal = cLocal - bL[k] * 0.5;
    arcEndLocal[k] = vec3(bsLocal + r * sin(bAbsT[k]), 0.0, r * (1.0 - cos(bAbsT[k])) * bFlipZ[k]);
    prevBEnd = bBe[k];
  }

  // ---- 施加每个 active 折弯 ----
  for (int k = 0; k < 16; k++) {
    if (k >= uBendCount) break;
    if (abs(uBendAngle[k]) < 0.001) continue;
    if (ox <= bBs[k]) continue;

    // undo bends 0..k-1 (ALL, 含 inactive)
    for (int i = 0; i < 16; i++) {
      if (i >= k) break;
      p = rotY(p - arcEndLocal[i], uBendAngle[i]);
      n = rotY(n, uBendAngle[i]);
    }

    // xShift 恢复 flat x
    float xShift = 0.0;
    if (k > 0) xShift = bBe[k - 1];
    p.x += xShift;

    // 施加折弯 k
    float rk = max(uBendRadius[k], 0.01);
    p = doBend(p, ox, uBendCenter[k], uBendAngle[k], rk);
    n = doBendNormal(n, ox, uBendCenter[k], uBendAngle[k], rk);

    // undo xShift
    p.x -= xShift;

    // redo bends k-1..0 (逆序)
    for (int j = 15; j >= 0; j--) {
      if (j >= k) continue;
      p = rotY(p, -uBendAngle[j]) + arcEndLocal[j];
      n = rotY(n, -uBendAngle[j]);
    }
  }
`;

// 注意: ShaderMaterial + GLSL3 时 three.js 自动添加:
//   #version 300 es, precision, modelMatrix/modelViewMatrix/projectionMatrix/viewMatrix,
//   normalMatrix, cameraPosition, in vec3 position, in vec3 normal, in vec2 uv
//   片段着色器: layout(location=0) out vec4 pc_fragColor; #define gl_FragColor pc_fragColor
// 此处只需声明自定义 uniform 和 varying
const FACE_VERT_SHADER = `
${BEND_UNIFORMS_DECL}

out vec3 vNormal;
out vec3 vWorldPos;

${BEND_HELPERS}

void main() {
  vec3 p = position;
  vec3 n = normal;
  float ox = position.x;

  ${BEND_APPLY}

  vec4 worldPos = modelMatrix * vec4(p, 1.0);
  vWorldPos = worldPos.xyz;
  vNormal = normalize(mat3(modelMatrix) * n);
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

const FACE_FRAG_SHADER = `
in vec3 vNormal;
in vec3 vWorldPos;

uniform vec3 uColor;
uniform vec3 uLightDir;
uniform vec3 uCameraPos;

layout(location = 0) out vec4 fragColor;

void main() {
  vec3 N = normalize(vNormal);
  if (!gl_FrontFacing) N = -N;
  vec3 L = normalize(uLightDir);
  float diff = max(dot(N, L), 0.0);
  float ambient = 0.3;
  vec3 lit = uColor * (ambient + diff * 0.7);
  vec3 V = normalize(uCameraPos - vWorldPos);
  vec3 H = normalize(L + V);
  float spec = pow(max(dot(N, H), 0.0), 32.0);
  vec3 final = lit + vec3(1.0, 0.85, 0.5) * spec * 0.3;
  fragColor = vec4(final, 1.0);
}
`;

// ============================================================
// 折弯机组件工厂
// 下模(V形槽)固定, 工件平移对准, 刀具上下运动
// ============================================================

/**
 * 创建下模 (V形槽在局部原点, 通过 group.position.x 定位)
 * V形开口角度 = bendAngleDeg, 铜排最常见90°
 */
function createDieGroup(L, W, T, bendAngleDeg) {
  const g = new THREE.Group();

  const alpha = Math.min(150, Math.max(30, bendAngleDeg || 90));
  const halfAlpha = alpha * Math.PI / 360;

  const V = Math.max(T * 6, 16);              // V形开口顶部宽度
  const vDepth = V / (2 * Math.tan(halfAlpha)); // V形深度
  const dieH = Math.max(vDepth * 1.3, 35);      // 下模总高
  const dieW = Math.max(L * 0.12, 18) / 5;          // 外侧支撑块宽 (缩窄至 1/5)
  const mat = new THREE.MeshBasicMaterial({ color: 0x475569 });

  const apexZ = -T / 2 - vDepth;          // V尖底 Z
  const baseZ = -T / 2 - dieH;            // 底面 Z
  const faceLen = Math.sqrt(V * V / 4 + vDepth * vDepth) * 1.02;
  const faceThick = Math.max(T * 2, 6);

  // 左V斜面: 从V尖底(0, apexZ) → 左上(-V/2, -T/2)
  const leftFace = new THREE.Mesh(new THREE.BoxGeometry(faceLen, W, faceThick), mat);
  leftFace.position.set(-V / 4, W / 2, apexZ + vDepth / 2);
  leftFace.rotation.y = +halfAlpha;
  g.add(leftFace);

  // 右V斜面: 从V尖底(0, apexZ) → 右上(+V/2, -T/2)
  const rightFace = new THREE.Mesh(new THREE.BoxGeometry(faceLen, W, faceThick), mat);
  rightFace.position.set(+V / 4, W / 2, apexZ + vDepth / 2);
  rightFace.rotation.y = -halfAlpha;
  g.add(rightFace);

  // 左支撑块
  const leftBlock = new THREE.Mesh(new THREE.BoxGeometry(dieW, W, dieH), mat);
  leftBlock.position.set(-V / 2 - dieW / 2, W / 2, baseZ + dieH / 2);
  g.add(leftBlock);

  // 右支撑块
  const rightBlock = new THREE.Mesh(new THREE.BoxGeometry(dieW, W, dieH), mat);
  rightBlock.position.set(+V / 2 + dieW / 2, W / 2, baseZ + dieH / 2);
  g.add(rightBlock);

  g.userData = { V, dieW, dieH, bendAngle: alpha };
  setupMachineMeshes(g);
  return g;
}

/**
 * 创建上模/折弯刀具 (V形刀尖, 与下模V形槽贴合)
 * 刀尖为外凸V字形: 两侧斜面 + 顶端圆角(半径=innerRadius)
 * 局部坐标系: V形尖端在 Z=-tipH, 刀体向 +Z 延伸
 */
function createPunchTool(W, T, innerRadius, bendAngleDeg) {
  const g = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial({ color: 0x3b82f6 });

  const R = Math.max(innerRadius, 0.5);
  // V形开口角 = 折弯角度 (常见90°), 冲头略小于凹模以贴合
  const alpha = Math.min(150, Math.max(30, bendAngleDeg || 90));
  const halfAlpha = alpha * Math.PI / 360;

  const bodyW = Math.max(R * 8, 30);    // 刀体宽度
  const bodyH = Math.max(T * 8, 40) * 4;    // 刀体高度 (V形以上部分), 放大4倍便于观察
  const tipH = (bodyW / 2) / Math.tan(halfAlpha);  // V形深度
  const faceLen = (bodyW / 2) / Math.sin(halfAlpha) * 1.02; // 斜面长度
  const faceThick = Math.max(T, 4);

  // 刀体 (宽矩形, 从 Z=0 向 +Z 延伸)
  const body = new THREE.Mesh(new THREE.BoxGeometry(bodyW, W, bodyH), mat);
  body.position.set(0, W / 2, bodyH / 2);
  g.add(body);

  // 左V斜面: 从刀体左下角 (-bodyW/2, 0) → V形尖端 (0, -tipH)
  const leftFace = new THREE.Mesh(new THREE.BoxGeometry(faceLen, W, faceThick), mat);
  leftFace.position.set(-bodyW / 4, W / 2, -tipH / 2);
  leftFace.rotation.y = +halfAlpha;
  g.add(leftFace);

  // 右V斜面: 从刀体右下角 (+bodyW/2, 0) → V形尖端 (0, -tipH)
  const rightFace = new THREE.Mesh(new THREE.BoxGeometry(faceLen, W, faceThick), mat);
  rightFace.position.set(+bodyW / 4, W / 2, -tipH / 2);
  rightFace.rotation.y = -halfAlpha;
  g.add(rightFace);

  // 刀尖圆角 (圆柱沿Y轴, 半径=R, 位于V形尖端 Z=-tipH)
  const tipRound = new THREE.Mesh(
    new THREE.CylinderGeometry(R, R, W, 24),
    mat,
  );
  tipRound.position.set(0, W / 2, -tipH);
  g.add(tipRound);

  g.userData = { bodyW, bodyH, tipW: bodyW, tipH, R, liftHeight: bodyH + tipH + R + 20 };
  g.visible = true;
  setupMachineMeshes(g);
  return g;
}

/** 设置机器 mesh 渲染属性: 无视锥剔除, 无深度测试, 高渲染优先级, 添加线框边 */
function setupMachineMeshes(root) {
  const edgeMat = new THREE.LineBasicMaterial({ color: 0x000000, linewidth: 2, depthTest: false });
  root.traverse(o => {
    if (o.isMesh) {
      o.frustumCulled = false;
      // depthTest=false 确保机器组件始终可见, 不被铜排遮挡
      if (o.material) {
        o.material.depthTest = false;
        o.material.depthWrite = false;
      }
      o.renderOrder = 500;
      // 添加黑色线框边使组件轮廓更清晰
      const edges = new THREE.EdgesGeometry(o.geometry);
      const line = new THREE.LineSegments(edges, edgeMat);
      line.frustumCulled = false;
      line.renderOrder = 501;
      line.raycast = () => {};
      o.add(line);
    }
  });
}

// ============================================================
// 折弯序号标签 (Canvas Sprite)
// ============================================================
function createBendLabelSprite(seqNum, T) {
  const canvas = document.createElement('canvas');
  const size = 128;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  // 圆形背景
  const cx = size / 2, cy = size / 2;
  const radius = size * 0.42;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = '#e2725b';  // 红铜色背景
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = size * 0.04;
  ctx.stroke();

  // 序号文字
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${size * 0.45}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(seqNum), cx, cy + size * 0.02);

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  const spriteMat = new THREE.SpriteMaterial({
    map: texture,
    depthTest: false,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(spriteMat);
  // 标签大小按板厚缩放
  const s = Math.max(T * 3, 8);
  sprite.scale.set(s, s, 1);
  sprite.renderOrder = 600;
  return sprite;
}

// ============================================================
// 进入折弯动画模式
// ============================================================
export async function enterBendAnimationMode(nodeId) {
  // ---- 前置检查 ----
  if (!cs.unfoldedStepCache?.has(nodeId)) {
    alert('请先展开此零件');
    return;
  }
  const feat = cs.unfoldFeaturesCache?.get(nodeId);
  if (!feat?.vecBend) {
    alert('缺少折弯特征数据');
    return;
  }

  // 收集 Flat 类型且 angle≠0 的折弯, 按 x 排序
  const allBends = feat.vecBend
    .filter(b => b.type === 'Flat' && b.angle !== 0)
    .sort((a, b) => (a.x || 0) - (b.x || 0));

  if (allBends.length === 0) {
    alert('没有可动画的平弯折弯 (Flat type, angle≠0)');
    return;
  }
  if (allBends.length > MAX_BENDS) {
    alert(`折弯数量 ${allBends.length} 超过上限 ${MAX_BENDS}, 仅取前 ${MAX_BENDS} 个`);
    allBends.length = MAX_BENDS;
  }
  if (allBends.length > 2) {
    alert('超过 2 个折弯的模型暂不支持折弯动画（多折弯变换链存在BUG）');
    return;
  }

  const appNode = getAppNodeByNodeId(nodeId);
  if (!appNode) { alert('未找到零件'); return; }

  dom.loadingOverlay.classList.remove('hidden');
  dom.loadingText.textContent = '进入折弯动画视图...';

  try {
    // ---- 程序化生成长方体作为折弯动画几何 ----
    // 用 feat 的展长/展宽/厚度生成简单长方体, 排除 STEP mesh 孔洞/复杂拓扑的干扰
    // 坐标系: X∈[0,length] (折弯方向), Y∈[0,width], Z∈[-T/2, T/2] (厚度, 中心在原点)
    // Z 中心在原点: shader 中 R=中性层半径, 半径=R-p.z, p.z=±T/2 -> 外/内半径
    const L = feat.length || 100;
    const W = feat.width || 50;
    const T = Math.max(feat.thick || 2, 0.5);
    // X 方向细分: 每 ~1mm 一段, 确保折弯弧内有足够顶点平滑变形
    const segX = Math.max(120, Math.ceil(L));
    const boxGeo = new THREE.BoxGeometry(L, W, T, segX, 1, 1);
    // X/Y 平移到 [0,L]×[0,W], Z 不平移保持 [-T/2, T/2] (与 webgl_bend.html 一致)
    boxGeo.translate(L / 2, W / 2, 0);

    const unfoldThree = new THREE.Group();
    const bendMesh = new THREE.Mesh(boxGeo, new THREE.MeshBasicMaterial()); // 占位, 后面替换为 bendMaterial
    // 折弯变形后包围盒不再准确, 禁用视锥体剔除防止旋转时消失
    bendMesh.frustumCulled = false;
    unfoldThree.add(bendMesh);

    // ---- 准备折弯数据 (x 排序, 存入 uniform 数组) ----
    // R = 中性层半径 = (外半径 + 内半径) / 2
    // shader 中 L = R * absT = 中性层弧长 (与 V2 展平 X 坐标一致)
    // 半径 = R - pz, p.z = ±T/2 -> 外/内半径 (对称, 与 webgl_bend.html 一致)
    const bends = allBends.map(b => {
      const angleRad = feat._source === 'v2' ? b.angle * Math.PI / 180 : b.angle;
      const R_outer = b.radius || b.minRadius || 1.0;
      const R_inner = b.minRadius || b.radius || 1.0;
      const R = Math.max((R_outer + R_inner) / 2, 0.01);
      return { angle: angleRad, radius: R, center: b.x || 0, innerRadius: R_inner };
    });

    const bendCount = bends.length;
    const bendAnglesFull = new Float32Array(MAX_BENDS);
    const bendRadii = new Float32Array(MAX_BENDS);
    const bendCenters = new Float32Array(MAX_BENDS);
    const bendAnglesCurrent = new Float32Array(MAX_BENDS); // 动画当前角度

    for (let i = 0; i < bendCount; i++) {
      bendAnglesFull[i] = bends[i].angle;
      bendRadii[i] = bends[i].radius;
      bendCenters[i] = bends[i].center;
    }

    // ---- 创建 ShaderMaterial ----
    const bendMaterial = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        uBendAngle: { value: bendAnglesCurrent },
        uBendRadius: { value: bendRadii },
        uBendCenter: { value: bendCenters },
        uBendCount: { value: bendCount },
        uColor: { value: new THREE.Color(0xffc107) },  // amber 黄, 与展开对比视图一致
        uLightDir: { value: new THREE.Vector3(1, 2, 1.5).normalize() },
        uCameraPos: { value: new THREE.Vector3() },
      },
      vertexShader: FACE_VERT_SHADER,
      fragmentShader: FACE_FRAG_SHADER,
      side: THREE.DoubleSide,
    });

    // ---- 替换 mesh 材质, 隐藏边线 ----
    unfoldThree.traverse(o => {
      if (o.isMesh) {
        o.material = bendMaterial;
      } else if (o.isLineSegments) {
        o.visible = false;
      }
    });

    // ---- 创建场景 ----
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xf5f7fa);

    // Pivot 组: 包裹工件, 负责 Y 旋转使受力面朝向刀具
    const workpiecePivot = new THREE.Group();
    workpiecePivot.add(unfoldThree);
    scene.add(workpiecePivot);

    // 灯光 (StandardMaterial 需要)
    const ambLight = new THREE.AmbientLight(0xffffff, 0.6);
    scene.add(ambLight);
    const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
    dirLight.position.set(200, 300, 400);
    scene.add(dirLight);
    const dirLight2 = new THREE.DirectionalLight(0xffffff, 0.4);
    dirLight2.position.set(-100, -150, -50);
    scene.add(dirLight2);
    // 半球光增加底部亮度
    const hemi = new THREE.HemisphereLight(0xddeeff, 0x8899aa, 0.4);
    scene.add(hemi);

    // ── 坐标轴 ──
    const axisLen = Math.max((feat.length || 100) * 0.15, 20);
    const axes = new THREE.AxesHelper(axisLen);
    axes.material.depthTest = false;
    axes.material.depthWrite = false;
    axes.renderOrder = 2000;
    scene.add(axes);

    // ── 折弯机可视化 ──
    // 取所有折弯角度的绝对值平均作为V形槽开口角 (铜排最常见90°)
    const avgBendDeg = bends.length > 0
      ? bends.reduce((s, b) => s + Math.abs(b.angle * 180 / Math.PI), 0) / bends.length
      : 90;
    // 下模和刀具固定位置, 工件平移使折弯线对准
    const dieCenterX = L / 2;
    const dieGroup = createDieGroup(L, W, T, avgBendDeg);
    dieGroup.position.x = dieCenterX;
    dieGroup.position.z = T / 2;  // V形口贴合零件下表面
    scene.add(dieGroup);

    // 上模/折弯刀具
    const punchGroup = createPunchTool(W, T, bends[0]?.innerRadius || 1.0, avgBendDeg);
    punchGroup.position.x = dieCenterX;
    punchGroup.position.y = 0;  // 内部组件已在 Y=W/2
    scene.add(punchGroup);

    // 工件原地, 不设额外平移
    // unfoldThree 保持原点; shader 在局部空间计算折弯链

    // 刀具待机位置幽灵 (半透明, 便于干涉检查)
    const punchGhost = punchGroup.clone(true);
    punchGhost.traverse(o => {
      if (o.isMesh) {
        o.material = o.material.clone();
        o.material.color.set(0x3b82f6);
        o.material.opacity = 0.2;
        o.material.transparent = true;
        o.material.depthWrite = false;
      }
      if (o.isLineSegments) o.visible = false;
    });
    punchGhost.renderOrder = 900;
    punchGhost.visible = false;
    scene.add(punchGhost);

    // ---- 动画播放顺序 ----
    // order[i] = bends 数组的索引, 定义动画顺序 (默认 x 排序)
    const order = bends.map((_, i) => i);

    // ── 折弯序号标签 (Sprite) ──
    const bendLabels = order.map((bendIdx, seqPos) => {
      const sprite = createBendLabelSprite(seqPos + 1, T);
      sprite.visible = true;
      scene.add(sprite);
      return { sprite, bendIdx, seqPos };
    });

    // ---- 相机 + 渲染器 ----
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1e6);
    camera.up.set(0, 0, 1);

    const renderer = new THREE.WebGLRenderer({ canvas: dom.bendCanvas, antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio);

    // Fit-All: 工件 [0,L], 下模固定在 dieCenterX
    const dieH_val = dieGroup.userData.dieH || 35;
    const dieW_val = dieGroup.userData.dieW || 20;
    const R_punch = Math.max(bends[0]?.innerRadius || 1.0, 0.5);
    const bodyH_val = Math.max(T * 10, 50);
    const tipH_val = R_punch * 2;
    const punchLift = bodyH_val + tipH_val + 20;

    // X: 工件 [0, L], 模具固定 dieCenterX, 覆盖面更广
    const boxMin = new THREE.Vector3(-dieW_val, -W * 0.1, -punchLift - dieH_val - 5);
    const boxMax = new THREE.Vector3(L + dieW_val, W * 1.1, punchLift + 5);
    const boxSize = new THREE.Vector3().subVectors(boxMax, boxMin);
    const boxCenter = new THREE.Vector3().addVectors(boxMin, boxMax).multiplyScalar(0.5);

    const maxDim = Math.max(boxSize.x, boxSize.y, boxSize.z);
    const fov = camera.fov * Math.PI / 180;
    const aspect = 1.5;
    const fitDistance = (maxDim / 2) / Math.tan(fov / 2) / Math.max(aspect, 0.5) * 4.0;  // 大系数容纳旋转

    const az = Math.PI / 4;
    const el = Math.atan(1 / Math.SQRT2);
    const dir = new THREE.Vector3(
      Math.cos(el) * Math.cos(az),
      Math.cos(el) * Math.sin(az),
      Math.sin(el),
    );
    camera.position.copy(boxCenter).addScaledVector(dir, fitDistance);
    camera.up.set(0, 0, 1);
    camera.lookAt(boxCenter);
    camera.near = maxDim * 0.001;
    camera.far = maxDim * 1000;
    camera.updateProjectionMatrix();

    const target = boxCenter.clone();

    // 轨道控制器
    const orbit = createOrbitControls(dom.bendCanvas, camera, target);

    // ---- 动画播放状态 ----
    const playback = {
      playing: false,
      oneShot: false,  // 单步动画标志: 完成一步后自动暂停
      step: 0,        // 当前正在 ramp up 的 order 索引 (0..order.length)
      progress: 0,    // 当前 step 内进度 0..1
      stepDuration: 1000, // ms per step
      lastTime: 0,
    };

    // 刀具始终在上方 (+Z), 圆角面朝向 -Z (向下)
    // 若第一刀受力面在下方 (angle<0), 翻转零件使受力面朝上
    // 用 pivot.scale.z 翻转 Z 代替 rotation.x=PI (避免 Y 轴错位)
    const firstBendIdx = order[0];
    const firstAngle = bendAnglesFull[firstBendIdx];
    const partFlipped = firstAngle < 0;

    // ---- 更新 uniform 角度 ----
    const APPROACH_RATIO = 0.3;
    function updateBendAngles() {
      for (let b = 0; b < bendCount; b++) {
        const timelinePos = order.indexOf(b);
        if (timelinePos < playback.step) {
          // 已完成: 全角度
          bendAnglesCurrent[b] = bendAnglesFull[b];
        } else if (timelinePos === playback.step && playback.step < order.length) {
          if (playback.progress < APPROACH_RATIO) {
            // 阶段1: 接近, 不折弯
            bendAnglesCurrent[b] = 0;
          } else {
            // 阶段2: 折弯
            const bendProgress = (playback.progress - APPROACH_RATIO) / (1 - APPROACH_RATIO);
            bendAnglesCurrent[b] = bendAnglesFull[b] * easeInOutQuad(bendProgress);
          }
        } else {
          // 未开始
          bendAnglesCurrent[b] = 0;
        }
      }
      bendMaterial.uniforms.uBendAngle.value = bendAnglesCurrent;
    }

    function easeInOutQuad(t) {
      return t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;
    }

    // ---- JS 精确复现 shader 变换链, 用于计算受力面定位 ----
    function rotY3(v, a) {
      const c = Math.cos(a), s = Math.sin(a);
      return { x: v.x * c + v.z * s, y: v.y, z: -v.x * s + v.z * c };
    }

    function doBend3(p, origX, centerX, theta, R) {
      if (Math.abs(theta) < 0.001) return { x: p.x, y: p.y, z: p.z };
      const absT = Math.abs(theta);
      const flipZ = theta < 0 ? -1 : 1;
      const L = R * absT;
      const bs = centerX - L * 0.5;
      const be = centerX + L * 0.5;
      const pz = p.z * flipZ;
      if (origX <= bs) {
        return { x: p.x, y: p.y, z: p.z };
      } else if (origX <= be) {
        const t = (origX - bs) / Math.max(L, 0.0001);
        const a = t * absT;
        const sa = Math.sin(a), ca = Math.cos(a);
        return {
          x: bs + (R - pz) * sa,
          y: p.y,
          z: (R * (1 - ca) + pz * ca) * flipZ,
        };
      } else {
        const dx = origX - be;
        const st = Math.sin(absT), ct = Math.cos(absT);
        return {
          x: bs + R * st + dx * ct - pz * st,
          y: p.y,
          z: (R * (1 - ct) + dx * st + pz * ct) * flipZ,
        };
      }
    }

    /**
     * 精确复现 shader 的 undo-apply-redo 链，变换单个点的位置。
     * 与 FACE_VERT_SHADER 中 BEND_APPLY 宏逻辑完全一致。
     */
    function transformShaderPoint(flatX, flatY, flatZ, centers, angles, radii, nBends) {
      let p = { x: flatX, y: flatY, z: flatZ };
      const ox = flatX;

      // 预计算 (与 shader 一致)
      let prevBEnd = 0;
      const bBs = [], bBe = [], arcEndLocal = [];
      for (let k = 0; k < nBends; k++) {
        const r = Math.max(radii[k], 0.01);
        const absT = Math.abs(angles[k]);
        const bL = r * absT;
        const flipZk = angles[k] < 0 ? -1 : 1;
        bBs[k] = centers[k] - bL * 0.5;
        bBe[k] = centers[k] + bL * 0.5;
        const cLocal = centers[k] - prevBEnd;
        const bsLocal = cLocal - bL * 0.5;
        arcEndLocal[k] = {
          x: bsLocal + r * Math.sin(absT),
          y: 0,
          z: r * (1 - Math.cos(absT)) * flipZk,
        };
        prevBEnd = bBe[k];
      }

      for (let k = 0; k < nBends; k++) {
        if (Math.abs(angles[k]) < 0.001) continue;
        if (ox <= bBs[k]) continue;

        // undo bends 0..k-1 (左到右, 与 shader 一致)
        for (let i = 0; i < k; i++) {
          p = rotY3(
            { x: p.x - arcEndLocal[i].x, y: p.y - arcEndLocal[i].y, z: p.z - arcEndLocal[i].z },
            angles[i],
          );
        }

        // xShift
        const xShift = k > 0 ? bBe[k - 1] : 0;
        p.x += xShift;

        // 施加折弯 k
        const rk = Math.max(radii[k], 0.01);
        p = doBend3(p, ox, centers[k], angles[k], rk);

        // undo xShift
        p.x -= xShift;

        // redo bends k-1..0 (右到左, 与 shader 一致)
        for (let j = k - 1; j >= 0; j--) {
          const r = rotY3(p, -angles[j]);
          p = { x: r.x + arcEndLocal[j].x, y: r.y + arcEndLocal[j].y, z: r.z + arcEndLocal[j].z };
        }
      }

      return p;
    }

    // ---- 渲染循环 ----
    let rafId = null;
    const animate = (time) => {
      rafId = requestAnimationFrame(animate);

      // 推进动画
      if (playback.playing && playback.step < order.length) {
        if (playback.lastTime === 0) playback.lastTime = time;
        const dt = time - playback.lastTime;
        playback.lastTime = time;
        playback.progress += dt / playback.stepDuration;
        if (playback.progress >= 1) {
          playback.progress = 0;
          playback.step++;
          if (playback.oneShot) {
            // 单步动画: 完成一步后自动暂停
            playback.playing = false;
            playback.oneShot = false;
            updatePlaybackUI();
          } else if (playback.step >= order.length) {
            playback.playing = false;
            playback.step = order.length; // 全部完成
            updatePlaybackUI();
          }
        }
      } else {
        playback.lastTime = 0;
      }

      updateBendAngles();
      bendMaterial.uniforms.uCameraPos.value.copy(camera.position);

      // ── 下模固定, 工件旋转+平移对准刀具 ──
      {
        // 刀具位置常量 (不随 step 变化)
        const liftHeight = punchGroup.userData.liftHeight || 70;
        const desiredContactZ = T;
        const tipH = punchGroup.userData.tipH || 10;
        const tipR = punchGroup.userData.R || 2;
        const tipBottom = tipH + tipR;
        const punchContactZ = desiredContactZ + tipBottom;
        const restZ = punchContactZ + liftHeight;

        if (playback.step < order.length) {
          const currentBendIdx = order[playback.step];
          const currentCenter = bendCenters[currentBendIdx];
          const currentAngle = bendAnglesFull[currentBendIdx];
          const isDown = currentAngle > 0;

          // 精确复现 shader 变换链, 计算受力面点位及法线方向
          const pzForce = isDown ? T / 2 : -T / 2;
          const transformed = transformShaderPoint(
            currentCenter, 0, pzForce,
            bendCenters, bendAnglesCurrent, bendRadii, bendCount,
          );
          const effX = transformed.x;
          const effZ = transformed.z;

          // 法线: 变换受力面邻近两点求局部 X 方向, 再 cross(Y, X) 得法线
          const eps = 0.01;
          const pNear = transformShaderPoint(
            currentCenter + eps, 0, pzForce,
            bendCenters, bendAnglesCurrent, bendRadii, bendCount,
          );
          const dX = pNear.x - effX;
          const dZ = pNear.z - effZ;
          const dLen = Math.sqrt(dX * dX + dZ * dZ);
          // cross(dX,Y)=(-dZ,0,dX) 始终指向原始+Z侧; 底面(isDown=false)需取反
          const nBase = dLen > 0 ? { x: -dZ / dLen, y: 0, z: dX / dLen } : { x: 0, y: 0, z: 1 };
          const nLocal = isDown ? nBase : { x: -nBase.x, y: 0, z: -nBase.z };

          // partFlipped 时初始 scaleZ=-1 翻转工件
          // 若 nEff.z 为负, rotY 会 ≈±180° 导致 X 轴反转 → 改为翻转 scaleZ
          let scaleZ = partFlipped ? -1 : 1;
          if (scaleZ * nLocal.z < 0) scaleZ *= -1;
          const nEff = { x: nLocal.x, y: 0, z: scaleZ * nLocal.z };
          const denom = Math.sqrt(nEff.x * nEff.x + nEff.z * nEff.z);
          const rotY = denom > 0 ? Math.atan2(-nEff.x, nEff.z) : 0;

          // 受力面局部坐标 (已含 pz 偏移, 不需要再加 T/2)
          const forceFace_local = effZ;

          // Pivot 策略: unfoldThree 偏移使受力面处于 pivot 原点
          const xL = effX;
          const zL = forceFace_local;
          unfoldThree.position.set(-xL, 0, -zL);

          // pivot Z 翻转 + Y 旋转
          workpiecePivot.scale.z = scaleZ;
          workpiecePivot.rotation.y = rotY;

          // pivot 平移到目标位置: 受力面在 pivot 原点 → 世界 (dieCenterX,*,desiredContactZ)
          workpiecePivot.position.set(dieCenterX, 0, desiredContactZ);

          // 刀具: X固定, Z只在固定区间运动
          punchGroup.position.x = dieCenterX;
          punchGroup.position.y = 0;
          punchGroup.scale.z = 1;

          punchGhost.position.set(dieCenterX, 0, restZ);
          punchGhost.scale.z = 1;
          punchGhost.visible = true;

          if (playback.playing) {
            if (playback.progress < APPROACH_RATIO) {
              const approach = playback.progress / APPROACH_RATIO;
              punchGroup.position.z = punchContactZ + liftHeight * (1 - approach);
            } else {
              punchGroup.position.z = punchContactZ;
            }
          } else {
            punchGroup.position.z = restZ;
          }
          punchGroup.visible = true;
        } else {
          // 动画结束: 刀具停在接触位置, 残影在待机位置供干涉检查
          punchGroup.position.z = punchContactZ;
          punchGroup.visible = true;
          punchGhost.position.set(dieCenterX, 0, restZ);
          punchGhost.scale.z = 1;
          punchGhost.visible = true;
        }
      }

      // ── 更新折弯序号标签位置 ──
      bendLabels.forEach(({ sprite, bendIdx }) => {
        const center = bendCenters[bendIdx];
        // 变换折弯中心到当前弯曲空间
        const bent = transformShaderPoint(
          center, 0, 0,
          bendCenters, bendAnglesCurrent, bendRadii, bendCount,
        );
        // 应用 pivot 变换得到世界坐标
        const worldPos = new THREE.Vector3(bent.x, bent.y, bent.z);
        worldPos.add(unfoldThree.position);
        worldPos.multiply(new THREE.Vector3(1, 1, workpiecePivot.scale.z));
        // 旋转
        const cosR = Math.cos(workpiecePivot.rotation.y);
        const sinR = Math.sin(workpiecePivot.rotation.y);
        const rx = worldPos.x * cosR + worldPos.z * sinR;
        const rz = -worldPos.x * sinR + worldPos.z * cosR;
        worldPos.x = rx;
        worldPos.z = rz;
        worldPos.add(workpiecePivot.position);
        // 标签浮在零件上方 (Y偏移)
        worldPos.y = W + Math.max(T * 2, 6);
        sprite.position.copy(worldPos);
      });

      renderer.render(scene, camera);
      updateProgressUI();
    };
    rafId = requestAnimationFrame(animate);

    // ---- resize ----
    const onResize = () => {
      const pane = dom.bendCanvas.parentElement;
      const w = pane.clientWidth;
      const h = pane.clientHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    };
    window.addEventListener('resize', onResize);

    // ---- 关闭 ----
    const onClose = () => exitBendAnimationMode();
    dom.bendCloseBtn?.addEventListener('click', onClose);

    // ---- 保存状态 ----
    bas.overlay = {
      scene, camera, renderer, orbit, rafId, onResize, onClose,
      material: bendMaterial,
      meshGroup: unfoldThree,
      pivot: workpiecePivot,
      punchGroup, punchGhost, dieGroup,
      bends, order, playback,
      bendAnglesFull, bendAnglesCurrent, bendRadii, bendCenters, bendCount,
      feat, bendLabels,
    };
    bas.nodeId = nodeId;
    bas.bendAnimMode = true;

    // ---- 显示 overlay ----
    dom.bendOverlay?.classList.remove('hidden');
    dom.bendPartName.textContent = `${appNode.name}  (${bendCount} 个折弯)`;

    // overlay 显示后再触发一次 resize (之前 hidden 时尺寸为 0)
    onResize();

    // ---- 构建 UI 面板 ----
    buildControlPanel();

    clearSelection();
    dom.propTitle.textContent = '折弯动画';
    dom.propContent.innerHTML = '<div class="prop-hint">折弯动画视图已打开, 请在右侧面板控制播放</div>';

    dom.status.textContent = `折弯动画: ${appNode.name}`;
    dom.status.style.color = '#6366f1';

  } catch (e) {
    alert('折弯动画失败: ' + e.message);
    console.error('[bend-anim]', e);
    dom.status.textContent = `✗ 折弯动画失败: ${e.message}`;
    dom.status.style.color = '#ef4444';
  } finally {
    dom.loadingOverlay.classList.add('hidden');
  }
}

// ============================================================
// 退出折弯动画模式
// ============================================================
export function exitBendAnimationMode() {
  if (!bas.bendAnimMode) return;

  dom.bendOverlay?.classList.add('hidden');

  const o = bas.overlay;
  if (o) {
    if (o.rafId) cancelAnimationFrame(o.rafId);
    if (o.onResize) window.removeEventListener('resize', o.onResize);
    dom.bendCloseBtn?.removeEventListener('click', o.onClose);

    if (o.renderer) o.renderer.dispose();

    // 释放 mesh 资源
    if (o.meshGroup) {
      o.meshGroup.traverse(obj => {
        if (obj.isMesh) {
          obj.geometry?.dispose();
        }
      });
    }
    // 释放折弯机组件
    [o.punchGroup, o.punchGhost, o.dieGroup].forEach(g => {
      if (g) g.traverse(obj => { if (obj.isMesh) { obj.geometry?.dispose(); obj.material?.dispose(); } });
    });
    // 释放序号标签
    if (o.bendLabels) {
      o.bendLabels.forEach(({ sprite }) => {
        if (sprite.material) {
          sprite.material.map?.dispose();
          sprite.material.dispose();
        }
        sprite.removeFromParent();
      });
    }
    if (o.material) o.material.dispose();
  }

  bas.overlay = null;
  bas.nodeId = null;
  bas.bendAnimMode = false;

  renderModelOverview();
  dom.status.textContent = '已退出折弯动画';
  dom.status.style.color = '#10b981';
}

// ============================================================
// 构建控制面板 (折弯列表 + 播放控制)
// ============================================================
function buildControlPanel() {
  const o = bas.overlay;
  if (!o) return;
  const pane = dom.bendControlPane;
  pane.innerHTML = '';

  // ---- 折弯列表 ----
  const listTitle = document.createElement('div');
  listTitle.className = 'bend-section-title';
  listTitle.textContent = `折弯列表 (${o.bendCount} 个, 按动画顺序)`;
  pane.appendChild(listTitle);

  const tbl = document.createElement('table');
  tbl.className = 'bend-list';
  tbl.innerHTML = '<thead><tr><th>序</th><th>位置X</th><th>角度°</th><th>方向</th><th>调整</th></tr></thead>';
  const tbody = document.createElement('tbody');
  tbody.id = 'bendListBody';
  tbl.appendChild(tbody);
  pane.appendChild(tbl);

  renderBendList();

  // ---- 播放控制 ----
  const ctrlTitle = document.createElement('div');
  ctrlTitle.className = 'bend-section-title';
  ctrlTitle.textContent = '播放控制';
  pane.appendChild(ctrlTitle);

  const controlsRow = document.createElement('div');
  controlsRow.className = 'bend-controls-row';

  const playBtn = document.createElement('button');
  playBtn.className = 'bend-btn-play';
  playBtn.textContent = '▶ 播放';
  playBtn.id = 'bendPlayBtn';
  playBtn.addEventListener('click', () => togglePlay());
  controlsRow.appendChild(playBtn);

  const stepBtn = document.createElement('button');
  stepBtn.className = 'bend-btn-secondary';
  stepBtn.textContent = '⏭ 单步';
  stepBtn.addEventListener('click', () => singleStep());
  controlsRow.appendChild(stepBtn);

  const resetBtn = document.createElement('button');
  resetBtn.className = 'bend-btn-secondary';
  resetBtn.textContent = '↻ 重置';
  resetBtn.addEventListener('click', () => resetPlayback());
  controlsRow.appendChild(resetBtn);

  const unfoldAllBtn = document.createElement('button');
  unfoldAllBtn.className = 'bend-btn-secondary';
  unfoldAllBtn.textContent = '⤢ 全展';
  unfoldAllBtn.title = '一次性全部折弯到目标角度';
  unfoldAllBtn.addEventListener('click', () => unfoldAll());
  controlsRow.appendChild(unfoldAllBtn);

  pane.appendChild(controlsRow);

  // ---- 进度滑条 ----
  const progressRow = document.createElement('div');
  progressRow.className = 'bend-progress-row';
  const progressLabel = document.createElement('span');
  progressLabel.textContent = '进度:';
  progressLabel.style.minWidth = '36px';
  const progressSlider = document.createElement('input');
  progressSlider.type = 'range';
  progressSlider.min = 0;
  progressSlider.max = 1000;
  progressSlider.value = 0;
  progressSlider.id = 'bendProgressSlider';
  progressSlider.addEventListener('input', () => onProgressSlider());
  const progressVal = document.createElement('span');
  progressVal.id = 'bendProgressVal';
  progressVal.textContent = '0%';
  progressVal.style.minWidth = '36px';
  progressVal.style.textAlign = 'right';
  progressRow.appendChild(progressLabel);
  progressRow.appendChild(progressSlider);
  progressRow.appendChild(progressVal);
  pane.appendChild(progressRow);

  // ---- 状态显示 ----
  const statusDiv = document.createElement('div');
  statusDiv.className = 'bend-status';
  statusDiv.id = 'bendStatusDiv';
  pane.appendChild(statusDiv);

  // ---- 提示 ----
  const hintDiv = document.createElement('div');
  hintDiv.className = 'bend-hint';
  hintDiv.innerHTML = '提示: ↑↓ 调整折弯动画顺序 (不影响最终折叠形态).<br>播放时按 X 排序依次施加折弯.';
  pane.appendChild(hintDiv);

  updatePlaybackUI();
}

// ---- 渲染折弯列表行 ----
function renderBendList() {
  const o = bas.overlay;
  if (!o) return;
  const tbody = document.getElementById('bendListBody');
  if (!tbody) return;
  tbody.innerHTML = '';

  o.order.forEach((bendIdx, seqPos) => {
    const b = o.bends[bendIdx];
    const tr = document.createElement('tr');
    tr.id = `bendRow_${seqPos}`;

    // 当前正在动画的行高亮
    if (o.playback.playing && seqPos === o.playback.step) {
      tr.className = 'active';
    } else if (seqPos < o.playback.step || o.playback.step >= o.order.length) {
      tr.className = 'done';
    }

    const angleDeg = (b.angle * 180 / Math.PI).toFixed(1);
    const direction = b.angle > 0 ? '↑上' : '↓下';

    tr.innerHTML =
      `<td>${seqPos + 1}</td>`
      + `<td>${b.center.toFixed(2)}</td>`
      + `<td>${angleDeg}</td>`
      + `<td>${direction}</td>`
      + `<td></td>`;

    // ↑↓ 按钮
    const tdBtns = tr.lastElementChild;
    const upBtn = document.createElement('button');
    upBtn.className = 'bend-btn-sm';
    upBtn.textContent = '↑';
    upBtn.disabled = seqPos === 0;
    upBtn.addEventListener('click', () => moveBend(seqPos, -1));
    tdBtns.appendChild(upBtn);

    const dnBtn = document.createElement('button');
    dnBtn.className = 'bend-btn-sm';
    dnBtn.textContent = '↓';
    dnBtn.disabled = seqPos === o.order.length - 1;
    dnBtn.addEventListener('click', () => moveBend(seqPos, +1));
    tdBtns.appendChild(dnBtn);

    tbody.appendChild(tr);
  });
}

// ---- 移动折弯顺序 ----
function moveBend(seqPos, delta) {
  const o = bas.overlay;
  if (!o) return;
  const newPos = seqPos + delta;
  if (newPos < 0 || newPos >= o.order.length) return;
  // 交换 order[seqPos] 和 order[newPos]
  const tmp = o.order[seqPos];
  o.order[seqPos] = o.order[newPos];
  o.order[newPos] = tmp;
  // 重置播放 (顺序变了, 重新开始)
  resetPlayback();
  renderBendList();
}

// ---- 播放/暂停 ----
function togglePlay() {
  const o = bas.overlay;
  if (!o) return;
  if (o.playback.step >= o.order.length) {
    // 已完成, 重置后播放
    resetPlayback();
  }
  o.playback.playing = !o.playback.playing;
  o.playback.lastTime = 0;
  updatePlaybackUI();
}

// ---- 单步: 动画执行下一个折弯 ----
function singleStep() {
  const o = bas.overlay;
  if (!o) return;
  if (o.playback.step >= o.order.length) {
    resetPlayback();
    return;
  }
  // 单步动画: 运行完整接近+折弯过程, 完成后自动暂停
  o.playback.oneShot = true;
  o.playback.playing = true;
  o.playback.progress = 0;
  o.playback.lastTime = 0;
  updatePlaybackUI();
  renderBendList();
}

// ---- 重置 ----
function resetPlayback() {
  const o = bas.overlay;
  if (!o) return;
  o.playback.playing = false;
  o.playback.step = 0;
  o.playback.progress = 0;
  o.playback.lastTime = 0;
  updatePlaybackUI();
  renderBendList();
}

// ---- 全部展开到目标角度 ----
function unfoldAll() {
  const o = bas.overlay;
  if (!o) return;
  o.playback.playing = false;
  o.playback.step = o.order.length;
  o.playback.progress = 0;
  updatePlaybackUI();
  renderBendList();
}

// ---- 进度滑条 ----
function onProgressSlider() {
  const o = bas.overlay;
  if (!o) return;
  const slider = document.getElementById('bendProgressSlider');
  if (!slider) return;
  const overall = parseFloat(slider.value) / 1000; // 0..1
  o.playback.playing = false;
  // 将总体进度映射到 step + progress
  const total = o.order.length;
  const scaled = overall * total;
  o.playback.step = Math.floor(scaled);
  o.playback.progress = scaled - o.playback.step;
  if (o.playback.step >= total) {
    o.playback.step = total;
    o.playback.progress = 0;
  }
  renderBendList();
  updateProgressUI();
}

// ---- 更新播放 UI ----
function updatePlaybackUI() {
  const o = bas.overlay;
  if (!o) return;
  const playBtn = document.getElementById('bendPlayBtn');
  if (playBtn) {
    playBtn.textContent = o.playback.playing ? '⏸ 暂停' : '▶ 播放';
  }
  renderBendList();
  updateProgressUI();
}

// ---- 更新进度滑条 + 状态文字 (每帧调用) ----
function updateProgressUI() {
  const o = bas.overlay;
  if (!o) return;
  const total = o.order.length;
  const overall = total > 0 ? (o.playback.step + o.playback.progress) / total : 0;
  const clamped = Math.min(1, Math.max(0, overall));

  const slider = document.getElementById('bendProgressSlider');
  // 只在非拖动时更新 slider (避免冲突)
  if (slider && document.activeElement !== slider) {
    slider.value = Math.round(clamped * 1000);
  }
  const valEl = document.getElementById('bendProgressVal');
  if (valEl) valEl.textContent = `${Math.round(clamped * 100)}%`;

  const statusDiv = document.getElementById('bendStatusDiv');
  if (statusDiv) {
    if (o.playback.step >= total) {
      statusDiv.innerHTML = '✓ 全部折弯完成<br>点击"重置"恢复展开状态';
    } else if (o.playback.playing) {
      const bendIdx = o.order[o.playback.step];
      const b = o.bends[bendIdx];
      const angleDeg = (b.angle * 180 / Math.PI).toFixed(1);
      statusDiv.innerHTML = `▶ 折弯 ${o.playback.step + 1}/${total}<br>`
        + `位置 X=${b.center.toFixed(2)}, 目标 ${angleDeg}°<br>`
        + `进度 ${Math.round(o.playback.progress * 100)}%`;
    } else {
      statusDiv.innerHTML = `就绪: ${o.playback.step}/${total} 已完成<br>点击"播放"开始动画`;
    }
  }
}

// ============================================================
// 辅助函数: Fit-All (与 compare.js 一致)
// ============================================================
function fitAllToCamera(camera, obj, outTarget) {
  const box = new THREE.Box3().setFromObject(obj);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z);
  if (maxDim === 0) return;

  const fov = camera.fov * Math.PI / 180;
  const aspect = camera.aspect;
  const fitDistance = (maxDim / 2) / Math.tan(fov / 2) / Math.max(aspect, 0.5) * 1.2;

  const az = Math.PI / 4;
  const el = Math.atan(1 / Math.SQRT2);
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

// ============================================================
// 辅助函数: 轨道控制器 (与 compare.js 一致)
// ============================================================
function createOrbitControls(canvas, camera, target) {
  let isRotating = false, isPanning = false;
  let lastX, lastY;
  if (!target) target = new THREE.Vector3(0, 0, 0);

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
      r * sp * Math.sin(sph.theta),
      r * sp * Math.cos(sph.theta),
      r * Math.cos(sph.phi)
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
      spherical.theta += dx * 0.005;
      spherical.phi -= dy * 0.005;
      spherical.phi = Math.max(0.1, Math.min(Math.PI - 0.1, spherical.phi));
      updateCamera();
    }
    if (isPanning) {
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
