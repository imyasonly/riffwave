import { t, type AppLanguage } from "@/lib/i18n-core";

export type KeymapPresetId = "idea" | "vscode" | "riffwave" | "eclipse";

export type KeymapActionId =
  | "workbench.commandPalette"
  | "workbench.settings"
  | "workbench.keymapSettings"
  | "workbench.modelHub"
  | "workbench.toggleSidebar"
  | "workbench.toggleInspector"
  | "workbench.toggleTerminal"
  | "workbench.navAi"
  | "workbench.navCode"
  | "workbench.navGit"
  | "workbench.navApi"
  | "workbench.navOps"
  | "workbench.navDb"
  | "code.findInFiles"
  | "code.replaceInFiles"
  | "code.quickOpen"
  | "code.find"
  | "code.replace"
  | "code.goToLine"
  | "code.goToDefinition"
  | "code.findUsages"
  | "code.fileOutline"
  | "code.formatDocument"
  | "code.save"
  | "code.closeTab"
  | "code.reopenClosedTab"
  | "code.splitEditor"
  | "code.compareDiff"
  | "code.nextDiff"
  | "code.prevDiff";

export type KeymapScope = "global" | "code";

export type KeymapCategory = "工作台" | "导航与搜索" | "编辑与差异";

export interface KeymapActionDef {
  id: KeymapActionId;
  category: KeymapCategory;
  categoryEn: string;
  title: string;
  titleEn: string;
  description: string;
  descriptionEn: string;
  scope: KeymapScope;
  /** Whether the shortcut is allowed to fire when focus is inside <input>/<textarea>/contenteditable */
  allowInInput: boolean;
}

export interface KeymapPresetMeta {
  id: KeymapPresetId;
  name: string;
  nameEn: string;
  shortName: string;
  description: string;
  descriptionEn: string;
  isDefault?: boolean;
}

export function getKeymapCategoryLabel(category: KeymapCategory, lang: AppLanguage): string {
  if (lang !== "en") return category;
  switch (category) {
    case "工作台":
      return "Workbench";
    case "导航与搜索":
      return "Navigation & Search";
    case "编辑与差异":
      return "Editor & Diff";
  }
}

export function getKeymapPresetCopy(
  preset: KeymapPresetMeta,
  lang: AppLanguage
): { name: string; description: string } {
  return lang === "en"
    ? { name: preset.nameEn, description: preset.descriptionEn }
    : { name: preset.name, description: preset.description };
}

export function getKeymapActionCopy(
  action: KeymapActionDef,
  lang: AppLanguage
): { category: string; title: string; description: string } {
  return lang === "en"
    ? { category: action.categoryEn, title: action.titleEn, description: action.descriptionEn }
    : { category: action.category, title: action.title, description: action.description };
}

export interface KeymapConflict {
  chord: string;
  actionIds: KeymapActionId[];
}

export interface KeymapState {
  presetId: KeymapPresetId;
  overrides: Partial<Record<KeymapActionId, string[]>>;
}

export interface KeymapImportResult {
  ok: boolean;
  format: "riffwave-json" | "idea-xml" | "vscode-json" | "unknown";
  presetId?: KeymapPresetId;
  overrides: Partial<Record<KeymapActionId, string[]>>;
  appliedCount: number;
  skippedItems: string[];
  error?: string;
}

export const KEYMAP_STORAGE_KEY = "rw.keymap.v1";
export const DOUBLE_SHIFT_CHORD = "Shift Shift";
export const DOUBLE_SHIFT_WINDOW_MS = 380;
export const CHORD_SEQUENCE_WINDOW_MS = 1000;

export const KEYMAP_PRESETS: KeymapPresetMeta[] = [
  {
    id: "idea",
    name: "IntelliJ IDEA",
    nameEn: "IntelliJ IDEA",
    shortName: "IDEA",
    description: "JetBrains 默认键位（Shift+Shift 全局搜索、Ctrl+B 跳定义、Alt+F7 查引用、Alt+1 侧栏）",
    descriptionEn: "JetBrains defaults (Shift+Shift Search Everywhere, Ctrl+B Go to Definition, Alt+F7 Find Usages, Alt+1 Sidebar)",
    isDefault: true,
  },
  {
    id: "vscode",
    name: "VS Code",
    nameEn: "VS Code",
    shortName: "VS Code",
    description: "VS Code 经典键位（Ctrl+Shift+P 命令、Ctrl+P 快开、F12 跳定义、Ctrl+K Ctrl+S 快捷键）",
    descriptionEn: "Classic VS Code bindings (Ctrl+Shift+P Commands, Ctrl+P Quick Open, F12 Go to Definition, Ctrl+K Ctrl+S Keybindings)",
  },
  {
    id: "riffwave",
    name: "RiffWave 经典",
    nameEn: "RiffWave Classic",
    shortName: "RiffWave",
    description: "RiffWave 经典组合（Ctrl+K 命令、Alt+1..5 模块切换、Ctrl+B 侧栏、Ctrl+P 快开）",
    descriptionEn: "Classic RiffWave bindings (Ctrl+K Command Palette, Alt+1..5 Switch Workspace, Ctrl+B Sidebar, Ctrl+P Quick Open)",
  },
  {
    id: "eclipse",
    name: "Eclipse",
    nameEn: "Eclipse",
    shortName: "Eclipse",
    description: "Eclipse Default 键位（Ctrl+3 快访、Ctrl+Shift+R 快开、F3 跳定义、Ctrl+H 全局搜索）",
    descriptionEn: "Eclipse Default bindings (Ctrl+3 Quick Access, Ctrl+Shift+R Open Resource, F3 Open Declaration, Ctrl+H Search)",
  },
];

