// ============================================================
// init.js — WASM 模块初始化 (chili-wasm + SheetMetalUnfolder + V2 备用)
// ============================================================
import { initWasm } from '../pipeline/wasm-parser.js';
import { unfoldState } from './state.js';
import { dom } from './dom.js';
import { setWasmRef } from '../pipeline/brep-mesher.js';

// 动态 import 加版本戳, 避免 WASM 更新后被浏览器缓存
let SheetMetalUnfolderModule = null;
let SheetMetalUnfolderV2Module = null;
let _wasmInitOk = false;  // init() 成功标志, 防止 initUnfolder 覆盖错误状态

/**
 * 初始化 Layer①: chili-wasm (STEP 解析 + B-Rep 三角化)
 */
export async function init() {
  try {
    console.log('[init] 开始加载 chili-wasm...');
    const wasm = await initWasm('../../../chili3d/packages/wasm/lib/chili-wasm.js');
    setWasmRef(wasm);
    console.log('[init] chili-wasm 加载成功');
    _wasmInitOk = true;
    dom.status.textContent = 'WASM 就绪 ✓ — 请打开或新建工程';
    dom.status.style.color = '#10b981';
    return true;
  } catch (err) {
    console.error('[init] chili-wasm 加载失败:', err);
    dom.status.textContent = 'WASM 加载失败 — ' + (err.message || err);
    dom.status.style.color = '#ef4444';
    throw err;  // 必须抛出, 否则 wasmReady 会 resolve, autoOpen 会错误调用 getWasm()
  }
}

/**
 * 初始化展开引擎 (SheetMetalUnfolder WASM)
 */
export async function initUnfolder() {
  try {
    dom.status.textContent = '展开引擎加载中...';
    dom.status.style.color = '#f59e0b';

    // 动态加载 ES 模块 (带版本戳避免缓存)
    const jsUrl = new URL('../../../CuPlateUnfolder/deploy/sheet_metal_unfolder.js', import.meta.url).href
      + '?v=' + Date.now();
    SheetMetalUnfolderModule = (await import(jsUrl)).default;

    const wasmUrl = new URL('../../../CuPlateUnfolder/deploy/sheet_metal_unfolder.wasm', import.meta.url).href
      + '?v=' + Date.now();

    unfoldState.unfolderMod = await SheetMetalUnfolderModule({
      print: t => console.log('[unfolder]', t),
      printErr: t => console.error('[unfolder]', t),
      instantiateWasm: function(imports, successCallback) {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', wasmUrl, true);
        xhr.responseType = 'arraybuffer';
        xhr.onload = function() {
          if (xhr.status === 200 || xhr.status === 304 || xhr.status === 0) {
            WebAssembly.instantiate(xhr.response, imports).then(function(result) {
              successCallback(result.instance, result.module);
            }).catch(function(err) {
              console.error('[unfolder] WASM instantiate failed:', err);
            });
          }
        };
        xhr.onerror = function() {
          console.error('[unfolder] WASM download failed');
        };
        xhr.send();
        return {};
      },
    });

    unfoldState.unfolderReady = true;
    if (_wasmInitOk) {
      dom.status.textContent = 'WASM 就绪 ✓';
      dom.status.style.color = '#10b981';
    }
    // v1 加载完成后启用 CAM视图按钮 (修复刷新后按钮卡 disabled 的 bug)
    dom.classifyBtn.disabled = false;
    // 不在此启用展开按钮: 改为用户"选中零件"时才启用 (见 selectByNodeId)
  } catch (e) {
    console.error('[unfolder] init failed:', e);
    if (_wasmInitOk) {
      dom.status.textContent = '展开引擎加载失败';
      dom.status.style.color = '#ef4444';
    }
  }
}

/**
 * 初始化 V2 备用展开引擎 (SheetMetalUnfoldPort V2)
 *
 * V2 仅在 CuPlateUnfolder (v1) 失败时作为回退使用:
 *   - 优势: 圆柱面展开算法更稳健, 支持任意挤出方向
 *   - 劣势: 只输出 vecBend (无 vecHole/vecLapFace), 不含包围盒尺寸
 *
 * WASM 工厂接受 wasmBinary (ArrayBuffer), 无需 instantiateWasm 钩子
 */
export async function initUnfolderV2() {
  try {
    const jsUrl = new URL('../../wasm/sheet_metal_unfolder_v2.js', import.meta.url).href
      + '?v=' + Date.now();
    SheetMetalUnfolderV2Module = (await import(jsUrl)).default;

    const wasmUrl = new URL('../../wasm/sheet_metal_unfolder_v2.wasm', import.meta.url).href
      + '?v=' + Date.now();

    // V2 用 fetch + wasmBinary 模式加载 (工厂自带 instantiateWasm 不便注入)
    const resp = await fetch(wasmUrl);
    if (!resp.ok) throw new Error('V2 WASM 下载失败: HTTP ' + resp.status);
    const wasmBinary = await resp.arrayBuffer();

    unfoldState.v2UnfolderMod = await SheetMetalUnfolderV2Module({
      wasmBinary,
      print: t => console.log('[unfolder-v2]', t),
      printErr: t => console.error('[unfolder-v2]', t),
      noInitialRun: true,
    });

    unfoldState.v2Ready = true;
    console.log('✓ V2 备用展开引擎已就绪');
  } catch (e) {
    console.error('[unfolder-v2] init failed:', e);
    // V2 是备用引擎, 失败不影响主流程
  }
}
