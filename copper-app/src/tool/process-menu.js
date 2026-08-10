// ============================================================
// process-menu.js - 工艺管理弹窗 UI 与逻辑
// ============================================================
// 职责：
//   1. 工艺参数库的增删改查 UI
//   2. 工程管理中"挂载工艺"到工程的功能 (dropdown + 详情按钮)
//   3. 工艺参数按材料分组展示
// ============================================================

import { dom } from '../app/dom.js';
import * as processStore from '../ocaf/process-store.js';
import * as projectModel from '../ocaf/project-model.js';

// 当前编辑中的工艺 ID (null=新建)
let editingId = null;

// 缓存所有工艺列表 (供 dropdown 与详情按钮使用)
let processListCache = [];

// ============================================================
// 打开/关闭弹窗
// ============================================================
export function openProcessModal() {
    dom.processModal.classList.remove('hidden');
    refreshProcessList();
    resetEditForm();
}

export function closeProcessModal() {
    dom.processModal.classList.add('hidden');
}

// ============================================================
// 刷新工艺列表
// ============================================================
async function refreshProcessList() {
    try {
        const list = await processStore.listAll();
        processListCache = Array.isArray(list) ? list : [];
        dom.processTableBody.innerHTML = '';
        if (processListCache.length === 0) {
            dom.processEmpty.style.display = 'block';
            // 同步刷新工程管理弹窗 dropdown
            refreshProcessSelect();
            return;
        }
        dom.processEmpty.style.display = 'none';

        // 按材料分组
        const grouped = {};
        for (const p of processListCache) {
            const mat = p.material || '其他';
            if (!grouped[mat]) grouped[mat] = [];
            grouped[mat].push(p);
        }

        for (const mat of Object.keys(grouped)) {
            // 分组标题行
            const groupTr = document.createElement('tr');
            groupTr.className = 'process-group-row';
            groupTr.innerHTML = `<td colspan="5"><strong>${escapeHtml(mat)}</strong> (${grouped[mat].length})</td>`;
            dom.processTableBody.appendChild(groupTr);

            for (const p of grouped[mat]) {
                const date = new Date(p.updatedAt);
                const dateStr = `${date.getMonth()+1}/${date.getDate()} ${date.getHours().toString().padStart(2,'0')}:${date.getMinutes().toString().padStart(2,'0')}`;
                const tr = document.createElement('tr');
                tr.innerHTML = `
                    <td style="padding-left:20px;">${escapeHtml(p.name)}</td>
                    <td>${p.flatK}, ${p.flatR}, ${p.vertK}, ${p.vertR}, ${p.twistC}</td>
                    <td>${dateStr}</td>
                    <td>
                        <span class="pm-act" data-act="edit" data-id="${p.id}">编辑</span>
                        <span class="pm-act" data-act="apply" data-id="${p.id}">挂载到工程</span>
                        <span class="pm-act danger" data-act="delete" data-id="${p.id}">删除</span>
                    </td>
                `;
                dom.processTableBody.appendChild(tr);
            }
        }

        // 同步刷新工程管理弹窗 dropdown
        refreshProcessSelect();
    } catch (e) {
        dom.processEmpty.textContent = '加载失败: ' + e.message;
        dom.processEmpty.style.display = 'block';
    }
}

// ============================================================
// 刷新工程管理弹窗中的工艺 dropdown
// 保留当前工程的挂载选中；返回 Promise 以便外部等待
// ============================================================
export async function refreshProcessSelect() {
    const sel = dom.pmProcessSelect;
    if (!sel) return;
    // 取当前工程挂载的工艺 ID
    const proj = projectModel.getCurrentProject();
    const currentProcessId = proj?.processId || '';
    // 取最新列表
    let list = processListCache;
    if (!list || list.length === 0) {
        try { list = await processStore.listAll(); processListCache = list; } catch (e) { list = []; }
    }
    // 重建选项
    sel.innerHTML = '';
    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = '(默认 -1 -1 -1 -1 1.0)';
    sel.appendChild(defaultOpt);
    // 按材料分组排序
    const sorted = [...list].sort((a, b) => {
        const ma = a.material || '其他';
        const mb = b.material || '其他';
        if (ma !== mb) return ma.localeCompare(mb, 'zh-CN');
        return (a.name || '').localeCompare(b.name || '', 'zh-CN');
    });
    for (const p of sorted) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = `[${p.material || '其他'}] ${p.name}`;
        sel.appendChild(opt);
    }
    // 选中当前工程挂载的工艺
    sel.value = currentProcessId;
}