export const KEYMAP_ACTIONS: KeymapActionDef[] = [
  // 工作台
  {
    id: "workbench.commandPalette",
    category: "工作台",
    categoryEn: "Workbench",
    title: "命令面板 / 全局搜索",
    titleEn: "Command Palette / Search Everywhere",
    description: "快速检索模块、操作、主题与全局命令",
    descriptionEn: "Quickly search workspaces, actions, themes, and global commands",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.settings",
    category: "工作台",
    categoryEn: "Workbench",
    title: "打开设置中心",
    titleEn: "Open Settings Center",
    description: "打开外观主题、模块开关、编辑器、终端、Git 与更新设置",
    descriptionEn: "Open appearance, modules, editor, terminal, Git, and update settings",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.keymapSettings",
    category: "工作台",
    categoryEn: "Workbench",
    title: "打开快捷键设置",
    titleEn: "Open Keyboard Shortcuts",
    description: "切换键位方案、自定义快捷键与导入导出",
    descriptionEn: "Switch keymap presets, customize bindings, and import/export keymaps",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.modelHub",
    category: "工作台",
    categoryEn: "Workbench",
    title: "模型供应商与网关中心",
    titleEn: "Model Providers & Gateway Hub",
    description: "管理模型配置、本地协议网关与 CLI 探测",
    descriptionEn: "Manage model providers, local protocol gateway, and CLI detection",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.toggleSidebar",
    category: "工作台",
    categoryEn: "Workbench",
    title: "折叠 / 展开左侧栏",
    titleEn: "Toggle Left Sidebar",
    description: "切换当前模块的左侧会话栏或资源管理器",
    descriptionEn: "Toggle the left session list or file explorer in the active workspace",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.toggleInspector",
    category: "工作台",
    categoryEn: "Workbench",
    title: "折叠 / 展开右侧检视抽屉",
    titleEn: "Toggle Right Inspector",
    description: "切换右侧上下文与工具检视面板",
    descriptionEn: "Toggle the right-hand context and tool inspector drawer",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.toggleTerminal",
    category: "工作台",
    categoryEn: "Workbench",
    title: "打开 / 折叠底部终端与控制台",
    titleEn: "Toggle Bottom Terminal & Console",
    description: "在任意模块快速打开系统 Shell、Git 控制台与运行输出日志",
    descriptionEn: "Quickly open system shells, Git console, and output logs from any workspace",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.navAi",
    category: "工作台",
    categoryEn: "Workbench",
    title: "前往 AI Studio",
    titleEn: "Go to AI Studio",
    description: "切换到对话与多协议编排工作区",
    descriptionEn: "Switch to the AI chat and multi-protocol orchestration workspace",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.navCode",
    category: "工作台",
    categoryEn: "Workbench",
    title: "前往 Code & Diff",
    titleEn: "Go to Code & Diff",
    description: "切换到代码浏览、编辑与差异比对工作区",
    descriptionEn: "Switch to the code explorer, editor, and diff workspace",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.navGit",
    category: "工作台",
    categoryEn: "Workbench",
    title: "前往 Git Pro",
    titleEn: "Go to Git Pro",
    description: "切换到提交图谱与 3-Way 合并工作区",
    descriptionEn: "Switch to the commit graph and 3-way merge workspace",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.navApi",
    category: "工作台",
    categoryEn: "Workbench",
    title: "前往 API Lab",
    titleEn: "Go to API Lab",
    description: "切换到原生接口调试工作区",
    descriptionEn: "Switch to the native API testing workspace",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.navOps",
    category: "工作台",
    categoryEn: "Workbench",
    title: "前往 Deploy & Ops",
    titleEn: "Go to Deploy & Ops",
    description: "切换到服务器运维与 SFTP 工作区",
    descriptionEn: "Switch to the server ops, SSH, and SFTP workspace",
    scope: "global",
    allowInInput: true,
  },
  {
    id: "workbench.navDb",
    category: "工作台",
    categoryEn: "Workbench",
    title: "前往 DB Studio",
    titleEn: "Go to DB Studio",
    description: "切换到主流数据库管理、查询控制台与 MCP 工作区",
    descriptionEn: "Switch to the database management, query console, and MCP workspace",
    scope: "global",
    allowInInput: true,
  },

  // 导航与搜索
  {
    id: "code.findInFiles",
    category: "导航与搜索",
    categoryEn: "Navigation & Search",
    title: "全局文本搜索",
    titleEn: "Find in Files",
    description: "打开全项目查找对话框（支持正则与目录过滤）",
    descriptionEn: "Open workspace-wide search with regex and path filters",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.replaceInFiles",
    category: "导航与搜索",
    categoryEn: "Navigation & Search",
    title: "全局文本替换",
    titleEn: "Replace in Files",
    description: "打开全项目查找与批量替换对话框",
    descriptionEn: "Open workspace-wide find and batch replace dialog",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.quickOpen",
    category: "导航与搜索",
    categoryEn: "Navigation & Search",
    title: "快速打开文件",
    titleEn: "Quick Open File",
    description: "按文件名、:行号 或 @符号 快速跳转",
    descriptionEn: "Jump quickly by filename, :line, or @symbol",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.find",
    category: "导航与搜索",
    categoryEn: "Navigation & Search",
    title: "文件内查找",
    titleEn: "Find in File",
    description: "在当前打开的文件中搜索文本",
    descriptionEn: "Search text in the currently open file",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.replace",
    category: "导航与搜索",
    categoryEn: "Navigation & Search",
    title: "文件内替换",
    titleEn: "Replace in File",
    description: "在当前打开的文件中查找并替换文本",
    descriptionEn: "Find and replace text in the currently open file",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.goToLine",
    category: "导航与搜索",
    categoryEn: "Navigation & Search",
    title: "跳转到行",
    titleEn: "Go to Line",
    description: "定位到当前文件的指定行号",
    descriptionEn: "Jump to a specific line number in the current file",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.goToDefinition",
    category: "导航与搜索",
    categoryEn: "Navigation & Search",
    title: "跳转到定义",
    titleEn: "Go to Definition",
    description: "查找并跳转至光标处符号的定义位置",
    descriptionEn: "Find and jump to the definition of the symbol at cursor",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.findUsages",
    category: "导航与搜索",
    categoryEn: "Navigation & Search",
    title: "查找引用",
    titleEn: "Find Usages",
    description: "在工作区中搜索光标处符号的全部引用",
    descriptionEn: "Search all references to the symbol at cursor across the workspace",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.fileOutline",
    category: "导航与搜索",
    categoryEn: "Navigation & Search",
    title: "文件结构 / 符号大纲",
    titleEn: "File Structure / Symbol Outline",
    description: "列出并快速跳转到当前文件的函数、类型与符号",
    descriptionEn: "List and jump to functions, types, and symbols in the current file",
    scope: "code",
    allowInInput: true,
  },

  // 编辑与差异
  {
    id: "code.formatDocument",
    category: "编辑与差异",
    categoryEn: "Editor & Diff",
    title: "格式化文档",
    titleEn: "Format Document",
    description: "调用本地格式化工具排版当前代码文件",
    descriptionEn: "Format the current file using local formatters",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.save",
    category: "编辑与差异",
    categoryEn: "Editor & Diff",
    title: "保存当前文件",
    titleEn: "Save File",
    description: "将当前编辑器中的修改写入磁盘",
    descriptionEn: "Write changes in the active editor to disk",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.closeTab",
    category: "编辑与差异",
    categoryEn: "Editor & Diff",
    title: "关闭当前标签页",
    titleEn: "Close Active Tab",
    description: "关闭当前激活的文件或差异标签页",
    descriptionEn: "Close the currently active file or diff tab",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.reopenClosedTab",
    category: "编辑与差异",
    categoryEn: "Editor & Diff",
    title: "重新打开关闭的标签页",
    titleEn: "Reopen Closed Tab",
    description: "恢复最近关闭的代码或差异标签页",
    descriptionEn: "Reopen the most recently closed code or diff tab",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.splitEditor",
    category: "编辑与差异",
    categoryEn: "Editor & Diff",
    title: "向右拆分编辑器",
    titleEn: "Split Editor Right",
    description: "开启或切换左右分栏编辑器视图",
    descriptionEn: "Open or toggle a side-by-side split editor view",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.compareDiff",
    category: "编辑与差异",
    categoryEn: "Editor & Diff",
    title: "打开差异比对",
    titleEn: "Compare Diff",
    description: "与 Git HEAD 或已保存内容进行词级比对",
    descriptionEn: "Compare word-level diff against Git HEAD or saved file",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.nextDiff",
    category: "编辑与差异",
    categoryEn: "Editor & Diff",
    title: "下一处差异",
    titleEn: "Next Diff",
    description: "在差异视图中跳转到下一个变更块",
    descriptionEn: "Jump to the next change hunk in the diff view",
    scope: "code",
    allowInInput: true,
  },
  {
    id: "code.prevDiff",
    category: "编辑与差异",
    categoryEn: "Editor & Diff",
    title: "上一处差异",
    titleEn: "Previous Diff",
    description: "在差异视图中跳转到上一个变更块",
    descriptionEn: "Jump to the previous change hunk in the diff view",
    scope: "code",
    allowInInput: true,
  },
];

