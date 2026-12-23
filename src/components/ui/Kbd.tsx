const IS_MAC =
  typeof navigator !== "undefined" &&
  /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);

function formatShortcutForPlatform(keys: string): string {
  if (!IS_MAC) return keys;
  return keys
    .replace(/\bCtrl\+/gi, "⌘")
    .replace(/\bCmd\+/gi, "⌘")
    .replace(/\bMeta\+/gi, "⌘")
    .replace(/\bAlt\+/gi, "⌥")
    .replace(/\bOption\+/gi, "⌥")
    .replace(/\bShift\+/gi, "⇧");
}

export function Kbd({
  children,
  className = "",
}: {
  children: string;
  className?: string;
}) {
  return (
    <kbd className={`rw-kbd ${className}`.trim()}>
      {formatShortcutForPlatform(children)}
    </kbd>
  );
}
