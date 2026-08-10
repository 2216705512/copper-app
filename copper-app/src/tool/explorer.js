// ============================================================
// explorer.js — 左侧资源管理器 (VSCode/IntelliJ 风格工程库)
// ============================================================
// 职责:
//   1. 树状展示所有工程, 每个工程作为 Workspace
//   2. 工程下统一管理: 模型 / 工艺参数 / 解析结果 / 零件列表
//   3. 内联新建 (默认名 → 自动进入编辑状态 → Enter 确认 / Esc 取消)
//   4. 内联重命名, 右键菜单 (重命名/删除/展开/收起)
//   5. 高亮当前打开的工程
//   6. 拖拽调整宽度 (持久化到 localStorage)
//
// 交互参考: VSCode Explorer + IntelliJ Project View
// ============================================================

import { dom } from '../app/dom.js';
import * as projectModel from '../ocaf/project-model.js';
import { classifyState as cs } from '../app/state.js';
import { buildPartStructuredData } from './export-feature.js';
import { clearSceneAndState } from './project.js';

// ============================================================
// 模块状态
// ============================================================

// 工程摘要列表缓存: Array<{id, name, createdAt, updatedAt, size}>
let projectListCache = [];

// 展开的工程 id 集合 (默认展开当前工程)
const expandedProjects = new Set();

// 当前正在内联编辑的状态: { mode: 'new'|'rename', id?: string, originalName?: string }
let editingState = null;

// 右键菜单 DOM (单例, 挂在 body)
let contextMenuEl = null;

// ============================================================
// 公共 API
// ============================================================

/**
 * 刷新 Explorer (重新拉取工程列表并渲染)
 * 由各模块在工程增删/状态变化时调用
 */
export async function refreshExplorer() {
    try {
        projectListCache = await projectModel.listProjects();
    } catch (e) {
        projectListCache = [];
        console.warn('[explorer] 拉取工程列表失败:', e);
    }
    renderExplorer();
}

/**
 * 自动打开最新的工程 (浏览器启动时调用)
 */
export async function autoOpenLatestProject() {
    await refreshExplorer();
    if (projectListCache.length === 0) return;
    // listAll 按 updatedAt 倒序, 第一个即最新
    const latest = projectListCache[0];
    await openProject(latest.id);
}

/**
 * 仅重渲染 (不重新拉取列表), 用于展开/收起/编辑状态切换
 */
export function renderExplorer() {
    renderTree();
}

// ============================================================
// 树渲染
// ============================================================

function renderTree() {
    const root = dom.explorerContent;
    root.innerHTML = '';

    if (projectListCache.length === 0) {
        const hint = document.createElement('div');
        hint.className = 'empty-hint';
        hint.textContent = '暂无工程, 点击右上角 ＋ 新建';
        root.appendChild(hint);
        return;
    }

    const cur = projectModel.getCurrentProject();

    for (const p of projectListCache) {
        const isCurrent = cur && cur.id === p.id;
        const isExpanded = expandedProjects.has(p.id) || isCurrent;
        if (isCurrent) expandedProjects.add(p.id); // 当前工程自动展开
        root.appendChild(buildProjectNode(p, isCurrent, isExpanded));
    }
}

/**
 * 构建单个工程节点 (含 4 个子分类)
 */