export const KEYMAP_ACTION_MAP: Record<KeymapActionId, KeymapActionDef> = Object.fromEntries(
  KEYMAP_ACTIONS.map((a) => [a.id, a])
) as Record<KeymapActionId, KeymapActionDef>;

export type PresetBindingsTable = Record<KeymapActionId, string[]>;

/**
 * 4 complete, verified zero-conflict built-in presets.
 * In `idea` (default), `Alt+1` toggles the sidebar and workspace tabs use `Ctrl+Alt+1..5`.
 */
export const PRESET_BINDINGS: Record<KeymapPresetId, PresetBindingsTable> = {
  idea: {
    "workbench.commandPalette": ["Ctrl+Shift+A", DOUBLE_SHIFT_CHORD],
    "workbench.settings": ["Ctrl+,"],
    "workbench.keymapSettings": ["Ctrl+Alt+S"],
    "workbench.modelHub": ["Ctrl+Shift+M"],
    "workbench.toggleSidebar": ["Alt+1"],
    "workbench.toggleInspector": ["Ctrl+I"],
    "workbench.toggleTerminal": ["Alt+F12", "Ctrl+`"],
    "workbench.navAi": ["Ctrl+Alt+1"],
    "workbench.navCode": ["Ctrl+Alt+2"],
    "workbench.navGit": ["Ctrl+Alt+3"],
    "workbench.navApi": ["Ctrl+Alt+4"],
    "workbench.navOps": ["Ctrl+Alt+5"],
    "workbench.navDb": ["Ctrl+Alt+6"],
    "code.findInFiles": ["Ctrl+Shift+F"],
    "code.replaceInFiles": ["Ctrl+Shift+R"],
    "code.quickOpen": ["Ctrl+Shift+N"],
    "code.find": ["Ctrl+F"],
    "code.replace": ["Ctrl+R"],
    "code.goToLine": ["Ctrl+G"],
    "code.goToDefinition": ["Ctrl+B"],
    "code.findUsages": ["Alt+F7"],
    "code.fileOutline": ["Ctrl+F12"],
    "code.formatDocument": ["Ctrl+Alt+L"],
    "code.save": ["Ctrl+S"],
    "code.closeTab": ["Ctrl+F4"],
    "code.reopenClosedTab": ["Ctrl+Shift+T"],
    "code.splitEditor": ["Ctrl+\\"],
    "code.compareDiff": ["Ctrl+D"],
    "code.nextDiff": ["F7"],
    "code.prevDiff": ["Shift+F7"],
  },

  vscode: {
    "workbench.commandPalette": ["Ctrl+Shift+P", "F1"],
    "workbench.settings": ["Ctrl+,"],
    "workbench.keymapSettings": ["Ctrl+K Ctrl+S"],
    "workbench.modelHub": ["Ctrl+Shift+M"],
    "workbench.toggleSidebar": ["Ctrl+B"],
    "workbench.toggleInspector": ["Ctrl+I"],
    "workbench.toggleTerminal": ["Ctrl+`"],
    "workbench.navAi": ["Ctrl+Alt+1"],
    "workbench.navCode": ["Ctrl+Alt+2"],
    "workbench.navGit": ["Ctrl+Alt+3"],
    "workbench.navApi": ["Ctrl+Alt+4"],
    "workbench.navOps": ["Ctrl+Alt+5"],
    "workbench.navDb": ["Ctrl+Alt+6"],
    "code.findInFiles": ["Ctrl+Shift+F"],
    "code.replaceInFiles": ["Ctrl+Shift+H"],
    "code.quickOpen": ["Ctrl+P"],
    "code.find": ["Ctrl+F"],
    "code.replace": ["Ctrl+H"],
    "code.goToLine": ["Ctrl+G"],
    "code.goToDefinition": ["F12"],
    "code.findUsages": ["Shift+F12"],
    "code.fileOutline": ["Ctrl+Shift+O"],
    "code.formatDocument": ["Alt+Shift+F"],
    "code.save": ["Ctrl+S"],
    "code.closeTab": ["Ctrl+W", "Ctrl+F4"],
    "code.reopenClosedTab": ["Ctrl+Shift+T"],
    "code.splitEditor": ["Ctrl+\\"],
    "code.compareDiff": ["Ctrl+Alt+D"],
    "code.nextDiff": ["F7", "Alt+F5"],
    "code.prevDiff": ["Shift+F7", "Alt+Shift+F5"],
  },

  riffwave: {
    "workbench.commandPalette": ["Ctrl+K", DOUBLE_SHIFT_CHORD],
    "workbench.settings": ["Ctrl+,"],
    "workbench.keymapSettings": ["Ctrl+Alt+S"],
    "workbench.modelHub": ["Ctrl+Shift+M"],
    "workbench.toggleSidebar": ["Ctrl+B"],
    "workbench.toggleInspector": ["Ctrl+I"],
    "workbench.toggleTerminal": ["Ctrl+`", "Alt+F12"],
    "workbench.navAi": ["Alt+1"],
    "workbench.navCode": ["Alt+2"],
    "workbench.navGit": ["Alt+3"],
    "workbench.navApi": ["Alt+4"],
    "workbench.navOps": ["Alt+5"],
    "workbench.navDb": ["Alt+6"],
    "code.findInFiles": ["Ctrl+Shift+F"],
    "code.replaceInFiles": ["Ctrl+Shift+R"],
    "code.quickOpen": ["Ctrl+P"],
    "code.find": ["Ctrl+F"],
    "code.replace": ["Ctrl+R"],
    "code.goToLine": ["Ctrl+G"],
    "code.goToDefinition": ["F12"],
    "code.findUsages": ["Alt+F7"],
    "code.fileOutline": ["Ctrl+F12"],
    "code.formatDocument": ["Ctrl+Alt+L"],
    "code.save": ["Ctrl+S"],
    "code.closeTab": ["Ctrl+W"],
    "code.reopenClosedTab": ["Ctrl+Shift+T"],
    "code.splitEditor": ["Ctrl+\\"],
    "code.compareDiff": ["Ctrl+D"],
    "code.nextDiff": ["F7"],
    "code.prevDiff": ["Shift+F7"],
  },

  eclipse: {
    "workbench.commandPalette": ["Ctrl+3"],
    "workbench.settings": ["Ctrl+Alt+P"],
    "workbench.keymapSettings": ["Ctrl+Shift+L"],
    "workbench.modelHub": ["Ctrl+Alt+,"],
    "workbench.toggleSidebar": ["Alt+1"],
    "workbench.toggleInspector": ["Ctrl+I"],
    "workbench.toggleTerminal": ["Ctrl+Alt+T", "Ctrl+`"],
    "workbench.navAi": ["Ctrl+Alt+1"],
    "workbench.navCode": ["Ctrl+Alt+2"],
    "workbench.navGit": ["Ctrl+Alt+3"],
    "workbench.navApi": ["Ctrl+Alt+4"],
    "workbench.navOps": ["Ctrl+Alt+5"],
    "workbench.navDb": ["Ctrl+Alt+6"],
    "code.findInFiles": ["Ctrl+H"],
    "code.replaceInFiles": ["Ctrl+Shift+H"],
    "code.quickOpen": ["Ctrl+Shift+R"],
    "code.find": ["Ctrl+F"],
    "code.replace": ["Ctrl+R"],
    "code.goToLine": ["Ctrl+L"],
    "code.goToDefinition": ["F3"],
    "code.findUsages": ["Ctrl+Shift+G"],
    "code.fileOutline": ["Ctrl+O"],
    "code.formatDocument": ["Ctrl+Shift+F"],
    "code.save": ["Ctrl+S"],
    "code.closeTab": ["Ctrl+W", "Ctrl+F4"],
    "code.reopenClosedTab": ["Ctrl+Shift+T"],
    "code.splitEditor": ["Ctrl+\\"],
    "code.compareDiff": ["Ctrl+Alt+D"],
    "code.nextDiff": ["Ctrl+."],
    "code.prevDiff": ["Ctrl+,"],
  },
};

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent;
  return /mac/i.test(platform);
}

