// ============================================================
// Layer①: C++ WASM 层 — STEP 字节流 → ShapeNode 树
// ============================================================
// 对应 chili3d 源码:
//   cpp/src/converter.cpp  → parseNodeFromDocument()
//   cpp/src/converter.cpp  → parseRootLabelToNode() 递归
//
// 本层职责:
//   1. 加载 WASM 模块 (chili-wasm.js)
//   2. 调用 Converter.convertFromStep/IGES/STL 解析文件
//   3. 返回 C++ 端构造的 ShapeNode 树
//
// 数据流:
//   Uint8Array (STEP 字节流)
//     → wasm.Converter.convertFromStep(bytes)
//     → ShapeNode { name, shape, color, getChildren() }
// ============================================================

let _wasm = null;

/**
 * 加载 WASM 模块
 * @param {string} wasmPath - chili-wasm.js 的路径 (相对于 wasm-parser.js 所在目录)
 */
export async function initWasm(wasmPath) {
    if (_wasm) return _wasm;
    // import() 路径相对于当前 JS 文件 (src/pipeline/wasm-parser.js)
    // 所以 ../../chili3d/... = 从 pipeline/ 上两级到项目根目录
    const wasmModule = await import(wasmPath);
    _wasm = await wasmModule.default();
    return _wasm;
}

/**
 * 获取已加载的 WASM 实例
 */
export function getWasm() {
    if (!_wasm) throw new Error('WASM 未初始化，请先调用 initWasm()');
    return _wasm;
}

/**
 * 解析 STEP/IGES/STL 文件 → ShapeNode 树
 *
 * C++ 端核心逻辑 (converter.cpp):
 *   1. 读取字节流，通过 STEPCAFControl_Reader 解析为 XCAF 文档
 *   2. 获取 XCAFDoc_ShapeTool 和 XCAFDoc_ColorTool
 *   3. 从 Main Label 开始递归遍历，构建 ShapeNode 树:
 *      - 有几何的标签 → initShapeNode (shape = TopoDS_Shape)
 *      - 纯容器标签 → initLabelNode (shape = null)
 *      - 引用标签   → initGroupNode (shape = null, color = null)
 *   4. 每个节点包含: name, shape, color, children
 *
 * @param {Uint8Array} bytes - 文件字节流
 * @param {string} ext - 文件扩展名 ('step'|'stp'|'iges'|'igs'|'stl')
 * @returns {ShapeNode} 根节点 (C++ 对象，需手动 delete)
 */
export function parseFile(bytes, ext) {
    const wasm = getWasm();

    switch (ext) {
        case 'step':
        case 'stp':
            return wasm.Converter.convertFromStep(bytes);
        case 'iges':
        case 'igs':
            return wasm.Converter.convertFromIges(bytes);
        case 'stl':
            return wasm.Converter.convertFromStl(bytes);
        default:
            throw new Error(`不支持的文件格式: .${ext}`);
    }
}

/**
 * 解析 STEP 字节流 → { shapeNode, rootName }
 * 包装 convertFromStep 的返回值，附加 rootName (取自根节点 name)
 */
export function parseStepBytes(bytes) {
    const shapeNode = parseFile(bytes, 'step');
    if (!shapeNode) return null;
    return {
        shapeNode,
        rootName: shapeNode.name || 'root',
    };
}

/**
 * 打印 ShapeNode 树 (调试用)
 */
export function printShapeNodeTree(node, indent = 0) {
    const prefix = '  '.repeat(indent);
    const hasShape = node.shape && !node.shape.isNull();
    const info = hasShape ? `[shape: ${node.shape.shapeType().value}]` : '[container]';
    const color = node.color ? ` color=${node.color}` : '';
    console.log(`${prefix}${node.name} ${info}${color}`);

    const children = node.getChildren();
    for (const child of children) {
        printShapeNodeTree(child, indent + 1);
    }
}
