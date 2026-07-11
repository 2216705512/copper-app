// ============================================================
// tool-menu.js — 工具下拉菜单 切换与关闭
// ============================================================
import { dom } from '../app/dom.js';

// 下拉切换
dom.toolMenuBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  dom.projectMenu.classList.remove('open');
  dom.viewMenu.classList.remove('open');
  dom.toolMenu.classList.toggle('open');
});

// 点击菜单项后关闭下拉
dom.toolMenu.addEventListener('click', () => {
  dom.toolMenu.classList.remove('open');
});