const KEY_ALIASES: Record<string, string> = {
  escape: "Escape",
  esc: "Escape",
  enter: "Enter",
  return: "Enter",
  backspace: "Backspace",
  back_space: "Backspace",
  delete: "Delete",
  del: "Delete",
  tab: "Tab",
  space: "Space",
  " ": "Space",
  arrowup: "Up",
  up: "Up",
  arrowdown: "Down",
  down: "Down",
  arrowleft: "Left",
  left: "Left",
  arrowright: "Right",
  right: "Right",
  pageup: "PageUp",
  page_up: "PageUp",
  pagedown: "PageDown",
  page_down: "PageDown",
  home: "Home",
  end: "End",
  insert: "Insert",
  ins: "Insert",
  open_bracket: "[",
  bracketleft: "[",
  close_bracket: "]",
  bracketright: "]",
  back_slash: "\\",
  backslash: "\\",
  slash: "/",
  comma: ",",
  period: ".",
  semicolon: ";",
  quote: "'",
  back_quote: "`",
  backquote: "`",
  minus: "-",
  equals: "=",
  equal: "=",
};

const MODIFIER_KEYS = new Set(["Control", "Alt", "Shift", "Meta", "AltGraph"]);

/** Normalize a single key token into canonical form (e.g. "a" -> "A", "escape" -> "Escape"). */
export function normalizeKeyToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  if (/^f([1-9]|1\d|2[0-4])$/i.test(trimmed)) return trimmed.toUpperCase();
  if (trimmed.length === 1) {
    return trimmed.toUpperCase();
  }
  return null;
}

