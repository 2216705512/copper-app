// ============================================================
// ocaf-document.js —— 纯 JS 工程文档（替代真 OCAF 的降级方案）
// ============================================================
// 背景：
//   chili-wasm 的 C++ 代码用了 emscripten 3.x+ 才有的 embind API
//   （register_optional / return_value_policy / EMSCRIPTEN_DECLARE_VAL_TYPE），
//   当前 emsdk 2.0.34 无法重建。因此真 OCAF 路径暂不可行。
//
// 本模块用纯 JS 实现"工程文档"概念：
//   - 一个工程 = 元数据 + N 个装配体
//   - 每个装配体 = STEP 字节流 + 名称 + 导入时间
//   - 持久化格式 .occf（OCAF Container File）：
//       [magic 8B][json 元数据长度 4B][json 元数据][STEP 块...]
//     每个 STEP 块: [名称长度 4B][名称 UTF8][STEP 字节长度 4B][STEP 字节]
//
// 与真 OCAF 的差异：
//   - 不保留 XCAFDoc 标签树（每次加载重新解析 STEP）
//   - 不支持装配体间的引用/位置变换
//   - 不支持属性树（命名、颜色等存于 STEP 自身）
//   未来 emsdk 升级后可切换到真 OCAF（见 chili3d/cpp/ocaf-future/）
// ============================================================

const MAGIC_PREFIX = 'OCAFJS\x00';  // 7 bytes: 格式前缀
const VERSION_V1 = 0x01;
const VERSION_V2 = 0x02;  // v2: 在装配体块后追加分类/展开缓存
const MAGIC_V1 = MAGIC_PREFIX + String.fromCharCode(VERSION_V1);  // 'OCAFJS\x00\x01'
const MAGIC_V2 = MAGIC_PREFIX + String.fromCharCode(VERSION_V2);  // 'OCAFJS\x00\x02'

// ============================================================
// OcafDocument —— 纯 JS 工程文档
// ============================================================
export class OcafDocument {
    constructor() {
        /** @type {Array<{name: string, stepBytes: Uint8Array, importedAt: number}>} */
        this.assemblies = [];
        /**
         * 可选: 分类/展开结果缓存 (v2 格式才序列化)
         * { classifyCache, unfoldFeaturesCache, unfoldedStepCache }
         * - classifyCache:       Array<{nodeId, type, thick, width, msg}> | null
         * - unfoldFeaturesCache: Array<{nodeId, feat}> | null
         * - unfoldedStepCache:   Array<{nodeId, stepBytes: Uint8Array}> | null
         */
        this.caches = null;
    }

    /** 设置缓存 (用于导出时打包) */
    setCaches(caches) { this.caches = caches; }
    /** 获取缓存 (加载 v2 文件后取出) */
    getCaches() { return this.caches; }

    /**
     * 添加装配体（导入 STEP 字节）
     * @param {Uint8Array} stepBytes
     * @param {string} name
     * @returns {number} 新装配体的索引（作为 tag）
     */
    addAssemblyFromStep(stepBytes, name) {
        const tag = this.assemblies.length;
        this.assemblies.push({
            name: name || `装配体 ${tag + 1}`,
            stepBytes: stepBytes,
            importedAt: Date.now(),
        });
        return tag;
    }

    /**
     * 移除指定索引的装配体
     *
     * 注意: 用"标记删除"(置 null)而非 splice, 保持 tag 索引稳定。
     * 因为 project-model.js 用 tag 作为 assemblies Map 的 key,
     * splice 会让后续装配体的索引前移, 导致 Map 与数组错位。
     * 保存时跳过空槽, 加载后空槽不重建。
     *
     * @param {number} tag
     * @returns {boolean}
     */
    removeAssembly(tag) {
        if (tag < 0 || tag >= this.assemblies.length) return false;
        if (!this.assemblies[tag]) return false;
        this.assemblies[tag] = null;  // 标记删除, 保持索引稳定
        return true;
    }

    /**
     * 列出所有装配体 (跳过已删除的空槽)
     * @returns {Array<{tag: number, name: string, hasShape: boolean}>}
     */
    listAssemblies() {
        const out = [];
        for (let i = 0; i < this.assemblies.length; i++) {
            const a = this.assemblies[i];
            if (!a) continue;  // 跳过空槽
            out.push({ tag: i, name: a.name, hasShape: a.stepBytes.byteLength > 0 });
        }
        return out;
    }

    /**
     * 获取指定装配体的 STEP 字节
     * @param {number} tag
     * @returns {Uint8Array | null}
     */
    getAssemblyBytes(tag) {
        if (tag < 0 || tag >= this.assemblies.length) return null;
        const a = this.assemblies[tag];
        return a ? a.stepBytes : null;
    }

