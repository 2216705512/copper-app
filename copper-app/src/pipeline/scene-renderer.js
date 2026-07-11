// ============================================================
// Layer⑤: 浏览器层 — Three.js Scene → Canvas 像素 (WebGL 渲染)
// ============================================================
// 对应 chili3d 源码:
//   packages/three/src/threeVisual.ts  → ThreeVisual 类
//   packages/three/src/threeView.ts    → ThreeView 类
//   packages/three/src/cameraController.ts → CameraController 类
//
// 本层职责:
//   1. 创建 Three.js 场景、相机、渲染器
//   2. 设置灯光 (环境光 + 方向光)
//   3. 实现轨道控制器 (旋转/平移/缩放)
//   4. 自适应相机 (fit to model)
//   5. 渲染循环 (requestAnimationFrame)
//
// 数据流:
//   THREE.Scene (包含所有 Mesh/Group)
//     → THREE.WebGLRenderer.render(scene, camera)
//     → Canvas 像素 (屏幕上看到的 3D 模型)
// ============================================================

import * as THREE from 'three';

/**
 * 创建浅色径向渐变背景纹理
 * 用于 3D 视口背景：中心偏上稍亮 (#f8fafc) → 四角略暗 (#e2e8f0)
 * 让模型更突出、有纵深感，符合 CAD 工具的视觉习惯
 *
 * @returns {THREE.CanvasTexture}
 */
function createGradientBackground() {
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 1024;
    const ctx = canvas.getContext('2d');

    // 径向渐变：圆心设在中心偏上 (40% 高度)，符合视觉重心
    const cx = canvas.width / 2;
    const cy = canvas.height * 0.4;
    const r = Math.max(canvas.width, canvas.height) * 0.85;
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    grad.addColorStop(0, '#f8fafc');   // 中心亮
    grad.addColorStop(1, '#e2e8f0');   // 四角略暗

    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
}

/**
 * 创建完整的 Three.js 渲染环境
 *
 * chili3d threeVisual.ts:
 *   class ThreeVisual implements IVisual {
 *       constructor(document, eventHandler) {
 *           this.scene = new Scene();
 *           this.scene.add(new AmbientLight(0xffffff, 0.4));
 *           this.context = new ThreeVisualContext(document, this.scene);
 *       }
 *   }
 *
 * chili3d threeView.ts:
 *   class ThreeView implements IView {
 *       constructor(document, visual, dom) {
 *           this.renderer = new WebGLRenderer({ antialias: true });
 *           this.camera = new OrthographicCamera(...);
 *           this.cameraController = new CameraController(this);
 *       }
 *   }
 */
export function createRenderer(canvas) {
    // ---- 场景 ----
    const scene = new THREE.Scene();
    // 浅色径向渐变背景（替代纯色），让模型在明亮视口里更突出
    scene.background = createGradientBackground();

    // ---- 相机 ----
    // chili3d 使用正交相机 (OrthographicCamera)，这里用透视相机更直观
    const camera = new THREE.PerspectiveCamera(
        50,                                       // FOV
        window.innerWidth / window.innerHeight,   // 宽高比
        0.1,                                      // 近裁面
        1e6                                       // 远裁面
    );
    camera.position.set(200, 200, 200);
    camera.up.set(0, 0, 1); // Z 轴朝上 (与 CAD 惯例一致)

    // chili3d threeView.ts:
    //   Object3D.DEFAULT_UP.set(0, 0, 1);
    //   Camera.DEFAULT_UP = new Vector3(0, 0, 1);

    // ---- 渲染器 ----
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(window.devicePixelRatio);

    // ---- 灯光 ----
    // chili3d threeVisual.ts 中:
    //   scene.add(new AmbientLight(0xffffff, 0.4));
    const ambient = new THREE.AmbientLight(0xffffff, 0.4);
    scene.add(ambient);

    const directional1 = new THREE.DirectionalLight(0xffffff, 0.8);
    directional1.position.set(100, 200, 300);
    scene.add(directional1);

    const directional2 = new THREE.DirectionalLight(0xffffff, 0.3);
    directional2.position.set(-100, -200, -100);
    scene.add(directional2);

    // ---- 轨道控制器 ----
    // chili3d cameraController.ts:
    //   class CameraController implements ICameraController {
    //       rotate(pitch, yaw) { ... }
    //       zoom(delta) { ... }
    //       pan(dx, dy) { ... }
    //   }
    const orbitState = createOrbitControls(canvas, camera);

    // ---- 窗口大小变化 ----
    window.addEventListener('resize', () => {
        camera.aspect = window.innerWidth / window.innerHeight;
        camera.updateProjectionMatrix();
        renderer.setSize(window.innerWidth, window.innerHeight);
    });

    // ---- 渲染循环 ----
    function animate() {
        requestAnimationFrame(animate);
        renderer.render(scene, camera);
    }
    animate();

    return { scene, camera, renderer, orbitState };
}