/**
 * Normalize a single stroke such as "control+shift+a" or "cmd+," into canonical "Ctrl+Shift+A" or "Ctrl+,".
 * Meta/Cmd is normalized to Ctrl for cross-platform consistency with our binding tables.
 */
export function normalizeSingleStroke(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;

  // Handle trailing literal "+" key (e.g. "Ctrl++" or "Ctrl+Shift++")
  let tokens: string[];
  if (text.endsWith("++")) {
    const head = text.slice(0, -2);
    tokens = [...head.split("+").filter(Boolean), "+"];
  } else if (text === "+") {
    tokens = ["+"];
  } else {
    tokens = text.split("+").map((t) => t.trim()).filter(Boolean);
  }
  if (tokens.length === 0) return null;

  let ctrl = false;
  let alt = false;
  let shift = false;
  let keyToken: string | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const lower = tok.toLowerCase();
    const isLast = i === tokens.length - 1;

    if (!isLast || tokens.length > 1) {
      if (lower === "ctrl" || lower === "control" || lower === "cmd" || lower === "command" || lower === "meta" || lower === "super" || lower === "win") {
        ctrl = true;
        continue;
      }
      if (lower === "alt" || lower === "option" || lower === "opt" || lower === "altgraph") {
        alt = true;
        continue;
      }
      if (lower === "shift") {
        shift = true;
        continue;
      }
    }

    if (isLast) {
      if (lower === "shift" && tokens.length === 1) return "Shift";
      const normalized = normalizeKeyToken(tok);
      if (!normalized) return null;
      keyToken = normalized;
    } else {
      return null;
    }
  }

  if (!keyToken) return null;
  const parts: string[] = [];
  if (ctrl) parts.push("Ctrl");
  if (alt) parts.push("Alt");
  if (shift) parts.push("Shift");
  parts.push(keyToken);
  return parts.join("+");
}

/** Normalize a full chord specification (single stroke, double-Shift, or 2-step sequence like "Ctrl+K Ctrl+S"). */
export function normalizeChord(raw: string): string | null {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0 || parts.length > 2) return null;
  if (parts.length === 2 && parts[0].toLowerCase() === "shift" && parts[1].toLowerCase() === "shift") {
    return DOUBLE_SHIFT_CHORD;
  }
  const normalized: string[] = [];
  for (const part of parts) {
    const stroke = normalizeSingleStroke(part);
    if (!stroke || stroke === "Shift") return null;
    normalized.push(stroke);
  }
  return normalized.join(" ");
}

/** Format a canonical chord for display on the current OS. */
export function formatChord(chord: string, mac = isMacPlatform()): string {
  if (!chord) return "";
  if (chord === DOUBLE_SHIFT_CHORD) {
    return mac ? "⇧ ⇧" : "Shift Shift";
  }
  return chord
    .split(" ")
    .map((stroke) => formatSingleStroke(stroke, mac))
    .join(" ");
}

function formatSingleStroke(stroke: string, mac: boolean): string {
  if (!mac) return stroke;
  const parts = stroke.endsWith("++")
    ? [...stroke.slice(0, -2).split("+"), "+"]
    : stroke.split("+");
  const mapped = parts.map((p) => {
    if (p === "Ctrl") return "⌘";
    if (p === "Alt") return "⌥";
    if (p === "Shift") return "⇧";
    if (p === "Enter") return "↩";
    if (p === "Backspace") return "⌫";
    if (p === "Delete") return "⌦";
    if (p === "Escape") return "Esc";
    if (p === "Up") return "↑";
    if (p === "Down") return "↓";
    if (p === "Left") return "←";
    if (p === "Right") return "→";
    return p;
  });
  return mapped.join("");
}

/** Extract canonical single stroke from a KeyboardEvent, or null for pure modifiers / IME events. */
export function eventToStroke(e: KeyboardEvent): string | null {
  if (e.isComposing || e.keyCode === 229) return null;
  if (MODIFIER_KEYS.has(e.key)) return null;

  // On Alt+key or macOS Option+key, e.key can produce special unicode chars; prefer e.code for letters/digits.
  let rawKey = e.key;
  if (e.code) {
    if (e.code.startsWith("Key") && e.code.length === 4) {
      rawKey = e.code.slice(3);
    } else if (e.code.startsWith("Digit") && e.code.length === 6) {
      rawKey = e.code.slice(5);
    } else if (e.code === "Backslash") {
      rawKey = "\\";
    } else if (e.code === "Slash") {
      rawKey = "/";
    } else if (e.code === "Comma") {
      rawKey = ",";
    } else if (e.code === "Period") {
      rawKey = ".";
    } else if (e.code === "Minus") {
      rawKey = "-";
    } else if (e.code === "Equal") {
      rawKey = "=";
    } else if (e.code === "BracketLeft") {
      rawKey = "[";
    } else if (e.code === "BracketRight") {
      rawKey = "]";
    } else if (e.code === "Semicolon") {
      rawKey = ";";
    } else if (e.code === "Quote") {
      rawKey = "'";
    } else if (e.code === "Backquote") {
      rawKey = "`";
    } else if (e.code === "Space") {
      rawKey = "Space";
    }
  }

  const keyToken = normalizeKeyToken(rawKey);
  if (!keyToken) return null;

  const ctrl = e.ctrlKey || e.metaKey;
  const alt = e.altKey;
  const shift = e.shiftKey;

  const parts: string[] = [];
  if (ctrl) parts.push("Ctrl");
  if (alt) parts.push("Alt");
  if (shift) parts.push("Shift");
  parts.push(keyToken);
  return parts.join("+");
}