// ============================================================
// 编辑表单
// ============================================================
function resetEditForm() {
    editingId = null;
    dom.processName.value = '';
    dom.processMaterial.value = '紫铜';
    dom.procFlatK.value = -1;
    dom.procFlatR.value = -1;
    dom.procVertK.value = -1;
    dom.procVertR.value = -1;
    dom.procTwistC.value = 1.0;
    dom.processSaveBtn.textContent = '＋ 新建';
}

export function loadToEditForm(record) {
    editingId = record.id;
    dom.processName.value = record.name;
    dom.processMaterial.value = record.material || '紫铜';
    dom.procFlatK.value = record.flatK;
    dom.procFlatR.value = record.flatR;
    dom.procVertK.value = record.vertK;
    dom.procVertR.value = record.vertR;
    dom.procTwistC.value = record.twistC;
    dom.processSaveBtn.textContent = '💾 保存修改';
}

/** 获取工艺列表缓存 (供 Explorer 等外部模块使用) */
export function getProcessListCache() {
    return processListCache;
}

// ============================================================
// 保存（新建或更新）
// ============================================================
async function saveProcess() {
    const name = dom.processName.value.trim();
    if (!name) { alert('请输入工艺名称'); return; }
    const params = {
        name,
        material: dom.processMaterial.value,
        flatK: parseFloat(dom.procFlatK.value),
        flatR: parseFloat(dom.procFlatR.value),
        vertK: parseFloat(dom.procVertK.value),
        vertR: parseFloat(dom.procVertR.value),
        twistC: parseFloat(dom.procTwistC.value),
    };
    const ts = Date.now();
    if (editingId) {
        const existing = await processStore.get(editingId);
        await processStore.put({ ...existing, ...params, updatedAt: ts });
    } else {
        const id = processStore.uuid();
        await processStore.put({ id, ...params, createdAt: ts, updatedAt: ts });
    }
    resetEditForm();
    refreshProcessList();
}

// ============================================================
// 挂载工艺到当前工程 (从工艺管理弹窗的"挂载到工程"按钮触发)
// ============================================================
async function applyProcessToProject(id) {
    const proj = projectModel.getCurrentProject();
    if (!proj) {
        alert('请先打开一个工程');
        return;
    }
    const record = await processStore.get(id);
    if (!record) { alert('工艺参数不存在'); return; }
    const params = {
        flatK: record.flatK,
        flatR: record.flatR,
        vertK: record.vertK,
        vertR: record.vertR,
        twistC: record.twistC,
    };
    projectModel.setUnfoldParams(proj.id, params, {
        processId: record.id,
        processName: record.name,
    });
    // 同步工程管理 dropdown 选中
    if (dom.pmProcessSelect) dom.pmProcessSelect.value = record.id;
    dom.status.textContent = `✓ 工艺 "${record.name}" 已挂载到工程: ${proj.name} — 已自动保存`;
    dom.status.style.color = '#10b981';
    // ★ 自动保存: 工艺挂载后持久化 + 刷新 Explorer
    try {
        const { autoSaveCurrentProject } = await import('./project.js');
        await autoSaveCurrentProject();
        const { refreshExplorer } = await import('./explorer.js');
        refreshExplorer();
    } catch (e) { console.warn('[applyProcess] 自动保存失败:', e); }
}