    /**
     * 序列化为 .occf 字节流
     * v1: 仅装配体 (向后兼容)
     * v2: 装配体 + 分类/展开缓存 (caches 字段非空时自动使用 v2)
     * @returns {Uint8Array}
     */
    save() {
        // 过滤掉已删除的空槽 (标记删除留下的 null)
        const liveAssemblies = this.assemblies.filter(a => a !== null);

        // 判断是否使用 v2 (有缓存数据)
        const hasCaches = !!(this.caches && (
            this.caches.classifyCache || this.caches.unfoldFeaturesCache || this.caches.unfoldedStepCache || this.caches.lapWireResult
        ));
        const useV2 = hasCaches;
        const magicStr = useV2 ? MAGIC_V2 : MAGIC_V1;
        const magicBytes = new TextEncoder().encode(magicStr);

        // 1. 构造 JSON 元数据
        const meta = {
            version: useV2 ? 2 : 1,
            createdAt: Date.now(),
            assemblyCount: liveAssemblies.length,
            assemblies: liveAssemblies.map(a => ({
                name: a.name,
                importedAt: a.importedAt,
                stepSize: a.stepBytes.byteLength,
            })),
        };
        const jsonBytes = new TextEncoder().encode(JSON.stringify(meta));

        // 2. 装配体块: [nameLen 4B][name UTF8][stepLen 4B][stepBytes]
        const assemblyBlocks = liveAssemblies.map(a => {
            const nameBytes = new TextEncoder().encode(a.name);
            const blockSize = 4 + nameBytes.length + 4 + a.stepBytes.byteLength;
            const block = new Uint8Array(blockSize);
            const dv = new DataView(block.buffer);
            dv.setUint32(0, nameBytes.length, true);
            block.set(nameBytes, 4);
            dv.setUint32(4 + nameBytes.length, a.stepBytes.byteLength, true);
            block.set(a.stepBytes, 8 + nameBytes.length);
            return block;
        });

        // 3. v2: 缓存块
        let classifyJsonBytes = null, unfoldFeatJsonBytes = null, unfoldedStepBlocks = [], lapWireJsonBytes = null;
        if (useV2) {
            // classifyCache (JSON)
            if (this.caches.classifyCache) {
                classifyJsonBytes = new TextEncoder().encode(JSON.stringify(this.caches.classifyCache));
            }
            // unfoldFeaturesCache (JSON, feat 可 JSON 化)
            if (this.caches.unfoldFeaturesCache) {
                unfoldFeatJsonBytes = new TextEncoder().encode(JSON.stringify(this.caches.unfoldFeaturesCache));
            }
            // unfoldedStepCache (含二进制 stepBytes, 用块结构)
            if (this.caches.unfoldedStepCache) {
                unfoldedStepBlocks = this.caches.unfoldedStepCache.map(item => {
                    const nodeIdBytes = new TextEncoder().encode(JSON.stringify(item.nodeId));
                    const block = new Uint8Array(4 + nodeIdBytes.length + 4 + item.stepBytes.byteLength);
                    const bdv = new DataView(block.buffer);
                    bdv.setUint32(0, nodeIdBytes.length, true);
                    block.set(nodeIdBytes, 4);
                    bdv.setUint32(4 + nodeIdBytes.length, item.stepBytes.byteLength, true);
                    block.set(item.stepBytes, 8 + nodeIdBytes.length);
                    return block;
                });
            }
            // lapWireResult (JSON, WASM 返回的检测结果)
            if (this.caches.lapWireResult) {
                lapWireJsonBytes = new TextEncoder().encode(JSON.stringify(this.caches.lapWireResult));
            }
        }

        // 4. 计算总大小
        const headerSize = magicBytes.length + 4;  // magic + jsonLen
        let totalSize = headerSize + jsonBytes.length;
        for (const b of assemblyBlocks) totalSize += b.byteLength;
        if (useV2) {
            totalSize += 4 + (classifyJsonBytes ? classifyJsonBytes.length : 0);
            totalSize += 4 + (unfoldFeatJsonBytes ? unfoldFeatJsonBytes.length : 0);
            totalSize += 4;  // unfoldedStepCount
            for (const b of unfoldedStepBlocks) totalSize += b.byteLength;
            totalSize += 4 + (lapWireJsonBytes ? lapWireJsonBytes.length : 0);  // lapWireResult
        }

        // 5. 拼接
        const out = new Uint8Array(totalSize);
        const dv = new DataView(out.buffer);
        let offset = 0;

        out.set(magicBytes, offset); offset += magicBytes.length;
        dv.setUint32(offset, jsonBytes.length, true); offset += 4;
        out.set(jsonBytes, offset); offset += jsonBytes.length;

        for (const b of assemblyBlocks) {
            out.set(b, offset);
            offset += b.byteLength;
        }

        if (useV2) {
            // classifyCache: [len 4B][json]  (len=0 表示无)
            dv.setUint32(offset, classifyJsonBytes ? classifyJsonBytes.length : 0, true); offset += 4;
            if (classifyJsonBytes) { out.set(classifyJsonBytes, offset); offset += classifyJsonBytes.length; }
            // unfoldFeaturesCache: [len 4B][json]
            dv.setUint32(offset, unfoldFeatJsonBytes ? unfoldFeatJsonBytes.length : 0, true); offset += 4;
            if (unfoldFeatJsonBytes) { out.set(unfoldFeatJsonBytes, offset); offset += unfoldFeatJsonBytes.length; }
            // unfoldedStepCache: [count 4B][blocks...]
            dv.setUint32(offset, unfoldedStepBlocks.length, true); offset += 4;
            for (const b of unfoldedStepBlocks) { out.set(b, offset); offset += b.byteLength; }
            // lapWireResult: [len 4B][json]  (len=0 表示无, 向后兼容: 旧 v2 文件无此块)
            dv.setUint32(offset, lapWireJsonBytes ? lapWireJsonBytes.length : 0, true); offset += 4;
            if (lapWireJsonBytes) { out.set(lapWireJsonBytes, offset); offset += lapWireJsonBytes.length; }
        }

        return out;
    }

