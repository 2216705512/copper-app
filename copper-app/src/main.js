// ============================================================
// main.js — 应用入口: 初始化渲染器 + 加载所有模块 + 启动 WASM
// ============================================================
import * as THREE from 'three';
import { state } from './app/state.js';
import { dom } from './app/dom.js';
import { init, initUnfolder, initUnfolderV2 } from './app/init.js';
import { createRenderer, fitCameraToModel } from './pipeline/scene-renderer.js';
import { renderModelOverview } from './ui/tree.js';

// 导入所有功能模块 (触发它们的副作用: 事件绑定等)
import './ui/tree.js';
import './engine/classify.js';
import './engine/persist.js';
import './engine/unfold.js';
import './engine/compare.js';
import './tool/measure.js';
import './tool/project.js';
import './tool/process-menu.js';
import './tool/explorer.js';
import './tool/tool-menu.js';
import './tool/view-menu.js';
import './engine/lap-wire.js';

// ============================================================
// 初始化渲染器
// ============================================================
const canvas = dom.canvas3d;
state.rendererCtx = createRenderer(canvas, { showAxes: true, showGrid: true });

// 初始相机位置
state.rendererCtx.camera.position.set(200, 150, 200);
state.rendererCtx.orbitState.target.set(0, 0, 0);

// ============================================================
// 启动 WASM
// ============================================================
// chili-wasm (STEP 解析) — 自动打开工程依赖它, 必须先就绪再 parseStepBytes
const wasmReady = init();
initUnfolder();                // 展开引擎 (独立加载, 有自己的错误处理)
initUnfolderV2();              // V2 备用展开引擎 (失败回退使用, 独立加载)

// ============================================================
// 初始 UI 状态
// ============================================================
renderModelOverview();

console.log('✓ 应用已启动');

// ============================================================
// 自动打开最新的工程
// 须等 chili-wasm 就绪, 否则硬刷新时 parseStepBytes 会在 wasm 加载完成前
// 调用 getWasm() 抛 "WASM 未初始化，请先调用 initWasm()"
// ============================================================
wasmReady
    .then(() => import('./tool/explorer.js'))
    .then(({ autoOpenLatestProject }) => autoOpenLatestProject())
    .catch(e => console.warn('[main] 自动打开工程失败:', e));
