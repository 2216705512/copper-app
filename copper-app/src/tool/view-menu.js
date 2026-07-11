// ============================================================
// view-menu.js — 视图下拉菜单 切换与关闭
// ============================================================
import { dom } from '../app/dom.js';

// 下拉切换
dom.viewMenuBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  dom.projectMenu.classList.remove('open');
  dom.toolMenu.classList.remove('open');
  dom.viewMenu.classList.toggle('open');
});

// 点击菜单项后关闭下拉
dom.viewMenu.addEventListener('click', () => {
  dom.viewMenu.classList.remove('open');
});
