// 按当前草稿中的标记定位冲突，避免覆盖用户在其他位置手写的内容。
export type ConflictChoice = "ours" | "base" | "theirs" | "both";

interface Block {
  start: number;
  end: number;
  ours: string;
  base?: string;
  theirs: string;
}

export function parseDraft(text: string) {
  const blocks: Block[] = [];
  let open: { start: number; body: number; ancestor?: number; base?: number; divider?: number; theirs?: number } | undefined;
  let broken = false;
  for (const match of text.matchAll(/^(<{7}|\|{7}|={7}|>{7})(?:[ \t][^\r\n]*)?(?:\r?\n|$)/gm)) {
    const pos = match.index;
    const end = pos + match[0].length;
    switch (match[1][0]) {
      case "<":
        if (open) broken = true;
        open = { start: pos, body: end };
        break;
      case "|":
        if (!open || open.base != null || open.divider != null) broken = true;
        else { open.ancestor = pos; open.base = end; }
        break;
      case "=":
        if (!open || open.divider != null) broken = true;
        else { open.divider = pos; open.theirs = end; }
        break;
      case ">":
        if (!open || open.theirs == null) broken = true;
        else blocks.push({
          start: open.start, end,
          ours: text.slice(open.body, open.ancestor ?? open.divider),
          base: open.base == null ? undefined : text.slice(open.base, open.divider),
          theirs: text.slice(open.theirs, pos),
        });
        open = undefined;
        break;
    }
  }
  return { blocks, broken: broken || !!open };
}

export function resolveDraft(text: string, choice: ConflictChoice, index?: number) {
  const { blocks, broken } = parseDraft(text);
  if (broken) return text;
  let result = "";
  let cursor = 0;
  blocks.forEach((block, i) => {
    if (index != null && i !== index) return;
    const body = choice === "both" ? block.ours + block.theirs : block[choice];
    if (body == null) return;
    result += text.slice(cursor, block.start) + body;
    cursor = block.end;
  });
  return result + text.slice(cursor);
}
