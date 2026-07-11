// ============================================================
// process-menu.js - 工艺管理弹窗 UI 与逻辑
// ============================================================
// 职责：
//   1. 工艺参数库的增删改查 UI
//   2. 工程管理中"挂载工艺"到工程的功能
//   3. 工艺参数按材料分组展示
// ============================================================

import { dom } from '../app/dom.js';
import * as processStore from '../ocaf/process-store.js';
import * as projectModel from '../ocaf/project-model.js';

// 当前编辑中的工艺 ID (null=新建)
let editingId = null;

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
        dom.processTableBody.innerHTML = '';
        if (list.length === 0) {
            dom.processEmpty.style.display = 'block';
            return;
        }
        dom.processEmpty.style.display = 'none';

        // 按材料分组
        const grouped = {};
        for (const p of list) {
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
    } catch (e) {
        dom.processEmpty.textContent = '加载失败: ' + e.message;
        dom.processEmpty.style.display = 'block';
    }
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

function loadToEditForm(record) {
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
// 挂载工艺到当前工程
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
    projectModel.setUnfoldParams(proj.id, params);
    // 同步到 UI 输入框
    if (dom.flatK) dom.flatK.value = params.flatK;
    if (dom.flatR) dom.flatR.value = params.flatR;
    if (dom.vertK) dom.vertK.value = params.vertK;
    if (dom.vertR) dom.vertR.value = params.vertR;
    if (dom.twistC) dom.twistC.value = params.twistC;
    if (dom.pmProcessName) dom.pmProcessName.textContent = `(${record.name})`;
    dom.status.textContent = `✓ 工艺 "${record.name}" 已挂载到工程: ${proj.name}`;
    dom.status.style.color = '#10b981';
}

// ============================================================
// 事件绑定
// ============================================================
dom.pmProcess.addEventListener('click', () => {
    dom.projectMenu.classList.remove('open');
    openProcessModal();
});

dom.processModalClose.addEventListener('click', closeProcessModal);
dom.processModal.addEventListener('click', (e) => {
    if (e.target === dom.processModal) closeProcessModal();
});

dom.processSaveBtn.addEventListener('click', saveProcess);
dom.processResetBtn.addEventListener('click', resetEditForm);
dom.processRefreshBtn.addEventListener('click', refreshProcessList);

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
