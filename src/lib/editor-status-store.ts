import { useSyncExternalStore } from "react";

export interface ActiveEditorStatus {
  path: string;
  language: string;
  content: string;
  line: number;
  col: number;
  totalLines: number;
  eol: "LF" | "CRLF";
  onOpenFile: (path: string, line?: number) => void;
  onJumpLine: (line: number) => void;
  siblingFiles?: string[];
  getSiblingFiles?: (dirPrefix: string, query: string) => string[];
}

let currentStatus: ActiveEditorStatus | null = null;
const statusListeners = new Set<() => void>();

function emitStatus() {
  for (const fn of statusListeners) fn();
}

export function setActiveEditorStatus(status: ActiveEditorStatus | null): void {
  if (currentStatus === status) return;
  if (
    currentStatus &&
    status &&
    currentStatus.path === status.path &&
    currentStatus.language === status.language &&
    currentStatus.line === status.line &&
    currentStatus.col === status.col &&
    currentStatus.totalLines === status.totalLines &&
    currentStatus.eol === status.eol &&
    currentStatus.content === status.content &&
    currentStatus.onOpenFile === status.onOpenFile &&
    currentStatus.onJumpLine === status.onJumpLine &&
    currentStatus.getSiblingFiles === status.getSiblingFiles &&
    currentStatus.siblingFiles === status.siblingFiles
  ) {
    return;
  }
  currentStatus = status;
  emitStatus();
}

export function getActiveEditorStatus(): ActiveEditorStatus | null {
  return currentStatus;
}

function subscribeStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function useActiveEditorStatus(): ActiveEditorStatus | null {
  return useSyncExternalStore(subscribeStatus, () => currentStatus, () => null);
}

export function useActiveEditorPath(): string | null {
  return useSyncExternalStore(
    subscribeStatus,
    () => currentStatus?.path ?? null,
    () => null
  );
}

/* ==================== StatusBar Portal Slot for Code/Git Dock ==================== */

let statusBarGitSlot: HTMLDivElement | null = null;
const gitSlotListeners = new Set<() => void>();

export function setStatusBarGitSlot(el: HTMLDivElement | null): void {
  if (statusBarGitSlot === el) return;
  statusBarGitSlot = el;
  for (const fn of gitSlotListeners) fn();
}

function subscribeGitSlot(listener: () => void): () => void {
  gitSlotListeners.add(listener);
  return () => {
    gitSlotListeners.delete(listener);
  };
}

export function useStatusBarGitSlot(): HTMLDivElement | null {
  return useSyncExternalStore(
    subscribeGitSlot,
    () => statusBarGitSlot,
    () => null
  );
}

/* ==================== TopHeader Portal Slots for Code Workspace ==================== */

let topHeaderNavSlot: HTMLDivElement | null = null;
const topHeaderNavListeners = new Set<() => void>();

export function setTopHeaderNavSlot(el: HTMLDivElement | null): void {
  if (topHeaderNavSlot === el) return;
  topHeaderNavSlot = el;
  for (const fn of topHeaderNavListeners) fn();
}

function subscribeTopHeaderNavSlot(listener: () => void): () => void {
  topHeaderNavListeners.add(listener);
  return () => {
    topHeaderNavListeners.delete(listener);
  };
}

export function useTopHeaderNavSlot(): HTMLDivElement | null {
  return useSyncExternalStore(
    subscribeTopHeaderNavSlot,
    () => topHeaderNavSlot,
    () => null
  );
}

let topHeaderActionsSlot: HTMLDivElement | null = null;
const topHeaderActionsListeners = new Set<() => void>();

export function setTopHeaderActionsSlot(el: HTMLDivElement | null): void {
  if (topHeaderActionsSlot === el) return;
  topHeaderActionsSlot = el;
  for (const fn of topHeaderActionsListeners) fn();
}

function subscribeTopHeaderActionsSlot(listener: () => void): () => void {
  topHeaderActionsListeners.add(listener);
  return () => {
    topHeaderActionsListeners.delete(listener);
  };
}

export function useTopHeaderActionsSlot(): HTMLDivElement | null {
  return useSyncExternalStore(
    subscribeTopHeaderActionsSlot,
    () => topHeaderActionsSlot,
    () => null
  );
}