    /**
     * 从 .occf 字节流反序列化
     * @param {Uint8Array} bytes
     * @returns {OcafDocument | null}
     */
    static load(bytes) {
        try {
            const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            let offset = 0;

            // 1. 校验 magic 前缀 (前 7 字节: 'OCAFJS\x00')
            const prefixBytes = new TextEncoder().encode(MAGIC_PREFIX);
            for (let i = 0; i < prefixBytes.length; i++) {
                if (bytes[offset + i] !== prefixBytes[i]) return null;
            }
            offset += prefixBytes.length;
            // 第 8 字节: 版本号
            const version = bytes[offset]; offset += 1;
            if (version !== VERSION_V1 && version !== VERSION_V2) {
                console.warn('OcafDocument.load: 未知版本', version);
                return null;
            }

            // 2. 读 JSON 元数据
            const jsonLen = dv.getUint32(offset, true); offset += 4;
            const jsonBytes = bytes.subarray(offset, offset + jsonLen);
            const meta = JSON.parse(new TextDecoder().decode(jsonBytes));
            offset += jsonLen;

            // 3. 读装配体块
            const doc = new OcafDocument();
            for (let i = 0; i < meta.assemblyCount; i++) {
                const nameLen = dv.getUint32(offset, true); offset += 4;
                const name = new TextDecoder().decode(bytes.subarray(offset, offset + nameLen));
                offset += nameLen;
                const stepLen = dv.getUint32(offset, true); offset += 4;
                const stepBytes = bytes.slice(offset, offset + stepLen);  // slice 拷贝
                offset += stepLen;
                doc.assemblies.push({
                    name,
                    stepBytes,
                    importedAt: meta.assemblies[i]?.importedAt || Date.now(),
                });
            }

            // 4. v2: 读缓存块
            if (version === VERSION_V2) {
                const caches = {};

                // classifyCache: [len 4B][json]
                const classifyLen = dv.getUint32(offset, true); offset += 4;
                if (classifyLen > 0) {
                    caches.classifyCache = JSON.parse(
                        new TextDecoder().decode(bytes.subarray(offset, offset + classifyLen))
                    );
                    offset += classifyLen;
                } else {
                    caches.classifyCache = null;
                }

                // unfoldFeaturesCache: [len 4B][json]
                const unfoldFeatLen = dv.getUint32(offset, true); offset += 4;
                if (unfoldFeatLen > 0) {
                    caches.unfoldFeaturesCache = JSON.parse(
                        new TextDecoder().decode(bytes.subarray(offset, offset + unfoldFeatLen))
                    );
                    offset += unfoldFeatLen;
                } else {
                    caches.unfoldFeaturesCache = null;
                }

                // unfoldedStepCache: [count 4B][blocks: [nodeIdJsonLen 4B][nodeIdJson][stepLen 4B][stepBytes]]
                const stepCount = dv.getUint32(offset, true); offset += 4;
                const unfoldedStepCache = [];
                for (let i = 0; i < stepCount; i++) {
                    const nodeIdLen = dv.getUint32(offset, true); offset += 4;
                    const nodeId = JSON.parse(
                        new TextDecoder().decode(bytes.subarray(offset, offset + nodeIdLen))
                    );
                    offset += nodeIdLen;
                    const stepLen = dv.getUint32(offset, true); offset += 4;
                    const stepBytes = bytes.slice(offset, offset + stepLen);
                    offset += stepLen;
                    unfoldedStepCache.push({ nodeId, stepBytes });
                }
                caches.unfoldedStepCache = stepCount > 0 ? unfoldedStepCache : null;

                // lapWireResult: [len 4B][json]  (向后兼容: 旧 v2 文件无此块, offset 已到末尾)
                if (offset < bytes.length) {
                    const lapWireLen = dv.getUint32(offset, true); offset += 4;
                    if (lapWireLen > 0) {
                        caches.lapWireResult = JSON.parse(
                            new TextDecoder().decode(bytes.subarray(offset, offset + lapWireLen))
                        );
                        offset += lapWireLen;
                    } else {
                        caches.lapWireResult = null;
                    }
                } else {
                    caches.lapWireResult = null;
                }

                doc.setCaches(caches);
            }

            return doc;
        } catch (e) {
            console.error('OcafDocument.load failed:', e);
            return null;
        }
    }

    /**
     * 释放（纯 JS 无需操作，保留接口兼容）
     */
    delete() {
        this.assemblies = [];
    }
}