/** Check whether a KeyboardEvent matches a single canonical stroke (handles macOS Meta normalization). */
export function matchesStroke(e: KeyboardEvent, canonicalStroke: string): boolean {
  const actual = eventToStroke(e);
  return actual !== null && actual === canonicalStroke;
}

/** Merge a preset table with user overrides into the effective binding map. */
export function resolveKeymapBindings(
  presetId: KeymapPresetId,
  overrides: Partial<Record<KeymapActionId, string[]>> = {}
): PresetBindingsTable {
  const base = PRESET_BINDINGS[presetId] ?? PRESET_BINDINGS.idea;
  const resolved = {} as PresetBindingsTable;
  for (const action of KEYMAP_ACTIONS) {
    const custom = overrides[action.id];
    if (Array.isArray(custom)) {
      resolved[action.id] = custom
        .map((c) => normalizeChord(c))
        .filter((c): c is string => Boolean(c));
    } else {
      resolved[action.id] = [...base[action.id]];
    }
  }
  return resolved;
}

/**
 * Detect chord conflicts within a binding map.
 * Two actions conflict if they share the exact same normalized chord, OR if one binds a
 * single stroke that is the prefix of another action's 2-step sequence (excluding Shift Shift).
 */
export function detectKeymapConflicts(bindings: PresetBindingsTable): KeymapConflict[] {
  const chordMap = new Map<string, Set<KeymapActionId>>();
  for (const action of KEYMAP_ACTIONS) {
    const chords = bindings[action.id] ?? [];
    for (const raw of chords) {
      const chord = normalizeChord(raw);
      if (!chord) continue;
      let set = chordMap.get(chord);
      if (!set) {
        set = new Set<KeymapActionId>();
        chordMap.set(chord, set);
      }
      set.add(action.id);
    }
  }

  // Also flag single-stroke vs 2-step-prefix clashes (e.g. "Ctrl+K" vs "Ctrl+K Ctrl+S")
  const allChords = Array.from(chordMap.keys());
  for (const chord of allChords) {
    if (chord === DOUBLE_SHIFT_CHORD) continue;
    const parts = chord.split(" ");
    if (parts.length === 2) {
      const prefix = parts[0];
      const prefixOwners = chordMap.get(prefix);
      if (prefixOwners && prefixOwners.size > 0) {
        const combined = chordMap.get(chord)!;
        for (const id of prefixOwners) combined.add(id);
      }
    }
  }

  const conflicts: KeymapConflict[] = [];
  for (const [chord, set] of chordMap.entries()) {
    if (set.size > 1) {
      conflicts.push({
        chord,
        actionIds: Array.from(set),
      });
    }
  }
  return conflicts;
}

/** Load persisted keymap state safely from localStorage. */
export function loadKeymapState(): KeymapState {
  try {
    const raw = localStorage.getItem(KEYMAP_STORAGE_KEY);
    if (!raw) return { presetId: "idea", overrides: {} };
    const parsed = JSON.parse(raw) as Omit<Partial<KeymapState>, "presetId"> & {
      presetId?: string;
    };
    const normalizedPreset =
      parsed.presetId === "winc" ? "riffwave" : parsed.presetId;
    const presetId: KeymapPresetId =
      normalizedPreset && normalizedPreset in PRESET_BINDINGS
        ? (normalizedPreset as KeymapPresetId)
        : "idea";
    const overrides: Partial<Record<KeymapActionId, string[]>> = {};
    if (parsed.overrides && typeof parsed.overrides === "object") {
      for (const action of KEYMAP_ACTIONS) {
        const val = (parsed.overrides as Record<string, unknown>)[action.id];
        if (Array.isArray(val)) {
          overrides[action.id] = val
            .filter((item): item is string => typeof item === "string")
            .map((s) => normalizeChord(s))
            .filter((s): s is string => Boolean(s));
        }
      }
    }
    return { presetId, overrides };
  } catch {
    return { presetId: "idea", overrides: {} };
  }
}

