import type React from "react";

/**
 * Returns true when an event occurred during an active IME composition session
 * (e.g. Chinese/Japanese/Korean pinyin candidate selection).
 * Handles Safari/WebKit keyCode 229 edge cases where isComposing can briefly be false.
 */
export function isImeComposing(
  e: React.KeyboardEvent | KeyboardEvent
): boolean {
  const native = "nativeEvent" in e ? e.nativeEvent : e;
  return Boolean(native.isComposing) || native.keyCode === 229;
}