/**
 * 创建轨道控制器
 *
 * chili3d cameraController.ts 核心逻辑:
 *   - 左键拖拽: 旋转 (修改 spherical.theta/phi)
 *   - 右键/中键拖拽: 平移 (修改 target)
 *   - 滚轮: 缩放 (修改 spherical.radius)
 *   - 双击: 适配视图 (fitToView)
 */
function createOrbitControls(canvas, camera) {
    let isRotating = false, isPanning = false;
    let lastX, lastY;
    let target = new THREE.Vector3(0, 0, 0);
    let spherical = new THREE.Spherical().setFromVector3(
        camera.position.clone().sub(target)
    );

    function updateCamera() {
        const offset = new THREE.Vector3().setFromSpherical(spherical);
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
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        lastX = e.clientX; lastY = e.clientY;

        if (isRotating) {
            spherical.theta -= dx * 0.005;
            spherical.phi -= dy * 0.005;
            spherical.phi = Math.max(0.1, Math.min(Math.PI - 0.1, spherical.phi));
            updateCamera();
        }
        if (isPanning) {
            const right = new THREE.Vector3();
            right.crossVectors(camera.up, new THREE.Vector3().subVectors(camera.position, target)).normalize();
            const up = camera.up.clone();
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

/**
 * 自适应相机 — 将相机调整到能看到整个模型
 *
 * chili3d cameraController.ts 中 fitToView():
 *   fitToView(node, view) {
 *       const boundingBox = node.boundingBox;
 *       const center = boundingBox.center;
 *       const size = boundingBox.size;
 *       // 调整相机位置和远近裁面
 *   }
 */
export function fitCameraToModel(camera, orbitState, object) {
    const box = new THREE.Box3().setFromObject(object);
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z);

    if (maxDim === 0) return;

    // 设置轨道控制器目标为模型中心
    orbitState.target.copy(center);

    // 设置球坐标
    orbitState.spherical.radius = maxDim * 2.5;
    orbitState.spherical.theta = Math.PI / 4;
    orbitState.spherical.phi = Math.PI / 4;

    // 调整相机裁面
    camera.near = maxDim * 0.001;
    camera.far = maxDim * 100;
    camera.updateProjectionMatrix();

    orbitState.updateCamera();
}

/**
 * 聚焦到指定对象 — 保持当前视角方向, 仅平移 target 到对象中心并按尺寸调整缩放
 *
 * 与 fitCameraToModel 的区别:
 *   - fitCameraToModel: 重置视角到默认 (theta=PI/4, phi=PI/4), 适配整个模型
 *   - focusOnObject:    保持用户当前的旋转角度, 只移动 target + 调整 radius
 *
 * 用于: 在模型树点击零件时, 平滑聚焦到该零件而不打乱用户已旋转好的视角
 */
export function focusOnObject(camera, orbitState, object) {
    const box = new THREE.Box3().setFromObject(object);
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z);

    if (maxDim === 0) return;

    // 1. target 移到零件中心
    orbitState.target.copy(center);

    // 2. radius 按零件尺寸调整 (与 fitCameraToModel 同系数, 让零件填满约 1/3 视口)
    orbitState.spherical.radius = maxDim * 2.5;

    // 3. 保持当前 theta/phi — 不重置视角方向

    // 4. 调整裁面 (防止小零件被近裁面切掉, 或大零件被远裁面截断)
    camera.near = maxDim * 0.001;
    camera.far = maxDim * 100;
    camera.updateProjectionMatrix();

    orbitState.updateCamera();
}
