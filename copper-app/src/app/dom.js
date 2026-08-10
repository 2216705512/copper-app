// ============================================================
// dom.js — 所有 DOM 元素引用 (集中管理, 避免散落各处)
// ============================================================

export const dom = {
  // 顶部工具栏
  status: document.getElementById('status'),
  assemblyFileInput: document.getElementById('assemblyFileInput'),

  // 工程下拉菜单
  projectDropdown: document.getElementById('projectDropdown'),
  projectMenuBtn: document.getElementById('projectMenuBtn'),
  projectMenu: document.getElementById('projectMenu'),
  pmCurrentName: document.getElementById('pmCurrentName'),
  pmNew: document.getElementById('pmNew'),
  pmOpen: document.getElementById('pmOpen'),
  pmSave: document.getElementById('pmSave'),
  pmManage: document.getElementById('pmManage'),
  pmAddAsm: document.getElementById('pmAddAsm'),
  pmLoadLocal: document.getElementById('pmLoadLocal'),
  pmClose: document.getElementById('pmClose'),
  pmExport: document.getElementById('pmExport'),

  // 工具下拉菜单
  toolDropdown: document.getElementById('toolDropdown'),
  toolMenuBtn: document.getElementById('toolMenuBtn'),
  toolMenu: document.getElementById('toolMenu'),

  // 视图下拉菜单
  viewDropdown: document.getElementById('viewDropdown'),
  viewMenuBtn: document.getElementById('viewMenuBtn'),
  viewMenu: document.getElementById('viewMenu'),

  // 展开参数与按钮 (工程管理弹窗中的工艺参数 dropdown)
  pmProcessSelect: document.getElementById('pmProcessSelect'),
  pmProcessDetailBtn: document.getElementById('pmProcessDetailBtn'),
  unfoldBtn: document.getElementById('unfoldBtn'),
  batchUnfoldBtn: document.getElementById('batchUnfoldBtn'),
  restoreBtn: document.getElementById('restoreBtn'),
  backCompareBtn: document.getElementById('backCompareBtn'),
  classifyBtn: document.getElementById('classifyBtn'),
  loadClassifyInput: document.getElementById('loadClassifyInput'),
  measureBtn: document.getElementById('measureBtn'),
  lapWireBtn: document.getElementById('lapWireBtn'),

  // 3D 画布
  canvas3d: document.getElementById('canvas3d'),

  // 左侧资源管理器 (Explorer) - 支持 PIN 针固定/自动隐藏
  explorerPanel: document.getElementById('explorerPanel'),
  explorerContent: document.getElementById('explorerContent'),
  explorerNewBtn: document.getElementById('explorerNewBtn'),
  explorerRefreshBtn: document.getElementById('explorerRefreshBtn'),
  explorerResizer: document.getElementById('explorerResizer'),
  explorerPinBtn: document.getElementById('explorerPinBtn'),
  explorerClearBtn: document.getElementById('explorerClearBtn'),
  explorerEdgeTab: document.getElementById('explorerEdgeTab'),

  // 左侧模型树
  treeContent: document.getElementById('treeContent'),
  asmTabs: document.getElementById('asmTabs'),

  // 右侧属性面板
  propPanel: document.getElementById('propPanel'),
  propTitle: document.getElementById('propTitle'),
  propContent: document.getElementById('propContent'),

  // 折弯动画视图
  bendOverlay: document.getElementById('bendOverlay'),
  bendCloseBtn: document.getElementById('bendCloseBtn'),
  bendCanvas: document.getElementById('bendCanvas'),
  bendControlPane: document.getElementById('bendControlPane'),
  bendPartName: document.getElementById('bendPartName'),

  // 分屏对比视图
  compareOverlay: document.getElementById('compareOverlay'),
  compareCloseBtn: document.getElementById('compareCloseBtn'),
  compareCanvasOriginal: document.getElementById('compareCanvasOriginal'),
  compareCanvasUnfolded: document.getElementById('compareCanvasUnfolded'),
  compareCadSvg: document.getElementById('compareCadSvg'),
  compareView3DBtn: document.getElementById('compareView3DBtn'),
  compareViewCADBtn: document.getElementById('compareViewCADBtn'),
  compareFullscreenBtn: document.getElementById('compareFullscreenBtn'),
  compareCadFitBtn: document.getElementById('compareCadFitBtn'),
  compareDimRef: document.getElementById('compareDimRef'),
  compareLegend: document.getElementById('compareLegend'),

  // 工程管理弹窗
  projectModal: document.getElementById('projectModal'),
  pmModalClose: document.getElementById('pmModalClose'),
  pmNewName: document.getElementById('pmNewName'),
  pmCreateBtn: document.getElementById('pmCreateBtn'),
  pmRefreshBtn: document.getElementById('pmRefreshBtn'),
  pmTableBody: document.getElementById('pmTableBody'),
  pmEmpty: document.getElementById('pmEmpty'),
  pmProcess: document.getElementById('pmProcess'),
  pmProcessName: document.getElementById('pmProcessName'),

  // 工艺管理弹窗
  processModal: document.getElementById('processModal'),
  processModalClose: document.getElementById('processModalClose'),
  processName: document.getElementById('processName'),
  processMaterial: document.getElementById('processMaterial'),
  procFlatK: document.getElementById('procFlatK'),
  procFlatR: document.getElementById('procFlatR'),
  procVertK: document.getElementById('procVertK'),
  procVertR: document.getElementById('procVertR'),
  procTwistC: document.getElementById('procTwistC'),
  processSaveBtn: document.getElementById('processSaveBtn'),
  processResetBtn: document.getElementById('processResetBtn'),
  processRefreshBtn: document.getElementById('processRefreshBtn'),
  processTableBody: document.getElementById('processTableBody'),
  processEmpty: document.getElementById('processEmpty'),

  // 加载遮罩
  loadingOverlay: document.getElementById('loadingOverlay'),
  loadingText: document.getElementById('loadingText'),
};
