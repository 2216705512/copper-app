// ============================================================
// init.js — WASM 模块初始化 (chili-wasm + SheetMetalUnfolder)
// ============================================================
import { initWasm } from '../pipeline/wasm-parser.js';
import { unfoldState } from './state.js';
import { dom } from './dom.js';
import { setWasmRef } from '../pipeline/brep-mesher.js';

// 动态 import 加版本戳, 避免 WASM 更新后被浏览器缓存
let SheetMetalUnfolderModule = null;

/**
 * 初始化 Layer①: chili-wasm (STEP 解析 + B-Rep 三角化)
 */
export async function init() {
  try {
    const wasm = await initWasm('../../../chili3d/packages/wasm/lib/chili-wasm.js');
    setWasmRef(wasm);
    dom.status.textContent = 'WASM 就绪 ✓ — 请打开或新建工程';
    dom.status.style.color = '#10b981';
  } catch (err) {
    dom.status.textContent = 'WASM 加载失败';
    dom.status.style.color = '#ef4444';
    console.error(err);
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
    dom.status.textContent = 'WASM 就绪 ✓';
    dom.status.style.color = '#10b981';
    // 不在此启用展开按钮: 改为用户"选中零件"时才启用 (见 selectByNodeId)
  } catch (e) {
    console.error('[unfolder] init failed:', e);
    dom.status.textContent = '展开引擎加载失败';
    dom.status.style.color = '#ef4444';
  }
}