function buildProjectNode(p, isCurrent, isExpanded) {
    const node = document.createElement('div');
    node.className = 'exp-node';
    node.dataset.id = p.id;

    // === 工程行 ===
    const row = document.createElement('div');
    row.className = 'exp-row' + (isCurrent ? ' active' : '');
    row.dataset.id = p.id;

    // 展开箭头
    const toggle = document.createElement('span');
    toggle.className = 'exp-toggle' + (isExpanded ? '' : ' collapsed');
    toggle.textContent = '▼';
    toggle.title = isExpanded ? '收起' : '展开';
    toggle.onclick = (e) => {
        e.stopPropagation();
        if (expandedProjects.has(p.id)) expandedProjects.delete(p.id);
        else expandedProjects.add(p.id);
        renderTree();
    };
    row.appendChild(toggle);

    // 图标
    const icon = document.createElement('span');
    icon.className = 'exp-icon';
    icon.textContent = isCurrent ? '📂' : '📁';
    row.appendChild(icon);

    // 名称 (可内联编辑)
    const label = document.createElement('span');
    label.className = 'exp-label';
    label.textContent = p.name;
    label.dataset.id = p.id;
    label.title = p.name;
    // 单击: 打开工程 (仅当不在编辑态)
    label.onclick = () => {
        if (editingState) return;
        openProject(p.id);
    };
    // 双击: 重命名
    label.ondblclick = (e) => {
        e.stopPropagation();
        startRename(p.id);
    };
    row.appendChild(label);

    // 右侧元信息 (更新时间)
    const meta = document.createElement('span');
    meta.className = 'exp-meta';
    const date = new Date(p.updatedAt);
    meta.textContent = `${date.getMonth() + 1}/${date.getDate()}`;
    meta.title = `更新于 ${date.toLocaleString('zh-CN')}`;
    row.appendChild(meta);

    // 右键菜单
    row.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        showContextMenu(e.clientX, e.clientY, p);
    };

    node.appendChild(row);

    // === 子分类容器 ===
    const childWrap = document.createElement('div');
    childWrap.className = 'exp-children' + (isExpanded ? '' : ' collapsed');
    childWrap.appendChild(buildSubNode(p, '📦', '模型', getModelMeta(p), 'model'));
    childWrap.appendChild(buildSubNode(p, '🔧', '工艺参数', getProcessMeta(p), 'process'));
    childWrap.appendChild(buildSubNode(p, '🏷', '解析结果', getParseResultMeta(p), 'parse'));
    childWrap.appendChild(buildSubNode(p, '📋', '零件列表', getPartsListMeta(p), 'parts'));
    node.appendChild(childWrap);

    return node;
}

/**
 * 构建子分类行 (模型/工艺参数/解析结果/零件列表)
 */
function buildSubNode(p, icon, title, metaText, kind) {
    const row = document.createElement('div');
    row.className = 'exp-row sub';
    row.dataset.kind = kind;
    row.dataset.id = p.id;

    const iconEl = document.createElement('span');
    iconEl.className = 'exp-icon';
    iconEl.textContent = icon;
    row.appendChild(iconEl);

    const label = document.createElement('span');
    label.className = 'exp-label';
    label.textContent = title;
    row.appendChild(label);

    const meta = document.createElement('span');
    meta.className = 'exp-meta';
    meta.textContent = metaText;
    row.appendChild(meta);

    row.onclick = (e) => {
        e.stopPropagation();
        handleSubClick(p, kind);
    };

    // ★ "零件列表" 子节点支持右键菜单: 导出全部 JSON
    if (kind === 'parts') {
        row.oncontextmenu = (e) => {
            e.preventDefault();
            e.stopPropagation();
            showPartsSubContextMenu(e.clientX, e.clientY, p);
        };
    }
    return row;
}

// ============================================================
// 零件列表子节点右键菜单
// ============================================================

function showPartsSubContextMenu(x, y, project) {
    hideContextMenu();
    const cur = projectModel.getCurrentProject();
    const isCurrent = cur && cur.id === project.id;
    const partsCount = (isCurrent && cs.partClassifyCache)
        ? [...cs.partClassifyCache.values()].filter(info => info.type === 0).length
        : 0;

    const menu = document.createElement('div');
    menu.className = 'exp-context-menu';
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';

    const addItem = (text, opts, onClick) => {
        const item = document.createElement('div');
        item.className = 'cm-item' + (opts.danger ? ' danger' : '') + (opts.disabled ? ' disabled' : '');
        item.textContent = text;
        if (!opts.disabled) {
            item.onclick = () => { hideContextMenu(); onClick(); };
        }
        menu.appendChild(item);
    };

    addItem(`⬇ 导出全部零件 JSON (${partsCount})`, { disabled: partsCount === 0 }, () => exportAllPartsJson(project));
    if (!isCurrent) {
        addItem('📂 先打开工程再导出', { disabled: true }, () => {});
    } else if (partsCount === 0) {
        addItem('⚠ 暂无条料加工零件', { disabled: true }, () => {});
    }

    document.body.appendChild(menu);
    contextMenuEl = menu;

    // 边界修正
    const rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 4) + 'px';
    if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 4) + 'px';
}