// ============================================================
// 通过工程管理 dropdown 切换工艺挂载
// ============================================================
async function onProcessSelectChange() {
    const sel = dom.pmProcessSelect;
    if (!sel) return;
    const id = sel.value;
    const proj = projectModel.getCurrentProject();
    if (!proj) {
        // 没有打开工程时，dropdown 仅做展示
        return;
    }
    if (!id) {
        // 选择"默认"
        projectModel.setUnfoldParams(proj.id, {
            flatK: -1, flatR: -1, vertK: -1, vertR: -1, twistC: 1.0,
        }, { processId: '', processName: '' });
        dom.status.textContent = `✓ 工程已恢复为默认工艺参数: ${proj.name} — 已自动保存`;
        dom.status.style.color = '#10b981';
        // ★ 自动保存: 恢复默认工艺后持久化 + 刷新 Explorer
        try {
            const { autoSaveCurrentProject } = await import('./project.js');
            await autoSaveCurrentProject();
            const { refreshExplorer } = await import('./explorer.js');
            refreshExplorer();
        } catch (e) { console.warn('[onProcessSelectChange:default] 自动保存失败:', e); }
        return;
    }
    const record = await processStore.get(id);
    if (!record) { alert('工艺参数不存在'); return; }
    const params = {
        flatK: record.flatK,
        flatR: record.flatR,
        vertK: record.vertK,
        vertR: record.vertR,
        twistC: record.twistC,
    };
    projectModel.setUnfoldParams(proj.id, params, {
        processId: record.id,
        processName: record.name,
    });
    dom.status.textContent = `✓ 工艺 "${record.name}" 已挂载到工程: ${proj.name} — 已自动保存`;
    dom.status.style.color = '#10b981';
    // ★ 自动保存: dropdown 切换工艺后持久化 + 刷新 Explorer
    try {
        const { autoSaveCurrentProject } = await import('./project.js');
        await autoSaveCurrentProject();
        const { refreshExplorer } = await import('./explorer.js');
        refreshExplorer();
    } catch (e) { console.warn('[onProcessSelectChange] 自动保存失败:', e); }
}

// ============================================================
// 详情按钮: 跳转到工艺管理弹窗并定位到当前挂载的工艺
// ============================================================
function onProcessDetailClick() {
    const proj = projectModel.getCurrentProject();
    const targetId = proj?.processId || '';
    // 打开工艺管理弹窗
    openProcessModal();
    // 若有挂载工艺，定位到编辑表单
    if (targetId) {
        const rec = processListCache.find((p) => p.id === targetId);
        if (rec) {
            loadToEditForm(rec);
        }
    }
}

// ============================================================
// 事件绑定
// ============================================================
dom.pmProcess.addEventListener('click', () => {
    openProcessModal();
});

dom.processModalClose.addEventListener('click', closeProcessModal);
dom.processModal.addEventListener('click', (e) => {
    if (e.target === dom.processModal) closeProcessModal();
});

dom.processSaveBtn.addEventListener('click', saveProcess);
dom.processResetBtn.addEventListener('click', resetEditForm);
dom.processRefreshBtn.addEventListener('click', refreshProcessList);

// 工程管理弹窗中工艺 dropdown: 切换挂载工艺
if (dom.pmProcessSelect) {
    dom.pmProcessSelect.addEventListener('change', onProcessSelectChange);
}

// 工程管理弹窗中"详情"按钮: 打开工艺管理弹窗
if (dom.pmProcessDetailBtn) {
    dom.pmProcessDetailBtn.addEventListener('click', onProcessDetailClick);
}

dom.processTableBody.addEventListener('click', async (e) => {
    const t = e.target;
    if (!t.dataset.act) return;
    const act = t.dataset.act;
    const id = t.dataset.id;
    if (act === 'edit') {
        const record = await processStore.get(id);
        if (record) loadToEditForm(record);
    } else if (act === 'apply') {
        await applyProcessToProject(id);
        closeProcessModal();
    } else if (act === 'delete') {
        if (!confirm('确认删除此工艺参数？')) return;
        try {
            await processStore.remove(id);
            if (editingId === id) resetEditForm();
            refreshProcessList();
        } catch (err) { alert('删除失败: ' + err.message); }
    }
});

// ============================================================
// 工具
// ============================================================
function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
        '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
    })[c]);
}