export function saveKeymapState(state: KeymapState): void {
  try {
    localStorage.setItem(KEYMAP_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
}

export function exportKeymapJson(
  presetId: KeymapPresetId,
  overrides: Partial<Record<KeymapActionId, string[]>>
): string {
  return JSON.stringify(
    {
      format: "riffwave-keymap",
      version: 1,
      presetId,
      overrides,
      effectiveBindings: resolveKeymapBindings(presetId, overrides),
      exportedAt: new Date().toISOString(),
    },
    null,
    2
  );
}

// ============================================================================
// Import Helpers (RiffWave JSON, IntelliJ IDEA XML, VS Code keybindings.json)
// ============================================================================

const IDEA_ACTION_ID_MAP: Record<string, KeymapActionId[]> = {
  GotoAction: ["workbench.commandPalette"],
  SearchEverywhere: ["workbench.commandPalette"],
  ShowSettings: ["workbench.keymapSettings"],
  ActivateProjectToolWindow: ["workbench.toggleSidebar"],
  FindInPath: ["code.findInFiles"],
  ReplaceInPath: ["code.replaceInFiles"],
  GotoFile: ["code.quickOpen"],
  Find: ["code.find"],
  Replace: ["code.replace"],
  GotoLine: ["code.goToLine"],
  GotoDeclaration: ["code.goToDefinition"],
  FindUsages: ["code.findUsages"],
  ShowUsages: ["code.findUsages"],
  FileStructurePopup: ["code.fileOutline"],
  ReformatCode: ["code.formatDocument"],
  SaveAll: ["code.save"],
  CloseContent: ["code.closeTab"],
  CloseEditor: ["code.closeTab"],
  ReopenClosedTab: ["code.reopenClosedTab"],
  SplitVertically: ["code.splitEditor"],
  "Compare.SameVersion": ["code.compareDiff"],
  ShowDiff: ["code.compareDiff"],
  NextDiff: ["code.nextDiff"],
  PreviousDiff: ["code.prevDiff"],
};

const VSCODE_COMMAND_ID_MAP: Record<string, KeymapActionId[]> = {
  "workbench.action.showCommands": ["workbench.commandPalette"],
  "workbench.action.openGlobalKeybindings": ["workbench.keymapSettings"],
  "workbench.action.openSettings": ["workbench.settings"],
  "workbench.action.toggleSidebarVisibility": ["workbench.toggleSidebar"],
  "workbench.action.toggleAuxiliaryBar": ["workbench.toggleInspector"],
  "workbench.action.findInFiles": ["code.findInFiles"],
  "workbench.action.replaceInFiles": ["code.replaceInFiles"],
  "workbench.action.quickOpen": ["code.quickOpen"],
  "actions.find": ["code.find"],
  "editor.action.startFindReplaceAction": ["code.replace"],
  "workbench.action.gotoLine": ["code.goToLine"],
  "editor.action.revealDefinition": ["code.goToDefinition"],
  "editor.action.goToDeclaration": ["code.goToDefinition"],
  "editor.action.goToReferences": ["code.findUsages"],
  "references-view.findReferences": ["code.findUsages"],
  "workbench.action.gotoSymbol": ["code.fileOutline"],
  "editor.action.formatDocument": ["code.formatDocument"],
  "workbench.action.files.save": ["code.save"],
  "workbench.action.closeActiveEditor": ["code.closeTab"],
  "workbench.action.reopenClosedEditor": ["code.reopenClosedTab"],
  "workbench.action.splitEditor": ["code.splitEditor"],
  "workbench.action.splitEditorRight": ["code.splitEditor"],
  "workbench.files.action.compareWithSaved": ["code.compareDiff"],
  "editor.action.nextDiff": ["code.nextDiff"],
  "workbench.action.compareEditor.nextChange": ["code.nextDiff"],
  "editor.action.previousDiff": ["code.prevDiff"],
  "workbench.action.compareEditor.previousChange": ["code.prevDiff"],
};

function parseIdeaKeystroke(raw: string): string | null {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let keyToken: string | null = null;

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower === "pressed") continue;
    if (lower === "control" || lower === "ctrl" || lower === "meta") {
      ctrl = true;
    } else if (lower === "alt" || lower === "altgraph") {
      alt = true;
    } else if (lower === "shift") {
      shift = true;
    } else if (keyToken === null) {
      const normalized = normalizeKeyToken(tok);
      if (!normalized) return null;
      keyToken = normalized;
    } else {
      return null;
    }
  }
  if (!keyToken) return null;
  const parts: string[] = [];
  if (ctrl) parts.push("Ctrl");
  if (alt) parts.push("Alt");
  if (shift) parts.push("Shift");
  parts.push(keyToken);
  return parts.join("+");
}

function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  // Remove trailing commas before } or ]
  return out.replace(/,\s*([}\]])/g, "$1");
}

export function importIdeaXml(xmlText: string): KeymapImportResult {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) {
    return {
      ok: false,
      format: "idea-xml",
      overrides: {},
      appliedCount: 0,
      skippedItems: [],
      error: t("IDEA XML 解析失败，请检查 XML 格式是否完整。", "Failed to parse IDEA XML. Check that the XML is valid."),
    };
  }

  const keymapEl = doc.querySelector("keymap");
  if (!keymapEl) {
    return {
      ok: false,
      format: "idea-xml",
      overrides: {},
      appliedCount: 0,
      skippedItems: [],
      error: t("未找到 <keymap> 根节点，这不是有效的 JetBrains 键位 XML。", "Missing <keymap> root element; not a valid JetBrains keymap XML."),
    };
  }

  const parent = keymapEl.getAttribute("parent") || "";
  let presetId: KeymapPresetId = "idea";
  if (/vscode/i.test(parent)) presetId = "vscode";
  else if (/eclipse/i.test(parent)) presetId = "eclipse";

  const overrides: Partial<Record<KeymapActionId, string[]>> = {};
  const skippedItems: string[] = [];
  let appliedCount = 0;

  const actions = Array.from(keymapEl.querySelectorAll("action"));
  for (const el of actions) {
    const id = el.getAttribute("id")?.trim();
    if (!id) continue;
    const mapped = IDEA_ACTION_ID_MAP[id];
    if (!mapped || mapped.length === 0) {
      if (!skippedItems.includes(id)) skippedItems.push(id);
      continue;
    }

    const shortcuts: string[] = [];
    const kbNodes = Array.from(el.querySelectorAll("keyboard-shortcut"));
    for (const node of kbNodes) {
      const firstRaw = node.getAttribute("first-keystroke");
      const secondRaw = node.getAttribute("second-keystroke");
      if (!firstRaw) continue;
      const first = parseIdeaKeystroke(firstRaw);
      const second = secondRaw ? parseIdeaKeystroke(secondRaw) : null;
      if (!first || (secondRaw && !second)) {
        const label = secondRaw ? `${id} (${firstRaw}, ${secondRaw})` : `${id} (${firstRaw})`;
        if (!skippedItems.includes(label)) skippedItems.push(label);
        continue;
      }
      const chord = second ? `${first} ${second}` : first;
      if (!shortcuts.includes(chord)) shortcuts.push(chord);
    }

    for (const actionId of mapped) {
      overrides[actionId] = shortcuts;
      appliedCount++;
    }
  }

  return {
    ok: true,
    format: "idea-xml",
    presetId,
    overrides,
    appliedCount,
    skippedItems,
  };
}

