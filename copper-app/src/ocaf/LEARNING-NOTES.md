# 工程管理模块（project/）学习文档

> 本文档详细讲解 `copper-app/src/ocaf/` 目录下的四个核心文件：
> - `ocaf-document.js` — 工程文档（内存数据结构 + 序列化）
> - `project-store.js` — IndexedDB 持久化层
> - `assembly-adapter.js` — 装配体到 AppNode 的桥接
> - `project-model.js` — Project 协调层（业务逻辑核心）

---

## 目录

1. [整体架构概览](#1-整体架构概览)
2. [分层设计与职责划分](#2-分层设计与职责划分)
3. [ocaf-document.js 详解](#3-ocaf-documentjs-详解)
4. [project-store.js 详解](#4-project-storejs-详解)
5. [assembly-adapter.js 详解](#5-assembly-adapterjs-详解)
6. [project-model.js 详解](#6-project-modeljs-详解)
7. [完整数据流分析](#7-完整数据流分析)
8. [关键设计点剖析](#8-关键设计点剖析)
9. [常见问题与排错](#9-常见问题与排错)
10. [学习要点总结](#10-学习要点总结)

---

## 1. 整体架构概览

### 1.1 模块定位

`project/` 模块是整个渲染管线的**工程管理层**，位于业务层，负责：

```
用户操作 (新建/打开/导入STEP/保存)
            ↓
    ┌───────────────────────┐
    │   project-model.js    │  ← 业务协调中心
    │   (Project 协调层)    │
    └──┬─────────┬─────────┬┘
       │         │         │
       ↓         ↓         ↓
  ┌─────────┐ ┌─────────┐ ┌──────────────┐
  │ ocaf-   │ │ project-│ │ assembly-    │
  │ doc.js  │ │ store.js│ │ adapter.js   │
  │ (内存)  │ │ (IDB)   │ │ (桥接)       │
  └─────────┘ └─────────┘ └──────────────┘
       │                       │
       ↓                       ↓
   .occf 字节流           layer2 AppNode 树
   (自定义格式)           (供 layer3 网格化)
```

### 1.2 与其他模块的关系

```
STEP 文件上传
    ↓
project-model.js  ← 用户入口
    │
    ├── ocaf-document.js  ──→ 内存中的工程数据
    │         ↓
    │     .occf 字节流
    │         ↓
    ├── project-store.js  ──→ IndexedDB 持久化
    │
    └── assembly-adapter.js
            ↓
        parseFile (layer1-wasm.js)
            ↓
        convertShapeNodeTree (layer2-bridge.js)
            ↓
        AppNode 树 (传给 layer3 网格化)
```

### 1.3 模块设计原则

| 原则 | 体现 |
|------|------|
| 单一职责 | 每个文件负责一个明确职责 |
| 分层隔离 | 内存 / 持久化 / 桥接 / 协调各司其职 |
| 事件驱动 | project-model 通过 events 暴露回调给 UI |
| 降级方案 | 纯 JS 替代真 OCAF（C++），方便后续升级 |

---

## 2. 分层设计与职责划分

### 2.1 四个文件的角色

| 文件 | 角色 | 关键词 |
|------|------|--------|
| `ocaf-document.js` | 内存文档 | 数据结构 + 序列化 |
| `project-store.js` | 持久化 | IndexedDB + CRUD |
| `assembly-adapter.js` | 桥接 | STEP → AppNode |
| `project-model.js` | 协调中心 | 单例 + 事件 |

### 2.2 依赖关系图

```
project-model.js
    │
    ├── imports OcafDocument (from ocaf-document.js)
    ├── imports * as store (from project-store.js)
    └── imports buildAssemblyAppNodes, resetAssemblyState (from assembly-adapter.js)
                                │
                                └── imports parseFile (from layer1-wasm.js)
                                    imports convertShapeNodeTree, clearNodeMap, resetNodeIdSeq (from layer2-bridge.js)
```

### 2.3 数据流概览

```
[新建工程]
    project-model.createProject(name)
        → new OcafDocument()           (内存空文档)
        → doc.save() → xbfBytes        (序列化)
        → store.put(record)            (写入 IndexedDB)
        → currentProject = new Project(...)
        → events.onProjectOpened?.(project)

[导入 STEP]
    project-model.addAssembly(id, stepBytes, name)
        → doc.addAssemblyFromStep(stepBytes, name)  (内存添加)
        → buildSingleAssemblyAppNode(doc, tag)
            → parseFile(stepBytes, 'step')          (layer1 解析)
            → convertShapeNodeTree(shapeNode)        (layer2 转换)
        → proj.assemblies.set(tag, asm)
        → events.onAssemblyAdded?.(proj, asm)

[保存]
    project-model.saveProject(id)
        → doc.save() → xbfBytes                    (序列化)
        → store.put({...xbfBytes, updatedAt})       (写入 IndexedDB)
        → events.onProjectSaved?.(proj)

[打开]
    project-model.openProject(id)
        → store.get(id)                              (读取 IndexedDB)
        → OcafDocument.load(record.xbfBytes)         (反序列化)
        → buildAssemblyAppNodes(doc)                 (构建所有装配体)
        → events.onProjectOpened?.(project)
```

---

## 3. ocaf-document.js 详解

### 3.1 文件职责

**纯 JS 实现工程文档**，是 C++ OCAF（OpenCASCADE Application Framework）的降级替代方案。

**核心功能**：
- 管理多个装配体的 STEP 字节流
- 序列化为 `.occf` 文件格式
- 反序列化加载

### 3.2 文件头注释解读

```javascript
// 背景：chili-wasm 的 C++ 代码用了 emscripten 3.x+ 才有的 embind API
// 当前 emsdk 2.0.34 无法重建。因此真 OCAF 路径暂不可行。
//
// 本模块用纯 JS 实现"工程文档"概念：
//   - 一个工程 = 元数据 + N 个装配体
//   - 每个装配体 = STEP 字节流 + 名称 + 导入时间
```

**关键点**：
- 真 OCAF 用 C++ 实现完整的文档模型（标签树、属性、引用等）
- 本模块用纯 JS 实现简化版（只存 STEP 字节流 + 元数据）
- 后续 emsdk 升级后可切换到真 OCAF

### 3.3 文件格式设计

`.occf` (OCAF Container File) 二进制格式：

```
┌──────────────────────────────────────────────────────────┐
│ MAGIC (8B): "OCAFJS\0\1"                                  │  ← 标识符 + 版本
├──────────────────────────────────────────────────────────┤
│ JSON 元数据长度 (4B, uint32 LE)                           │
├──────────────────────────────────────────────────────────┤
│ JSON 元数据:                                              │
│   {                                                       │
│     "version": 1,                                         │
│     "createdAt": 1719489600000,                           │
│     "assemblyCount": 2,                                   │
│     "assemblies": [                                       │
│       { "name": "asm1", "importedAt": ..., "stepSize": N }│
│     ]                                                     │
│   }                                                       │
├──────────────────────────────────────────────────────────┤
│ 装配体块 1:                                               │
│   ┌─────────────────────────────────────┐                │
│   │ 名称长度 (4B, uint32 LE)            │                │
│   │ 名称 UTF8 字节                      │                │
│   │ STEP 字节长度 (4B, uint32 LE)       │                │
│   │ STEP 字节流                         │                │
│   └─────────────────────────────────────┘                │
├──────────────────────────────────────────────────────────┤
│ 装配体块 2: ...                                           │
└──────────────────────────────────────────────────────────┘
```

**设计要点**：
- `MAGIC` 用于快速识别文件类型和版本
- JSON 元数据块提供索引信息，便于调试
- 装配体块采用 TLV (Type-Length-Value) 风格的二进制编码
- 全部使用 **小端序** (little-endian)

### 3.4 核心数据结构

```javascript
class OcafDocument {
    constructor() {
        this.assemblies = [];  // 数组形式存储装配体
    }
}

// 单个装配体结构
{
    name: string,           // 显示名
    stepBytes: Uint8Array,  // STEP 文件二进制
    importedAt: number,     // 导入时间戳
}
```

**关键设计**：`assemblies` 是数组而非 Map，因为：
1. 索引作为稳定的 `tag`
2. 删除时用"标记删除"（置 null）保持索引稳定

### 3.5 关键方法详解

#### 3.5.1 `addAssemblyFromStep(stepBytes, name)`

```javascript
addAssemblyFromStep(stepBytes, name) {
    const tag = this.assemblies.length;    // 用数组长度作为 tag
    this.assemblies.push({
        name: name || `装配体 ${tag + 1}`,
        stepBytes: stepBytes,
        importedAt: Date.now(),
    });
    return tag;    // 返回新装配体的索引
}
```

**关键点**：
- `tag` 就是数组索引，**保证唯一性**
- 自动生成默认名 "装配体 N"
- 返回 `tag` 给调用方，用于后续操作

#### 3.5.2 `removeAssembly(tag)` — 标记删除

```javascript
removeAssembly(tag) {
    if (tag < 0 || tag >= this.assemblies.length) return false;
    if (!this.assemblies[tag]) return false;
    this.assemblies[tag] = null;  // ★ 标记删除, 不用 splice
    return true;
}
```

**为什么不用 `splice`？**

```
假设 assemblies = [A, B, C]  (tag 0, 1, 2)

用 splice 删除 B:
    assemblies.splice(1, 1)
    结果: [A, C]  (tag 1 变成 C)
    
    问题: project-model.js 用 tag 作为 Map key,
    splice 会让后续装配体的索引前移, 导致 Map 与数组错位。

用标记删除:
    assemblies[1] = null
    结果: [A, null, C]  (tag 保持稳定)
    
    优点: tag 永远不变, Map 与数组一致。
```

#### 3.5.3 `save()` — 序列化

```javascript
save() {
    // 1. 过滤空槽
    const liveAssemblies = this.assemblies.filter(a => a !== null);

    // 2. 构造 JSON 元数据
    const meta = {
        version: 1,
        createdAt: Date.now(),
        assemblyCount: liveAssemblies.length,
        assemblies: liveAssemblies.map(a => ({
            name: a.name,
            importedAt: a.importedAt,
            stepSize: a.stepBytes.byteLength,
        })),
    };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(meta));

    // 3. 构造装配体块
    const assemblyBlocks = liveAssemblies.map(a => {
        const nameBytes = new TextEncoder().encode(a.name);
        const blockSize = 4 + nameBytes.length + 4 + a.stepBytes.byteLength;
        const block = new Uint8Array(blockSize);
        const dv = new DataView(block.buffer);
        dv.setUint32(0, nameBytes.length, true);          // 名称长度 (LE)
        block.set(nameBytes, 4);                            // 名称
        dv.setUint32(4 + nameBytes.length, a.stepBytes.byteLength, true);  // STEP 长度
        block.set(a.stepBytes, 8 + nameBytes.length);      // STEP 字节
        return block;
    });

    // 4. 拼接所有部分
    // ... 见原代码
    return out;
}
```

**步骤**：
1. 过滤空槽（标记删除的）
2. 序列化 JSON 元数据
3. 为每个装配体构造二进制块
4. 计算总大小并拼接

#### 3.5.4 `load(bytes)` — 反序列化

```javascript
static load(bytes) {
    try {
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let offset = 0;

        // 1. 校验 MAGIC
        const magicBytes = new TextEncoder().encode(MAGIC);
        for (let i = 0; i < magicBytes.length; i++) {
            if (bytes[offset + i] !== magicBytes[i]) return null;
        }
        offset += magicBytes.length;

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
            const stepBytes = bytes.slice(offset, offset + stepLen);  // ★ slice 而非 subarray
            offset += stepLen;
            doc.assemblies.push({ name, stepBytes, importedAt: meta.assemblies[i]?.importedAt || Date.now() });
        }
        return doc;
    } catch (e) {
        console.error('OcafDocument.load failed:', e);
        return null;
    }
}
```

**关键点**：
- 使用 `DataView` 读取二进制数据
- `bytes.slice()` 而非 `bytes.subarray()` — **拷贝**而非引用，避免内存共享问题
- 异常处理返回 `null`，调用方判空

### 3.6 与真 OCAF 的对比

| 方面 | 真 OCAF (C++) | 纯 JS 方案 |
|------|--------------|-----------|
| 数据结构 | XCAFDoc 标签树 | 数组 + STEP 字节 |
| 装配体引用 | 支持 (共享 instance) | 不支持 |
| 位置变换 | 支持 (location) | 不支持 (每次重解析) |
| 属性树 | 完整 (颜色、命名等) | 不支持 (依赖 STEP 自身) |
| 性能 | 高 (C++ + 缓存) | 中 (每次重新解析) |
| 复杂度 | 高 | 低 |

---

## 4. project-store.js 详解

### 4.1 文件职责

**IndexedDB 持久化层**，封装 IndexedDB 操作，提供简单的 CRUD API。

### 4.2 数据库结构

```
数据库: cad-projects
对象仓库: projects (keyPath = id)

记录结构:
{
    id: string,            // UUID 主键
    name: string,          // 工程名
    createdAt: number,     // 创建时间戳 (ms)
    updatedAt: number,     // 更新时间戳 (ms)
    xbfBytes: Uint8Array,  // OCAF .occf 字节流
}

索引:
    updatedAt (按更新时间排序)
```

### 4.3 IndexedDB 基础

#### 4.3.1 为什么用 IndexedDB？

| 特性 | localStorage | IndexedDB |
|------|--------------|-----------|
| 容量 | 5-10 MB | 数百 MB+ |
| 类型 | 字符串 | 任意 (含 Uint8Array) |
| 异步 | 同步阻塞 | 异步非阻塞 |
| 索引 | 无 | 支持 |

**选择 IndexedDB 的原因**：
- STEP 文件可能很大（几 MB 到几十 MB）
- 直接存 `Uint8Array`，无需 Base64 转换
- 异步不阻塞 UI

#### 4.3.2 IndexedDB 核心概念

```
IndexedDB
    └── Database (cad-projects)
        └── Object Store (projects)
            ├── Record 1 {id, name, ...}
            ├── Record 2 {id, name, ...}
            └── ...
            
            + Indexes
                └── updatedAt (用于排序)
```

- **Database**: 整个数据库
- **Object Store**: 类似表，存储记录
- **Index**: 索引，加速查询
- **Transaction**: 所有操作必须在事务中

### 4.4 核心方法详解

#### 4.4.1 `openDb()` — 打开数据库

```javascript
function openDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        
        req.onupgradeneeded = (e) => {
            // ★ 数据库升级时触发 (首次创建或版本变化)
            const db = e.target.result;
            if (!db.objectStoreNames.contains(STORE)) {
                const store = db.createObjectStore(STORE, { keyPath: 'id' });
                store.createIndex('updatedAt', 'updatedAt', { unique: false });
            }
        };
        
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}
```

**关键点**：
- `onupgradeneeded` 在数据库首次创建或版本升级时触发
- 在这里创建 ObjectStore 和 Index
- 整个数据库的 schema 设计都在这里

#### 4.4.2 `listAll()` — 列出所有工程

```javascript
export async function listAll() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const idx = tx.objectStore(STORE).index('updatedAt');
        const out = [];
        const cursorReq = idx.openCursor(null, 'prev');  // ★ 倒序 (最新在前)
        
        cursorReq.onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
                const v = cursor.value;
                out.push({
                    id: v.id,
                    name: v.name,
                    createdAt: v.createdAt,
                    updatedAt: v.updatedAt,
                    size: v.xbfBytes ? v.xbfBytes.byteLength : 0,
                    // ★ 不返回 xbfBytes, 避免一次性加载所有大文件
                });
                cursor.continue();
            } else {
                db.close();
                resolve(out);
            }
        };
        cursorReq.onerror = () => { db.close(); reject(cursorReq.error); };
    });
}
```

**关键点**：
- 用 `cursor` 遍历所有记录
- `'prev'` 让最新更新的工程排在前面
- **不返回 `xbfBytes`** — 列表只需要摘要，避免加载大文件

#### 4.4.3 `get(id)` — 获取完整记录

```javascript
export async function get(id) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).get(id);
        req.onsuccess = () => { db.close(); resolve(req.result || null); };
        req.onerror = () => { db.close(); reject(req.error); };
    });
}
```

按主键 `id` 获取完整记录，包含 `xbfBytes`。

#### 4.4.4 `put(record)` — 写入/覆盖

```javascript
export async function put(record) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');   // ★ 读写事务
        const req = tx.objectStore(STORE).put(record);   // ★ put = insert or update
        req.onsuccess = () => { db.close(); resolve(); };
        req.onerror = () => { db.close(); reject(req.error); };
    });
}
```

`put` 语义：如果 `id` 存在则覆盖，不存在则插入。

#### 4.4.5 `uuid()` — 生成 UUID

```javascript
export function uuid() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
        return crypto.randomUUID();     // 优先用原生 API
    }
    // 兼容性兜底
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}
```

**关键点**：
- 优先用现代浏览器原生的 `crypto.randomUUID()`
- 老浏览器用 `Math.random()` 模拟（非加密安全，但够用）

### 4.5 错误处理模式

整个 `project-store.js` 都遵循统一模式：

```javascript
export async function operation(args) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = tx.objectStore(STORE).method(args);
        req.onsuccess = () => { 
            db.close();        // ★ 始终关闭数据库
            resolve(result); 
        };
        req.onerror = () => { 
            db.close();        // ★ 错误时也关闭
            reject(req.error); 
        };
    });
}
```

**重要**：每次操作后都 `db.close()`，避免连接泄漏。

---

## 5. assembly-adapter.js 详解

### 5.1 文件职责

**桥接层**：把工程中的 STEP 字节流转换为 layer2 的 AppNode 树。

```
STEP 字节 (Uint8Array)
    ↓ parseAssemblyToAppNode
parseFile (layer1-wasm.js) → ShapeNode 树
    ↓ convertShapeNodeTree
AppNode 树 (layer2-bridge.js)
```

### 5.2 关键函数详解

#### 5.2.1 `resetAssemblyState()` — 重置全局状态

```javascript
export function resetAssemblyState() {
    clearNodeMap();       // 清空 nodeId → AppNode 映射
    resetNodeIdSeq();     // 重置 nodeId 序列计数器
}
```

**何时调用？**

- 创建新工程时
- 打开已有工程时
- 切换工程前

**为什么需要重置？**

`layer2-bridge.js` 用全局变量维护 `nodeIdToAppNode` 映射和 `nodeId` 序列：

```javascript
// layer2-bridge.js (简化)
const nodeIdToAppNode = new Map();   // 全局
let _nodeIdSeq = 0;                  // 全局

export function convertShapeNodeTree(shapeNode) {
    const nodeId = `node_${_nodeIdSeq++}`;  // 自增 ID
    // ...
    nodeIdToAppNode.set(nodeId, appNode);
}
```

如果不重置：
- 切换工程后，旧工程的 nodeId 仍在 Map 中，造成内存泄漏
- nodeId 序列不重置，新工程的 nodeId 从大数开始（不美观）

#### 5.2.2 `parseAssemblyToAppNode(stepBytes, name)` — 核心解析

```javascript
export function parseAssemblyToAppNode(stepBytes, name) {
    // 1. 调用 layer1-wasm 解析 STEP 字节
    const shapeNode = parseFile(stepBytes, 'step');
    if (!shapeNode) throw new Error(`STEP 解析失败: ${name}`);
    
    // 2. 调用 layer2-bridge 转换为 AppNode 树
    const appNodeRoot = convertShapeNodeTree(shapeNode);
    
    // 3. 用工程中的装配体名覆盖 STEP 内部的根名
    appNodeRoot.name = name;
    
    // 4. 不 delete shapeNode，因为 AppNode 持有 shape 引用
    return appNodeRoot;
}
```

**关键点**：
- `parseFile` 是 layer1 的 API，调用 WASM 解析 STEP
- `convertShapeNodeTree` 是 layer2 的 API，递归构建 AppNode 树
- STEP 文件根节点常叫 "Shapes"，这里用工程中的名称覆盖

**为什么不 delete shapeNode？**

```javascript
// layer2-bridge.js
const appNode = new AppNode({
    shape,           // ★ AppNode 持有 shape 引用
    // ...
});
```

`shape` 是 WASM 对象引用，AppNode 后续要用来做三角化（layer3），不能提前释放。

#### 5.2.3 `buildAssemblyAppNodes(doc)` — 批量构建

```javascript
export function buildAssemblyAppNodes(doc) {
    const assemblies = doc.listAssemblies();     // 列出所有装配体
    if (assemblies.length === 0) return [];

    const result = [];
    for (const asmInfo of assemblies) {
        const stepBytes = doc.getAssemblyBytes(asmInfo.tag);    // 取 STEP 字节
        if (!stepBytes) continue;
        const appNodeRoot = parseAssemblyToAppNode(stepBytes, asmInfo.name);
        result.push({
            tag: asmInfo.tag,           // ★ 装配体索引 (作为唯一标识)
            name: asmInfo.name,
            appNodeRoot,
        });
    }
    return result;
}
```

**返回结构**：

```javascript
[
    {
        tag: 0,                    // 在 doc.assemblies 中的索引
        name: "asm1",
        appNodeRoot: AppNode {...}  // 根节点
    },
    {
        tag: 1,
        name: "asm2",
        appNodeRoot: AppNode {...}
    }
]
```

`tag` 在整个项目中作为装配体的唯一标识，用于：
- `project-model.assemblies` Map 的 key
- UI 层切换装配体可见性
- 移除装配体时定位

#### 5.2.4 `buildSingleAssemblyAppNode(doc, tag)` — 单个构建

```javascript
export function buildSingleAssemblyAppNode(doc, tag) {
    const stepBytes = doc.getAssemblyBytes(tag);
    if (!stepBytes) return null;
    const assemblies = doc.listAssemblies();
    const info = assemblies.find(a => a.tag === tag);
    if (!info) return null;
    const appNodeRoot = parseAssemblyToAppNode(stepBytes, info.name);
    return { tag, name: info.name, appNodeRoot };
}
```

**用途**：导入新装配体后增量渲染，不需要重新构建所有装配体。

### 5.3 设计模式分析

#### 模式：适配器模式（Adapter Pattern）

```
[被适配者]                  [适配器]                [目标接口]
STEP 字节 + WASM API  →  assembly-adapter.js  →  AppNode 树
```

`assembly-adapter.js` 适配了两个接口：
- **输入**：`doc.getAssemblyBytes(tag)` 返回 `Uint8Array`
- **输出**：layer3 期望的 `AppNode` 树

它隐藏了 WASM 解析细节，让上层只需要关心"给我 STEP 字节，我返回 AppNode"。

---

## 6. project-model.js 详解

### 6.1 文件职责

**协调层**，是整个工程管理的核心：

1. 协调 `OcafDocument` + `ProjectStore` + `AssemblyAdapter`
2. 维护"当前工程"概念（单例）
3. 通过 `events` 暴露事件回调，供 UI 订阅

### 6.2 Project 类

```javascript
class Project {
    constructor({ id, name, doc, createdAt, updatedAt }) {
        this.id = id;
        this.name = name;
        this.doc = doc;                    // OcafDocument 实例 (内存)
        this.createdAt = createdAt;
        this.updatedAt = updatedAt;
        /** @type {Map<number, {tag, name, appNodeRoot}>} */
        this.assemblies = new Map();       // 装配体缓存
        this.dirty = false;               // 是否有未保存修改
    }
}
```

**字段说明**：

| 字段 | 类型 | 含义 |
|------|------|------|
| `id` | string | UUID，IndexedDB 主键 |
| `name` | string | 工程名（可重命名） |
| `doc` | OcafDocument | 内存中的工程文档 |
| `createdAt` | number | 创建时间戳 |
| `updatedAt` | number | 最后更新时间戳 |
| `assemblies` | Map<tag, asm> | 装配体缓存（避免重复解析） |
| `dirty` | boolean | 是否有未保存修改 |

### 6.3 单例模式

```javascript
let currentProject = null;    // 模块级单例
```

**为什么用单例？**

- 同时只能打开一个工程
- UI 通过 `getCurrentProject()` 获取当前工程
- 所有操作都隐式作用于当前工程

### 6.4 事件系统

```javascript
export const events = {
    onProjectOpened: null,     // (project) => void
    onProjectClosed: null,     // (project) => void
    onAssemblyAdded: null,     // (project, {tag, name, appNodeRoot}) => void
    onAssemblyRemoved: null,   // (project, tag) => void
    onProjectSaved: null,      // (project) => void
};
```

**事件驱动模式**：

```
project-model.js (业务)
    │
    │  触发事件: events.onAssemblyAdded?.(proj, asm)
    │
    ↓
index.html (UI)
    // 订阅事件
    projectModel.events.onAssemblyAdded = (proj, asm) => {
        // 创建 THREE.Group 加到场景
        const group = buildThreeSceneTree(meshNode, ...);
        scene.add(group);
    };
```

**优点**：
- 解耦：业务层不依赖 UI 层
- 可测试：业务逻辑可独立测试
- 灵活：UI 可动态订阅/取消订阅

### 6.5 核心 API 详解

#### 6.5.1 `createProject(name)` — 新建工程

```javascript
export async function createProject(name) {
    if (currentProject) {
        throw new Error(`已有工程打开（${currentProject.name}），请先关闭`);
    }
    
    const id = store.uuid();
    const ts = nowMs();
    const doc = new OcafDocument();
    
    // 立即保存一次，建立 IndexedDB 记录
    const xbfBytes = doc.save();
    await store.put({ id, name, createdAt: ts, updatedAt: ts, xbfBytes });
    
    currentProject = new Project({ id, name, doc, createdAt: ts, updatedAt: ts });
    resetAssemblyState();              // 清空全局映射
    events.onProjectOpened?.(currentProject);  // 触发事件
    return currentProject;
}
```

**流程**：
1. 检查是否已有工程打开
2. 生成 UUID 和时间戳
3. 创建空 `OcafDocument`
4. **立即保存到 IndexedDB**（建立记录）
5. 创建 `Project` 实例
6. 重置全局状态
7. 触发 `onProjectOpened` 事件

#### 6.5.2 `openProject(id)` — 打开已有工程

```javascript
export async function openProject(id) {
    if (currentProject) {
        throw new Error(`已有工程打开（${currentProject.name}），请先关闭`);
    }
    
    const record = await store.get(id);      // 从 IndexedDB 读
    if (!record) throw new Error(`工程 ${id} 不存在`);
    
    const doc = OcafDocument.load(record.xbfBytes);    // 反序列化
    if (!doc) throw new Error(`工程 ${record.name} 加载失败`);
    
    currentProject = new Project({
        id: record.id,
        name: record.name,
        doc,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
    });
    
    resetAssemblyState();
    const asmNodes = buildAssemblyAppNodes(currentProject.doc);  // ★ 解析所有装配体
    for (const asm of asmNodes) {
        currentProject.assemblies.set(asm.tag, asm);
    }
    
    events.onProjectOpened?.(currentProject);
    return currentProject;
}
```

**关键点**：
- 从 IndexedDB 读取字节流
- `OcafDocument.load()` 反序列化
- **批量构建所有装配体的 AppNode 树**（性能开销大）
- 缓存到 `assemblies` Map，避免重复解析

#### 6.5.3 `addAssembly(id, stepBytes, name)` — 导入 STEP

```javascript
export async function addAssembly(id, stepBytes, name) {
    assertCurrent(id);
    const proj = currentProject;
    
    const tag = proj.doc.addAssemblyFromStep(stepBytes, name);  // 内存添加
    if (tag < 0) throw new Error('STEP 导入失败');
    
    // 构建单个装配体的 AppNode
    const { buildSingleAssemblyAppNode } = await import('./assembly-adapter.js');
    const asm = buildSingleAssemblyAppNode(proj.doc, tag);
    if (!asm) throw new Error(`装配体 tag=${tag} 构建失败`);
    
    proj.assemblies.set(tag, asm);
    proj.dirty = true;
    events.onAssemblyAdded?.(proj, asm);    // ★ 通知 UI 渲染
    return tag;
}
```

**关键点**：
- 用**动态 import** (`await import()`) 加载 `assembly-adapter.js` — 延迟加载
- 触发 `onAssemblyAdded` 事件让 UI 增量渲染（不重建整个场景）
- `tag` 作为返回值，UI 可用来管理对应的 THREE.Group

#### 6.5.4 `removeAssembly(id, tag)` — 移除装配体

```javascript
export async function removeAssembly(id, tag) {
    assertCurrent(id);
    const proj = currentProject;
    
    if (!proj.assemblies.has(tag)) {
        throw new Error(`装配体 tag=${tag} 不在工程 ${id} 中`);
    }
    
    // ★ 先通知 UI 移除 THREE.Group
    events.onAssemblyRemoved?.(proj, tag);
    
    // 再从内存与 OCAF 文档移除
    proj.assemblies.delete(tag);
    const ok = proj.doc.removeAssembly(tag);   // 标记删除
    if (!ok) console.warn(`OCAF 移除装配体 tag=${tag} 失败`);
    proj.dirty = true;
}
```

**重要顺序**：
1. **先触发 UI 事件**（让 UI 从场景移除 THREE.Group）
2. **再从内存删除**（Map + 数组）

为什么？因为 UI 可能需要从 `proj.assemblies` 取 `appNodeRoot` 来找到对应的 Group。如果先删内存，UI 就找不到了。

#### 6.5.5 `saveProject(id)` — 保存工程

```javascript
export async function saveProject(id) {
    assertCurrent(id);
    const proj = currentProject;
    
    const xbfBytes = proj.doc.save();    // 序列化为字节流
    const ts = nowMs();
    
    await store.put({
        id: proj.id,
        name: proj.name,
        createdAt: proj.createdAt,
        updatedAt: ts,
        xbfBytes,
    });
    
    proj.updatedAt = ts;
    proj.dirty = false;
    events.onProjectSaved?.(proj);
}
```

**流程**：
1. `doc.save()` 序列化整个工程为 `.occf` 字节流
2. `store.put()` 写入 IndexedDB
3. 更新时间戳和 `dirty` 标志
4. 触发 `onProjectSaved` 事件

#### 6.5.6 `closeProject(id)` — 关闭工程

```javascript
export function closeProject(id) {
    assertCurrent(id);
    const proj = currentProject;
    
    proj.doc.delete();             // 释放 OCAF 文档
    proj.assemblies.clear();        // 清空缓存
    currentProject = null;
    events.onProjectClosed?.(proj);
}
```

### 6.6 错误处理与防御

```javascript
function assertCurrent(id) {
    if (!currentProject || currentProject.id !== id) {
        throw new Error(`工程 ${id} 未打开（当前工程: ${currentProject?.id ?? '无'}）`);
    }
}
```

**作用**：所有需要当前工程的操作都先断言，避免误操作其他工程。

---

## 7. 完整数据流分析

### 7.1 用户场景：从新建到保存

```
用户: "新建工程, 名为 test"
    ↓
projectModel.createProject("test")
    │
    ├─ new OcafDocument()                          [ocaf-document.js]
    ├─ doc.save() → xbfBytes (空工程的字节流)       [ocaf-document.js]
    ├─ store.put({id, name, xbfBytes, ...})        [project-store.js]
    │      ↓
    │   IndexedDB: cad-projects.projects 表
    │      ┌─────────────────────────────────┐
    │      │ id: "uuid-xxx"                  │
    │      │ name: "test"                    │
    │      │ createdAt: 1719489600000        │
    │      │ updatedAt: 1719489600000        │
    │      │ xbfBytes: Uint8Array(空工程)    │
    │      └─────────────────────────────────┘
    │
    ├─ currentProject = new Project({...})
    └─ events.onProjectOpened?.(currentProject)    [触发事件]
           ↓
        UI: 显示工程名, 启用导入按钮

用户: "导入 STEP 文件 asm1.step"
    ↓
projectModel.addAssembly(id, stepBytes, "asm1")
    │
    ├─ doc.addAssemblyFromStep(stepBytes, "asm1")  [ocaf-document.js]
    │      → tag = 0
    │
    ├─ buildSingleAssemblyAppNode(doc, 0)          [assembly-adapter.js]
    │      │
    │      ├─ doc.getAssemblyBytes(0) → stepBytes  [ocaf-document.js]
    │      ├─ parseFile(stepBytes, 'step')          [layer1-wasm.js]
    │      │      → shapeNode (WASM 对象)
    │      └─ convertShapeNodeTree(shapeNode)      [layer2-bridge.js]
    │             → appNodeRoot (AppNode 树)
    │
    ├─ proj.assemblies.set(0, {tag:0, name, appNodeRoot})
    └─ events.onAssemblyAdded?.(proj, asm)
           ↓
        UI: 
           meshAppNodeTree(appNodeRoot)            [layer3-mesh.js]
              → meshNode (含 meshData)
           buildThreeSceneTree(meshNode)             [layer4-three.js]
              → THREE.Group
           scene.add(group)
           renderer.render(scene, camera)

用户: "保存工程"
    ↓
projectModel.saveProject(id)
    │
    ├─ doc.save() → xbfBytes (含 asm1 的 STEP)      [ocaf-document.js]
    │      [.occf 格式序列化]
    │
    ├─ store.put({...xbfBytes, updatedAt})           [project-store.js]
    │      → IndexedDB 更新记录
    │
    └─ events.onProjectSaved?.(proj)
           ↓
        UI: 显示"已保存"提示
```

### 7.2 用户场景：重新打开工程

```
用户: "打开工程 test"
    ↓
projectModel.openProject(id)
    │
    ├─ store.get(id) → record                       [project-store.js]
    │      ← IndexedDB 读取
    │
    ├─ OcafDocument.load(record.xbfBytes) → doc     [ocaf-document.js]
    │      [.occf 格式反序列化]
    │
    ├─ currentProject = new Project({..., doc})
    │
    ├─ resetAssemblyState()                         [assembly-adapter.js]
    │      → 清空 nodeIdToAppNode, 重置 _nodeIdSeq
    │
    ├─ buildAssemblyAppNodes(doc)                   [assembly-adapter.js]
    │      │
    │      └─ for 每个装配体:
    │           parseAssemblyToAppNode(stepBytes, name)
    │              → 重新解析 STEP, 重建 AppNode 树
    │
    ├─ proj.assemblies.set(tag, asm)  // 缓存所有装配体
    └─ events.onProjectOpened?.(currentProject)
           ↓
        UI: 遍历 assemblies, 为每个创建 THREE.Group
```

### 7.3 数据持久化与恢复

```
保存:
    内存 Project 对象
        │ doc (OcafDocument)
        │   └─ assemblies[] (含 STEP 字节)
        ↓
    doc.save() 序列化
        ↓
    .occf 字节流 (Uint8Array)
        ↓
    store.put() → IndexedDB
        ↓
    cad-projects.projects 表
        └─ xbfBytes 字段

加载:
    IndexedDB 读取
        ↓
    store.get(id) → record
        ↓
    OcafDocument.load(record.xbfBytes)
        ↓
    .occf 字节流反序列化
        ↓
    OcafDocument 对象 (assemblies[] 恢复)
        ↓
    buildAssemblyAppNodes(doc)
        ↓
    重新解析 STEP → AppNode 树 (★ 耗时操作)
```

**重要点**：保存时只存 STEP 字节，加载时需要**重新解析 STEP**。这是降级方案的代价。

---

## 8. 关键设计点剖析

### 8.1 标记删除 vs 真删除

**问题**：删除装配体时如何保持索引稳定？

```javascript
// ocaf-document.js
removeAssembly(tag) {
    // ...
    this.assemblies[tag] = null;    // 标记删除, 不用 splice
    return true;
}
```

**为什么？**

`tag` 在整个系统中作为唯一标识：
- `project-model.assemblies` Map 的 key
- UI 层管理 `nodeIdToGroup` 映射
- 事件回调传递 `tag`

如果用 `splice`：
```
assemblies = [A, B, C]    tag 0, 1, 2
splice(1, 1)              删除 B
assemblies = [A, C]       tag 0, 1  ← C 的 tag 从 2 变成 1!
```

导致：
- Map 中的 key 错位
- UI 中的 nodeIdToGroup 找不到对应 Group
- 已注册的事件回调引用错误的 tag

**标记删除**：
```
assemblies = [A, B, C]    tag 0, 1, 2
assemblies[1] = null       标记删除 B
assemblies = [A, null, C]  tag 0, 1, 2  ← 索引稳定
```

### 8.2 事件驱动架构

**问题**：业务层如何通知 UI？

**方案**：用 `events` 对象暴露回调

```javascript
// project-model.js
export const events = {
    onAssemblyAdded: null,
    // ...
};

// 触发
events.onAssemblyAdded?.(proj, asm);    // ?. 安全调用

// index.html (UI 层)
projectModel.events.onAssemblyAdded = (proj, asm) => {
    // 创建 THREE.Group 加到场景
    const group = buildThreeSceneTree(meshNode, ...);
    scene.add(group);
    nodeIdToGroup.set(asm.tag, group);    // 用 tag 关联
};
```

**优点**：
- 业务层不知道 UI 存在（解耦）
- UI 可动态替换回调
- 可测试：测试时 mock 回调

### 8.3 单例 + 全局状态重置

```javascript
// project-model.js
let currentProject = null;    // 单例

// assembly-adapter.js
export function resetAssemblyState() {
    clearNodeMap();       // 清空 layer2-bridge.js 的全局 Map
    resetNodeIdSeq();     // 重置 nodeId 序列
}
```

**何时重置**：
- `createProject` — 新建工程
- `openProject` — 打开工程

**为什么？**

`layer2-bridge.js` 用全局变量维护映射：
```javascript
const nodeIdToAppNode = new Map();
let _nodeIdSeq = 0;
```

如果不重置：
- 旧工程的 nodeId 仍在 Map 中（内存泄漏）
- 新工程的 nodeId 从大数开始（虽然功能正常，但不美观）
- 调试时难以追踪

### 8.4 动态 import 延迟加载

```javascript
// project-model.js
export async function addAssembly(id, stepBytes, name) {
    // ...
    const { buildSingleAssemblyAppNode } = await import('./assembly-adapter.js');
    // ...
}
```

**为什么用动态 import？**

- 首次加载时不解析 `assembly-adapter.js`（减少启动时间）
- 只在真正需要导入 STEP 时才加载
- 现代 JS 的代码分割特性

### 8.5 事件触发顺序

```javascript
// project-model.js (removeAssembly)
events.onAssemblyRemoved?.(proj, tag);    // ① 先通知 UI
proj.assemblies.delete(tag);              // ② 再删内存
```

**为什么先通知 UI？**

UI 在回调中可能需要访问 `proj.assemblies.get(tag)` 来找到 `appNodeRoot`，再通过 `nodeIdToGroup` 找到对应的 THREE.Group。如果先删内存，UI 就找不到了。

### 8.6 字节流拷贝 vs 引用

```javascript
// ocaf-document.js (load 方法)
const stepBytes = bytes.slice(offset, offset + stepLen);    // ★ slice 拷贝
// 而非
const stepBytes = bytes.subarray(offset, offset + stepLen); // 引用
```

**为什么用 `slice` 而非 `subarray`？**

- `subarray` 返回视图（共享内存）
- `slice` 返回拷贝（独立内存）

如果用 `subarray`：
- 解析时修改原 `bytes` 会影响 `stepBytes`
- WASM 解析时可能持有引用，导致内存无法释放

`slice` 拷贝确保数据独立性，避免意外修改。

---

## 9. 常见问题与排错

### 9.1 Q: 打开工程后，装配体不显示？

**A:** 检查事件订阅：

```javascript
// index.html
projectModel.events.onAssemblyAdded = (proj, asm) => {
    // 是否正确创建 THREE.Group?
    // 是否加到 scene?
    // 是否触发 render?
};
```

### 9.2 Q: 删除装配体后，THREE.Group 还在场景中？

**A:** 检查事件回调：

```javascript
projectModel.events.onAssemblyRemoved = (proj, tag) => {
    const group = nodeIdToGroup.get(tag);
    if (group) {
        scene.remove(group);
        nodeIdToGroup.delete(tag);
    }
};
```

### 9.3 Q: 保存后再次打开，工程为空？

**A:** 检查序列化：

```javascript
// 检查 save() 是否正确序列化
const bytes = doc.save();
console.log('occf size:', bytes.byteLength);    // 应该 > 0

// 检查 load() 是否正确反序列化
const doc2 = OcafDocument.load(bytes);
console.log('assemblies:', doc2.listAssemblies());    // 应该非空
```

### 9.4 Q: IndexedDB 写入失败？

**A:** 检查浏览器隐私模式：

```javascript
// 隐私模式下 IndexedDB 可能不可用
try {
    await store.put(record);
} catch (e) {
    if (e.name === 'InvalidStateError') {
        alert('请关闭隐私模式');
    }
}
```

### 9.5 Q: 切换工程后，nodeId 冲突？

**A:** 确保调用了 `resetAssemblyState()`：

```javascript
// project-model.js
export async function openProject(id) {
    // ...
    resetAssemblyState();    // ★ 必须调用
    // ...
}
```

---

## 10. 学习要点总结

### 10.1 核心概念

| 概念 | 文件 | 说明 |
|------|------|------|
| OCAF 降级方案 | ocaf-document.js | 纯 JS 替代 C++ OCAF |
| 二进制序列化 | ocaf-document.js | `.occf` 格式 (MAGIC + JSON + 二进制块) |
| IndexedDB | project-store.js | 浏览器端大容量存储 |
| 适配器模式 | assembly-adapter.js | STEP → AppNode 桥接 |
| 事件驱动 | project-model.js | 解耦业务与 UI |
| 单例模式 | project-model.js | 同时只有一个工程 |
| 标记删除 | ocaf-document.js | 保持索引稳定 |

### 10.2 设计模式总结

| 模式 | 应用位置 | 作用 |
|------|---------|------|
| **单例** | `currentProject` | 同时只一个工程 |
| **适配器** | `assembly-adapter.js` | STEP → AppNode |
| **观察者/事件** | `events` 对象 | 业务通知 UI |
| **标记删除** | `removeAssembly` | 保持索引稳定 |
| **分层架构** | 四个文件 | 职责分离 |
| **延迟加载** | 动态 `import()` | 性能优化 |

### 10.3 关键代码片段

#### 二进制序列化模式

```javascript
const block = new Uint8Array(blockSize);
const dv = new DataView(block.buffer);
dv.setUint32(0, nameBytes.length, true);    // 写入 (LE)
block.set(nameBytes, 4);

// 读取
const len = dv.getUint32(offset, true);      // 读取 (LE)
const name = new TextDecoder().decode(bytes.subarray(offset, offset + len));
```

#### IndexedDB Promise 封装模式

```javascript
function operation(args) {
    return new Promise((resolve, reject) => {
        const req = indexedDB.method(args);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}
```

#### 事件触发模式

```javascript
// 定义
export const events = { onXxx: null };

// 触发 (业务层)
events.onXxx?.(data);

// 订阅 (UI 层)
events.onXxx = (data) => { /* handle */ };
```

### 10.4 扩展方向

#### 10.4.1 支持装配体位置变换

当前方案不支持，每次重新解析 STEP。要支持需要：
1. 在 `OcafDocument` 中存储 location 矩阵
2. 在 `AppNode` 中应用变换
3. 修改 `.occf` 格式

#### 10.4.2 支持属性树（颜色、命名）

当前依赖 STEP 自身。要支持需要：
1. 扩展 `OcafDocument` 存储属性
2. 在 `AppNode` 中合并属性
3. layer3/4 应用属性

#### 10.4.3 支持装配体引用（实例化）

当前每个装配体独立。要支持实例化需要：
1. 存储"原型"和"实例"关系
2. 共享几何数据，只存变换矩阵

### 10.5 学习路径建议

```
1. 先读 ocaf-document.js
   → 理解数据结构 + 序列化

2. 再读 project-store.js
   → 理解 IndexedDB 持久化

3. 然后读 assembly-adapter.js
   → 理解 STEP 到 AppNode 的桥接

4. 最后读 project-model.js
   → 理解整体协调 + 事件驱动

5. 配合 index.html
   → 看事件如何被订阅, 理解完整闭环
```

### 10.6 完整调用链

```
用户操作
    ↓
project-model.js (协调)
    ↓
    ├── ocaf-document.js (内存数据)
    │       ↓
    │   .occf 字节流 (序列化)
    │       ↓
    ├── project-store.js (IndexedDB)
    │
    └── assembly-adapter.js (桥接)
            ↓
        layer1-wasm.js (STEP 解析)
            ↓
        layer2-bridge.js (AppNode 树)
            ↓
        layer3-mesh.js (网格化)
            ↓
        layer4-three.js (THREE.Group)
            ↓
        index.html (渲染)
```

---

## 附录：文件依赖关系

```
project-model.js
    ├── OcafDocument (from ocaf-document.js)
    ├── * as store (from project-store.js)
    │       └── (无其他依赖)
    ├── buildAssemblyAppNodes (from assembly-adapter.js)
    │       ├── parseFile (from layer1-wasm.js)
    │       │       └── chili-wasm.js (WASM)
    │       ├── convertShapeNodeTree (from layer2-bridge.js)
    │       ├── clearNodeMap (from layer2-bridge.js)
    │       └── resetNodeIdSeq (from layer2-bridge.js)
    └── buildSingleAssemblyAppNode (动态 import from assembly-adapter.js)
```

---

**文档结束**

本模块是渲染管线的工程管理层，理解这四个文件后，可以清晰看到：
- 数据如何在内存、IndexedDB、WASM 之间流转
- 业务逻辑如何通过事件解耦 UI
- 持久化如何通过自定义二进制格式实现

后续可以扩展到：
- 真 OCAF 升级（emsdk 升级后）
- 多工程同时打开（移除单例限制）
- 装配体引用与变换矩阵
