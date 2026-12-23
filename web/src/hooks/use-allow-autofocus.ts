import { useSyncExternalStore } from "react";

const FINE_POINTER_QUERY = "(hover: hover) and (pointer: fine)";

function subscribe(onChange: () => void) {
  const mediaQuery = window.matchMedia(FINE_POINTER_QUERY);
  mediaQuery.addEventListener("change", onChange);
  return () => mediaQuery.removeEventListener("change", onChange);
}

function getSnapshot() {
  return window.matchMedia(FINE_POINTER_QUERY).matches;
}

function getServerSnapshot() {
  return false;
}

/**
 * 是否允许输入框挂载时自动聚焦。
 * 只在桌面精确指针设备（鼠标/触控板）启用；手机、平板等触屏设备不自动
 * 聚焦，避免打开新对话或切换会话时自动弹起软键盘遮住内容。
 */
export function useAllowAutoFocus() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