export function importVscodeKeybindings(jsoncText: string): KeymapImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(jsoncText));
  } catch {
    return {
      ok: false,
      format: "vscode-json",
      overrides: {},
      appliedCount: 0,
      skippedItems: [],
      error: t("VS Code keybindings.json 解析失败，请确认内容是合法 JSON / JSONC 数组。", "Failed to parse VS Code keybindings.json. Ensure it is a valid JSON / JSONC array."),
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      format: "vscode-json",
      overrides: {},
      appliedCount: 0,
      skippedItems: [],
      error: t("VS Code keybindings.json 顶层必须是数组。", "Top-level value of VS Code keybindings.json must be an array."),
    };
  }

  const base = PRESET_BINDINGS.vscode;
  const working: Partial<Record<KeymapActionId, string[]>> = {};
  const skippedItems: string[] = [];

  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const rawCommand = typeof entry.command === "string" ? entry.command.trim() : "";
    if (!rawCommand) continue;
    const isRemove = rawCommand.startsWith("-");
    const commandId = isRemove ? rawCommand.slice(1) : rawCommand;
    const mapped = VSCODE_COMMAND_ID_MAP[commandId];
    if (!mapped || mapped.length === 0) {
      if (!skippedItems.includes(commandId)) skippedItems.push(commandId);
      continue;
    }

    const rawKey = typeof entry.key === "string" ? entry.key.trim() : "";
    const chord = rawKey ? normalizeChord(rawKey) : null;
    if (rawKey && !chord) {
      const label = `${commandId} (${rawKey})`;
      if (!skippedItems.includes(label)) skippedItems.push(label);
      continue;
    }

    for (const actionId of mapped) {
      const list = working[actionId] ? [...working[actionId]!] : [...base[actionId]];
      if (isRemove) {
        working[actionId] = chord ? list.filter((c) => c !== chord) : [];
      } else if (chord && !list.includes(chord)) {
        list.push(chord);
        working[actionId] = list;
      }
    }
  }

  // Only emit overrides that actually differ from the VS Code preset
  const overrides: Partial<Record<KeymapActionId, string[]>> = {};
  let appliedCount = 0;
  for (const [id, list] of Object.entries(working) as [KeymapActionId, string[]][]) {
    const presetList = base[id];
    const same =
      list.length === presetList.length && list.every((c, idx) => c === presetList[idx]);
    if (!same) {
      overrides[id] = list;
      appliedCount++;
    }
  }

  return {
    ok: true,
    format: "vscode-json",
    presetId: "vscode",
    overrides,
    appliedCount,
    skippedItems,
  };
}

export function importRiffwaveJson(jsonText: string): KeymapImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return {
      ok: false,
      format: "riffwave-json",
      overrides: {},
      appliedCount: 0,
      skippedItems: [],
      error: t("JSON 解析失败，请检查文件格式。", "Failed to parse JSON. Check the file format."),
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      format: "riffwave-json",
      overrides: {},
      appliedCount: 0,
      skippedItems: [],
      error: t("无效的 RiffWave 键位配置 JSON 对象。", "Invalid RiffWave keymap JSON object."),
    };
  }

  const obj = parsed as Record<string, unknown>;
  const rawPreset = typeof obj.presetId === "string" ? obj.presetId : undefined;
  const presetRaw = rawPreset === "winc" ? "riffwave" : rawPreset;
  const presetId: KeymapPresetId | undefined =
    presetRaw && presetRaw in PRESET_BINDINGS ? (presetRaw as KeymapPresetId) : undefined;

  const rawOverrides =
    obj.overrides && typeof obj.overrides === "object" && !Array.isArray(obj.overrides)
      ? (obj.overrides as Record<string, unknown>)
      : {};

  const overrides: Partial<Record<KeymapActionId, string[]>> = {};
  const skippedItems: string[] = [];
  let appliedCount = 0;

  for (const [key, val] of Object.entries(rawOverrides)) {
    if (!(key in KEYMAP_ACTION_MAP)) {
      skippedItems.push(key);
      continue;
    }
    if (!Array.isArray(val)) {
      skippedItems.push(`${key} (${t("非数组", "not an array")})`);
      continue;
    }
    const normalized: string[] = [];
    for (const item of val) {
      if (typeof item !== "string") continue;
      const chord = normalizeChord(item);
      if (!chord) {
        skippedItems.push(`${key} (${item})`);
        continue;
      }
      if (!normalized.includes(chord)) normalized.push(chord);
    }
    overrides[key as KeymapActionId] = normalized;
    appliedCount++;
  }

  return {
    ok: true,
    format: "riffwave-json",
    presetId,
    overrides,
    appliedCount,
    skippedItems,
  };
}

/** Auto-detect format (IDEA XML / VS Code JSONC / RiffWave JSON) and parse imported keybindings. */
export function parseImportedKeymap(rawText: string): KeymapImportResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      format: "unknown",
      overrides: {},
      appliedCount: 0,
      skippedItems: [],
      error: t("导入内容为空。", "Import input is empty."),
    };
  }
  if (trimmed.startsWith("<")) {
    return importIdeaXml(trimmed);
  }
  if (trimmed.startsWith("[") || (trimmed.startsWith("//") && /\[/.test(trimmed))) {
    return importVscodeKeybindings(trimmed);
  }
  if (trimmed.startsWith("{")) {
    return importRiffwaveJson(trimmed);
  }
  return {
    ok: false,
    format: "unknown",
    overrides: {},
    appliedCount: 0,
    skippedItems: [],
    error: t(
      "无法识别格式。支持 RiffWave JSON、IntelliJ IDEA XML 与 VS Code keybindings.json。",
      "Unrecognized format. Supports RiffWave JSON, IntelliJ IDEA XML, and VS Code keybindings.json."
    ),
  };
}