// ============================================================
// 导出当前项目全部条料加工零件的汇总 JSON
// ============================================================

async function exportAllPartsJson(project) {
    const cur = projectModel.getCurrentProject();
    if (!cur || cur.id !== project.id) {
        dom.status.textContent = '⚠ 请先打开该工程再导出';
        dom.status.style.color = '#f59e0b';
        return;
    }
    if (!cs.partClassifyCache || cs.partClassifyCache.size === 0) {
        dom.status.textContent = '⚠ 当前工程尚未完成解析, 无法导出';
        dom.status.style.color = '#f59e0b';
        return;
    }

    dom.loadingOverlay.classList.remove('hidden');
    dom.loadingText.textContent = '⬇ 正在汇总零件 JSON...';
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

    try {
        // 收集所有 type=0 (条料加工) 零件的 nodeId
        const partEntries = [...cs.partClassifyCache.entries()]
            .filter(([_, info]) => info.type === 0);

        if (partEntries.length === 0) {
            dom.status.textContent = '⚠ 该工程暂无条料加工零件';
            dom.status.style.color = '#f59e0b';
            return;
        }

        const parts = [];
        const errors = [];
        for (const [nodeId] of partEntries) {
            try {
                const data = buildPartStructuredData(nodeId);
                if (data) parts.push(data);
            } catch (e) {
                errors.push({ nodeId, msg: e.message });
            }
        }

        const summary = {
            project: { name: cur.name, exportedAt: new Date().toISOString(), partsCount: parts.length },
            parts,
            ...(errors.length > 0 ? { errors } : {}),
        };

        const jsonStr = JSON.stringify(summary, null, 2);
        const blob = new Blob([jsonStr], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const safeName = (cur.name || 'project').replace(/[^\w\u4e00-\u9fa5-]/g, '_');
        a.download = `${safeName}_parts_${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(url);

        dom.status.textContent = `✓ 已导出 ${parts.length} 个零件 JSON${errors.length > 0 ? ` (失败 ${errors.length})` : ''}`;
        dom.status.style.color = errors.length > 0 ? '#f59e0b' : '#10b981';
    } catch (e) {
        alert('导出失败: ' + e.message);
        dom.status.textContent = `✗ 导出失败: ${e.message}`;
        dom.status.style.color = '#ef4444';
    } finally {
        dom.loadingOverlay.classList.add('hidden');
    }
}

// ============================================================
// 子分类元信息计算
// ============================================================

function getModelMeta(p) {
    const proj = projectModel.getCurrentProject();
    if (proj && proj.id === p.id) {
        return `(${proj.assemblies.size})`;
    }
    // 非当前工程无法得知装配体数量, 显示短横
    return '—';
}

function getProcessMeta(p) {
    // 优先用当前工程对象的实时数据 (切换工艺后立即可见)
    const proj = projectModel.getCurrentProject();
    if (proj && proj.id === p.id) {
        return proj.processName || '未挂载';
    }
    // 非当前工程: 从 listProjects 返回的记录中获取
    return p.processName || '未挂载';
}

function getParseResultMeta(p) {
    const proj = projectModel.getCurrentProject();
    if (proj && proj.id === p.id) {
        const cnt = cs.partClassifyCache?.size || 0;
        return cnt > 0 ? `已解析 (${cnt})` : '未解析';
    }
    return '—';
}

function getPartsListMeta(p) {
    const proj = projectModel.getCurrentProject();
    if (proj && proj.id === p.id) {
        // 条料加工(type=0)零件数
        let n = 0;
        if (cs.partClassifyCache) {
            for (const info of cs.partClassifyCache.values()) {
                if (info.type === 0) n++;
            }
        }
        return `(${n})`;
    }
    return '—';
}

function isDefaultParams(up) {
    if (!up) return true;
    return up.flatK === -1 && up.flatR === -1 && up.vertK === -1 && up.vertR === -1 && up.twistC === 1.0;
}

// ============================================================
// 子分类点击处理
// ============================================================

async function handleSubClick(p, kind) {
    // 先确保工程已打开 (如果点击的是非当前工程, 先打开它)
    const cur = projectModel.getCurrentProject();
    if (!cur || cur.id !== p.id) {
        const opened = await openProject(p.id);
        if (!opened) return;
    }
    if (kind === 'model') {
        // 聚焦模型树面板 (无额外动作, 工程已打开即展示模型树)
        dom.treeContent?.focus();
        dom.status.textContent = `📦 模型: ${cur?.assemblies.size || 0} 个装配体`;
        dom.status.style.color = '#10b981';
    } else if (kind === 'process') {
        // 工艺参数仅显示, 不打开编辑弹窗
        const proj = projectModel.getCurrentProject();
        const name = proj?.processName || '未挂载';
        dom.status.textContent = `🔧 当前工艺参数: ${name} (如需修改请点击工具栏"工艺管理")`;
        dom.status.style.color = '#3b82f6';
    } else if (kind === 'parse') {
        // 进入 CAM 视图 (若已解析) 或提示先解析
        const proj = projectModel.getCurrentProject();
        if (cs.partClassifyCache && cs.partClassifyCache.size > 0) {
            if (!cs.classificationView) dom.classifyBtn?.click();
        } else {
            dom.status.textContent = '⚠ 该工程尚未解析, 请先进入 CAM 视图执行分类';
            dom.status.style.color = '#f59e0b';
            // 直接尝试进入 CAM 视图触发分类
            dom.classifyBtn?.click();
        }
    } else if (kind === 'parts') {
        // 聚焦模型树 (条料加工零件在树中展示)
        if (!cs.classificationView) dom.classifyBtn?.click();
        dom.status.textContent = `📋 零件列表已展示在模型树`;
        dom.status.style.color = '#10b981';
    }
}

// ============================================================
// 打开工程
// ============================================================

async function openProject(id) {
    const cur = projectModel.getCurrentProject();
    if (cur && cur.id === id) return true; // 已是当前工程
    if (cur) {
        if (cur.dirty && !confirm(`当前工程 "${cur.name}" 有未保存改动, 确认切换?`)) return false;
        projectModel.closeProject(cur.id);
    }
    dom.loadingOverlay.classList.remove('hidden');
    dom.loadingText.textContent = '📂 打开工程...';
    await new Promise(r => setTimeout(r, 50));
    try {
        await projectModel.openProject(id);
        return true;
    } catch (e) {
        alert('打开失败: ' + e.message);
        return false;
    } finally {
        dom.loadingOverlay.classList.add('hidden');
    }
}

// ============================================================
// 内联新建工程
// ============================================================

function startNewProjectInline() {
    const cur = projectModel.getCurrentProject();
    if (cur) {
        if (!confirm(`当前工程 "${cur.name}" 已打开, 新建工程将关闭当前工程。继续?`)) return;
        projectModel.closeProject(cur.id);
        clearSceneAndState();
    }
    // 在列表顶部插入一个临时编辑行
    const root = dom.explorerContent;
    // 先确保列表已渲染
    if (projectListCache.length === 0) {
        root.innerHTML = '';
    }
    const node = document.createElement('div');
    node.className = 'exp-node';
    const row = document.createElement('div');
    row.className = 'exp-row';
    const toggle = document.createElement('span');
    toggle.className = 'exp-toggle leaf';
    toggle.textContent = '▼';
    row.appendChild(toggle);
    const icon = document.createElement('span');
    icon.className = 'exp-icon';
    icon.textContent = '📁';
    row.appendChild(icon);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'exp-label editing';
    input.value = '新建工程';
    input.style.width = '100%';
    row.appendChild(input);
    node.appendChild(row);
    root.insertBefore(node, root.firstChild);
    editingState = { mode: 'new' };

    input.focus();
    input.select();

    let committed = false;
    const commit = async () => {
        if (committed) return; committed = true;
        const name = input.value.trim();
        if (!name) { renderTree(); editingState = null; return; }
        try {
            await projectModel.createProject(name);
            await refreshExplorer();
            dom.status.textContent = `✓ 已新建工程: ${name}`;
            dom.status.style.color = '#10b981';
        } catch (e) {
            alert('新建失败: ' + e.message);
            renderTree();
        } finally {
            editingState = null;
        }
    };
    const cancel = () => {
        if (committed) return;
        committed = true;
        editingState = null;
        renderTree();
    };
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    });
    input.addEventListener('blur', () => commit());
}

// ============================================================
// 内联重命名
// ============================================================

function startRename(id) {
    const node = dom.explorerContent.querySelector(`.exp-node[data-id="${id}"]`);
    if (!node) return;
    const row = node.querySelector('.exp-row');
    const label = row.querySelector('.exp-label');
    if (!label) return;
    const oldName = label.textContent;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'exp-label editing';
    input.value = oldName;
    input.style.width = '100%';
    label.replaceWith(input);
    editingState = { mode: 'rename', id, originalName: oldName };
    input.focus();
    input.select();

    let committed = false;
    const commit = async () => {
        if (committed) return; committed = true;
        const newName = input.value.trim();
        if (!newName || newName === oldName) {
            editingState = null;
            renderTree();
            return;
        }
        try {
            await projectModel.renameProject(id, newName);
            await refreshExplorer();
            dom.status.textContent = `✓ 已重命名: ${oldName} → ${newName}`;
            dom.status.style.color = '#10b981';
        } catch (e) {
            alert('重命名失败: ' + e.message);
            renderTree();
        } finally {
            editingState = null;
        }
    };
    const cancel = () => {
        if (committed) return;
        committed = true;
        editingState = null;
        renderTree();
    };
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    });
    input.addEventListener('blur', () => commit());
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('dblclick', (e) => e.stopPropagation());
}

// ============================================================
// 删除工程
// ============================================================

async function deleteProject(id, name) {
    if (!confirm(`确认删除工程 "${name}"? 此操作不可撤销。`)) return;
    try {
        await projectModel.deleteProject(id);
        expandedProjects.delete(id);
        await refreshExplorer();
        dom.status.textContent = `✕ 已删除工程: ${name}`;
        dom.status.style.color = '#6b7280';
    } catch (e) {
        alert('删除失败: ' + e.message);
    }
}

// ============================================================
// 右键菜单
// ============================================================

function showContextMenu(x, y, project) {
    hideContextMenu();
    const cur = projectModel.getCurrentProject();
    const isCurrent = cur && cur.id === project.id;
    const isExpanded = expandedProjects.has(project.id);

    const menu = document.createElement('div');
    menu.className = 'exp-context-menu';
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';

    const addItem = (text, opts, onClick) => {
        const item = document.createElement('div');
        item.className = 'cm-item' + (opts.danger ? ' danger' : '') + (opts.disabled ? ' disabled' : '');
        item.textContent = text;
        if (!opts.disabled) {
            item.onclick = () => { hideContextMenu(); onClick(); };
        }
        menu.appendChild(item);
    };
    const addSep = () => {
        const sep = document.createElement('div');
        sep.className = 'cm-sep';
        menu.appendChild(sep);
    };

    addItem(isCurrent ? '📂 当前工程' : '📂 打开工程', { disabled: isCurrent }, () => openProject(project.id));
    addItem('✏ 重命名', {}, () => startRename(project.id));
    addItem(isExpanded ? '▾ 收起' : '▸ 展开', {}, () => {
        if (isExpanded) expandedProjects.delete(project.id);
        else expandedProjects.add(project.id);
        renderTree();
    });
    addSep();
    addItem('🗑 删除', { danger: true }, () => deleteProject(project.id, project.name));

    document.body.appendChild(menu);
    contextMenuEl = menu;

    // 边界修正 (避免溢出屏幕)
    const rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 4) + 'px';
    if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 4) + 'px';
}

function hideContextMenu() {
    if (contextMenuEl) {
        contextMenuEl.remove();
        contextMenuEl = null;
    }
}

// 全局点击/右键关闭菜单
document.addEventListener('click', (e) => {
    if (contextMenuEl && !contextMenuEl.contains(e.target)) hideContextMenu();
});
document.addEventListener('contextmenu', (e) => {
    if (contextMenuEl && !contextMenuEl.contains(e.target) && !e.target.closest('.exp-row')) hideContextMenu();
});

// ============================================================
// 顶部按钮事件
// ============================================================

dom.explorerNewBtn.addEventListener('click', () => {
    startNewProjectInline();
});

dom.explorerRefreshBtn.addEventListener('click', () => {
    refreshExplorer();
    dom.status.textContent = '↻ 资源管理器已刷新';
    dom.status.style.color = '#10b981';
});

// ============================================================
// 清空所有工程 (需输入确认文字)
// ============================================================
dom.explorerClearBtn.addEventListener('click', () => {
    showClearAllDialog();
});

function showClearAllDialog() {
    // 若无工程, 直接提示
    if (projectListCache.length === 0) {
        dom.status.textContent = '⚠ 没有可清空的工程';
        dom.status.style.color = '#f59e0b';
        return;
    }

    const CONFIRM_TEXT = '我确认清空所有工程';
    // 遮罩
    const overlay = document.createElement('div');
    overlay.style.cssText = `
        position:fixed; inset:0; background:rgba(0,0,0,0.5);
        z-index:9999; display:flex; align-items:center; justify-content:center;
    `;
    // 对话框
    const dlg = document.createElement('div');
    dlg.style.cssText = `
        background:var(--bg-card); border:1px solid var(--border);
        border-radius:8px; padding:24px; width:420px; max-width:90vw;
        box-shadow:0 8px 24px rgba(0,0,0,0.3); font-family:inherit;
    `;
    // 标题
    const title = document.createElement('div');
    title.style.cssText = 'font-size:16px; font-weight:600; color:#ef4444; margin-bottom:12px;';
    title.textContent = '⚠ 清空所有工程';
    dlg.appendChild(title);
    // 警告说明
    const desc = document.createElement('div');
    desc.style.cssText = 'font-size:13px; color:var(--text); line-height:1.6; margin-bottom:8px;';
    desc.innerHTML = `此操作将<strong style="color:#ef4444;">永久删除</strong>所有工程（共 <strong>${projectListCache.length}</strong> 个），包括其中的模型、工艺参数、解析结果等全部数据，且不可恢复。`;
    dlg.appendChild(desc);
    // 确认提示
    const hint = document.createElement('div');
    hint.style.cssText = 'font-size:12px; color:var(--text-secondary); margin:12px 0 6px;';
    hint.textContent = `请输入 "${CONFIRM_TEXT}" 以确认：`;
    dlg.appendChild(hint);
    // 输入框
    const input = document.createElement('input');
    input.type = 'text';
    input.style.cssText = `
        width:100%; padding:8px 10px; border:1px solid var(--border);
        border-radius:4px; background:var(--bg); color:var(--text);
        font-family:inherit; font-size:13px; margin-bottom:16px;
        box-sizing:border-box;
    `;
    input.placeholder = CONFIRM_TEXT;
    dlg.appendChild(input);
    // 按钮行
    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex; gap:8px; justify-content:flex-end;';
    // 取消按钮
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = '取消';
    cancelBtn.style.cssText = `
        padding:6px 16px; border:1px solid var(--border);
        background:var(--bg-card); color:var(--text);
        border-radius:4px; cursor:pointer; font-family:inherit; font-size:13px;
    `;
    cancelBtn.onclick = () => { overlay.remove(); };
    // 确认按钮
    const confirmBtn = document.createElement('button');
    confirmBtn.textContent = '清空';
    confirmBtn.style.cssText = `
        padding:6px 16px; border:1px solid #ef4444;
        background:#ef4444; color:#fff;
        border-radius:4px; cursor:pointer; font-family:inherit; font-size:13px;
        opacity:0.5; pointer-events:none;
    `;
    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(confirmBtn);
    dlg.appendChild(btnRow);
    overlay.appendChild(dlg);
    document.body.appendChild(overlay);

    // 输入校验: 必须完全匹配才能点击确认
    input.focus();
    input.addEventListener('input', () => {
        const ok = input.value === CONFIRM_TEXT;
        confirmBtn.style.opacity = ok ? '1' : '0.5';
        confirmBtn.style.pointerEvents = ok ? 'auto' : 'none';
    });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && input.value === CONFIRM_TEXT) {
            confirmBtn.click();
        } else if (e.key === 'Escape') {
            overlay.remove();
        }
    });

    // 执行清空
    confirmBtn.onclick = async () => {
        confirmBtn.textContent = '清空中…';
        confirmBtn.style.pointerEvents = 'none';
        cancelBtn.style.pointerEvents = 'none';
        try {
            const ids = projectListCache.map(p => p.id);
            for (const id of ids) {
                await projectModel.deleteProject(id);
            }
            overlay.remove();
            await refreshExplorer();
            dom.status.textContent = `🗑 已清空 ${ids.length} 个工程`;
            dom.status.style.color = '#10b981';
        } catch (e) {
            console.error('[explorer] 清空失败:', e);
            overlay.remove();
            dom.status.textContent = '✕ 清空失败: ' + e.message;
            dom.status.style.color = '#ef4444';
            await refreshExplorer();
        }
    };
}

// ============================================================
// Explorer 宽度拖拽 (持久化)
// ============================================================

(function initExplorerResizer() {
    const resizer = dom.explorerResizer;
    const panel = dom.explorerPanel;
    if (!resizer || !panel) return;

    // 恢复上次宽度
    const savedW = localStorage.getItem('explorerPanelWidth');
    if (savedW) {
        const w = Math.max(160, Math.min(400, parseInt(savedW, 10)));
        document.documentElement.style.setProperty('--explorer-w', w + 'px');
        panel.style.width = w + 'px';
    }

    // 同步 asm-tabs 左偏移 (依赖 Explorer + tree-panel 总宽度)
    function syncAsmTabsLeft() {
        const expW = parseInt(getComputedStyle(panel).width, 10) || 220;
        const treeW = parseInt(getComputedStyle(document.querySelector('.tree-panel')).width, 10) || 260;
        if (dom.asmTabs) dom.asmTabs.style.left = (expW + treeW + 10) + 'px';
    }
    // 初始同步一次 (并延迟一帧确保 layout 完成)
    requestAnimationFrame(syncAsmTabsLeft);
    window.addEventListener('resize', syncAsmTabsLeft);

    let dragging = false;
    resizer.addEventListener('mousedown', (e) => {
        e.preventDefault();
        dragging = true;
        resizer.classList.add('dragging');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
    });
    document.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        const w = Math.max(160, Math.min(400, e.clientX));
        document.documentElement.style.setProperty('--explorer-w', w + 'px');
        panel.style.width = w + 'px';
        syncAsmTabsLeft();
    });
    document.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        resizer.classList.remove('dragging');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        const w = parseInt(getComputedStyle(panel).width, 10);
        localStorage.setItem('explorerPanelWidth', w);
    });
})();

// ============================================================
// 初始加载
// ============================================================

// 延迟初始化, 等其他模块就绪
setTimeout(() => {
    refreshExplorer();
}, 200);

// ============================================================
// PIN 针固定/自动隐藏 (类似 AutoCAD/SolidWorks 的图钉)
// ============================================================
// 状态:
//   pinned (默认): 面板始终占用空间, --explorer-w 决定布局偏移
//   unpinned:       鼠标移出后面板向左收起, 显示边缘窄条
//                   鼠标悬停窄条/面板时浮动展开 (不推开 tree-panel)
// 持久化: localStorage 'explorerPinned' ('1'/'0')

let pinHoverLock = false; // 防止 mouseenter/leave 抖动

function applyPinState(pinned) {
    const panel = dom.explorerPanel;
    const edgeTab = dom.explorerEdgeTab;
    if (!panel || !edgeTab) return;

    if (pinned) {
        // 固定: 恢复 --explorer-w 到用户上次宽度, 隐藏边缘条
        panel.classList.add('pinned');
        panel.classList.remove('unpinned', 'collapsed');
        edgeTab.classList.remove('visible');
        // 恢复用户保存的宽度
        const savedW = localStorage.getItem('explorerPanelWidth') || 220;
        const w = Math.max(160, Math.min(400, parseInt(savedW, 10)));
        document.documentElement.style.setProperty('--explorer-w', w + 'px');
        panel.style.width = w + 'px';
    } else {
        // 未固定: 面板浮动, 收起后 --explorer-w = 0 (tree-panel 贴边)
        // 触发按钮在左下角, 不遮挡 tree-panel
        panel.classList.remove('pinned');
        panel.classList.add('unpinned', 'collapsed');
        edgeTab.classList.add('visible');
        document.documentElement.style.setProperty('--explorer-w', '0px');
        // 面板本身宽度保持为用户上次保存的宽度 (仅通过 transform 平移隐藏)
        const savedW = localStorage.getItem('explorerPanelWidth') || 220;
        const w = Math.max(160, Math.min(400, parseInt(savedW, 10)));
        panel.style.width = w + 'px';
    }
    // 同步 asm-tabs 左偏移
    syncAsmTabsLeftSafe();
}

function initPinBehavior() {
    const panel = dom.explorerPanel;
    const edgeTab = dom.explorerEdgeTab;
    const pinBtn = dom.explorerPinBtn;
    if (!panel || !edgeTab || !pinBtn) return;

    // 恢复上次状态 (默认固定)
    const saved = localStorage.getItem('explorerPinned');
    const pinned = saved === null ? true : saved === '1';
    applyPinState(pinned);

    // PIN 按钮点击: 切换状态
    pinBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nowPinned = !panel.classList.contains('pinned');
        localStorage.setItem('explorerPinned', nowPinned ? '1' : '0');
        applyPinState(nowPinned);
        dom.status.textContent = nowPinned
            ? '📌 资源管理器已固定'
            : '📌 资源管理器已切换为自动隐藏 (鼠标移出收起, 悬停展开)';
        dom.status.style.color = '#3b82f6';
    });

    // === 自动隐藏模式下的悬停展开逻辑 ===
    let hideTimer = null;

    // 鼠标悬停边缘条 → 展开面板
    edgeTab.addEventListener('mouseenter', () => {
        if (!panel.classList.contains('unpinned')) return;
        clearTimeout(hideTimer);
        pinHoverLock = true;
        panel.classList.remove('collapsed');
    });

    // 鼠标进入面板 → 取消收起计时
    panel.addEventListener('mouseenter', () => {
        if (!panel.classList.contains('unpinned')) return;
        clearTimeout(hideTimer);
        pinHoverLock = true;
    });

    // 鼠标离开面板 → 延迟收起 (200ms 容差, 避免抖动)
    panel.addEventListener('mouseleave', () => {
        if (!panel.classList.contains('unpinned')) return;
        pinHoverLock = false;
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            if (!pinHoverLock) {
                panel.classList.add('collapsed');
            }
        }, 200);
    });

    // 鼠标离开边缘条 → 如果未进入面板则收起
    edgeTab.addEventListener('mouseleave', () => {
        if (!panel.classList.contains('unpinned')) return;
        pinHoverLock = false;
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            if (!pinHoverLock) {
                panel.classList.add('collapsed');
            }
        }, 100);
    });

    // ESC 键: 未固定时临时收起面板 (便捷操作)
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && panel.classList.contains('unpinned') && !panel.classList.contains('collapsed')) {
            panel.classList.add('collapsed');
        }
    });
}

// 安全同步 asm-tabs 左偏移 (考虑面板浮动状态)
function syncAsmTabsLeftSafe() {
    if (!dom.asmTabs) return;
    const panel = dom.explorerPanel;
    const isPinned = panel.classList.contains('pinned');
    const expW = isPinned
        ? (parseInt(getComputedStyle(panel).width, 10) || 220)
        : 0; // 未固定时不占用布局空间
    const treePanel = document.querySelector('.tree-panel');
    const treeW = treePanel ? (parseInt(getComputedStyle(treePanel).width, 10) || 260) : 260;
    dom.asmTabs.style.left = (expW + treeW + 10) + 'px';
}

// 初始化 PIN 行为 (等 DOM 就绪)
requestAnimationFrame(() => {
    initPinBehavior();
});
