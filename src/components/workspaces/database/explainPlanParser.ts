import { t, trLang, type AppLanguage } from "@/lib/i18n-core";
import type { DbEngine } from "@/types/riffwave";

export interface ExplainPlanNode {
  id: string;
  operation: string;
  relation?: string;
  index?: string;
  cost?: number;
  rows?: number;
  actualRows?: number;
  actualTimeMs?: number;
  details: string[];
  warning?: string;
  children: ExplainPlanNode[];
}

export interface ParsedExplainSummary {
  nodes: ExplainPlanNode[];
  totalNodes: number;
  maxCost: number;
  maxRows: number;
  warnings: string[];
}

function collectStats(nodes: ExplainPlanNode[]) {
  let totalNodes = 0;
  let maxCost = 0;
  let maxRows = 0;
  const warnings: string[] = [];

  const visit = (list: ExplainPlanNode[]) => {
    for (const n of list) {
      totalNodes += 1;
      if (typeof n.cost === "number" && n.cost > maxCost) maxCost = n.cost;
      if (typeof n.rows === "number" && n.rows > maxRows) maxRows = n.rows;
      if (n.warning) warnings.push(`${n.operation}${n.relation ? ` (${n.relation})` : ""}: ${n.warning}`);
      visit(n.children);
    }
  };
  visit(nodes);
  return { totalNodes, maxCost, maxRows, warnings };
}

function parsePgJsonNode(
  obj: Record<string, unknown>,
  id: string,
  pick: (zh: string, en: string) => string
): ExplainPlanNode {
  const op = String(obj["Node Type"] ?? "Plan");
  const relation = obj["Relation Name"] ? String(obj["Relation Name"]) : undefined;
  const index = obj["Index Name"] ? String(obj["Index Name"]) : undefined;
  const cost = typeof obj["Total Cost"] === "number" ? obj["Total Cost"] : undefined;
  const rows = typeof obj["Plan Rows"] === "number" ? obj["Plan Rows"] : undefined;
  const actualRows = typeof obj["Actual Rows"] === "number" ? obj["Actual Rows"] : undefined;
  const actualTimeMs = typeof obj["Actual Total Time"] === "number" ? obj["Actual Total Time"] : undefined;

  const details: string[] = [];
  if (obj["Filter"]) details.push(`Filter: ${String(obj["Filter"])}`);
  if (obj["Index Cond"]) details.push(`Index Cond: ${String(obj["Index Cond"])}`);
  if (obj["Hash Cond"]) details.push(`Hash Cond: ${String(obj["Hash Cond"])}`);
  if (obj["Sort Key"]) {
    const sk = Array.isArray(obj["Sort Key"]) ? obj["Sort Key"].join(", ") : String(obj["Sort Key"]);
    details.push(`Sort Key: ${sk}`);
  }
  if (obj["Join Type"]) details.push(`Join Type: ${String(obj["Join Type"])}`);
  if (typeof obj["Rows Removed by Filter"] === "number" && obj["Rows Removed by Filter"] > 0) {
    details.push(`Rows Removed by Filter: ${obj["Rows Removed by Filter"]}`);
  }

  let warning: string | undefined;
  if (op === "Seq Scan" && (rows ?? 0) >= 100) {
    warning = pick("全表顺序扫描", "Sequential table scan");
  } else if (op === "Sort" && String(obj["Sort Method"] ?? "").toLowerCase().includes("disk")) {
    warning = pick("磁盘外部排序", "External disk sort");
  }

  const rawPlans = Array.isArray(obj["Plans"]) ? obj["Plans"] : [];
  const children = rawPlans
    .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
    .map((child, idx) => parsePgJsonNode(child, `${id}.${idx + 1}`, pick));

  return { id, operation: op, relation, index, cost, rows, actualRows, actualTimeMs, details, warning, children };
}

function parsePgTextLines(text: string, pick: (zh: string, en: string) => string): ExplainPlanNode[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const root: ExplainPlanNode[] = [];
  const stack: Array<{ indent: number; node: ExplainPlanNode }> = [];
  let seq = 0;

  for (const raw of lines) {
    const indent = raw.search(/\S/);
    const trimmed = raw.trim();
    if (/^(planning|execution)\s+time/i.test(trimmed)) continue;

    const isNode = trimmed.startsWith("->") || stack.length === 0;
    if (!isNode && stack.length > 0) {
      stack[stack.length - 1].node.details.push(trimmed);
      continue;
    }

    const body = trimmed.replace(/^->\s*/, "");
    const parenIdx = body.indexOf("(");
    const header = (parenIdx >= 0 ? body.slice(0, parenIdx) : body).trim();
    const statsPart = parenIdx >= 0 ? body.slice(parenIdx + 1).replace(/\)$/, "") : "";

    const costMatch = statsPart.match(/cost=[\d.]+\.\.([\d.]+)/);
    const rowsMatch = statsPart.match(/rows=(\d+)/);
    const onMatch = header.match(/^(.+?)\s+on\s+([^\s]+)(?:\s+using\s+([^\s]+))?/i);

    const operation = onMatch ? onMatch[1].trim() : header;
    const relation = onMatch?.[2];
    const index = onMatch?.[3] ?? header.match(/using\s+([^\s]+)/i)?.[1];
    const cost = costMatch ? Number(costMatch[1]) : undefined;
    const rows = rowsMatch ? Number(rowsMatch[1]) : undefined;
    const warning =
      /seq\s+scan/i.test(operation) && (rows ?? 0) >= 100
        ? pick("全表顺序扫描", "Sequential table scan")
        : /nested\s+loop/i.test(operation) && (rows ?? 0) >= 1000
          ? pick("高行数嵌套循环", "High-row nested loop")
          : undefined;

    seq += 1;
    const node: ExplainPlanNode = {
      id: `pg-${seq}`,
      operation,
      relation,
      index,
      cost,
      rows,
      details: [],
      warning,
      children: [],
    };

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    if (stack.length === 0) root.push(node);
    else stack[stack.length - 1].node.children.push(node);
    stack.push({ indent, node });
  }
  return root;
}

function parseMysqlJsonPlan(raw: unknown, pick: (zh: string, en: string) => string): ExplainPlanNode[] {
  if (!raw || typeof raw !== "object") return [];
  const rootObj = raw as Record<string, unknown>;
  const qb = (rootObj["query_block"] ?? rootObj) as Record<string, unknown>;
  let seq = 0;

  const walk = (obj: Record<string, unknown>, label: string): ExplainPlanNode[] => {
    const out: ExplainPlanNode[] = [];
    if (obj["table"] && typeof obj["table"] === "object") {
      const t = obj["table"] as Record<string, unknown>;
      const access = String(t["access_type"] ?? "SCAN").toUpperCase();
      const relation = t["table_name"] ? String(t["table_name"]) : undefined;
      const index = t["key"] ? String(t["key"]) : undefined;
      const rows = Number(t["rows_examined_per_scan"] ?? t["rows_produced_per_join"]);
      const costRaw = (t["cost_info"] as Record<string, unknown> | undefined)?.["read_cost"];
      const cost = costRaw !== undefined ? Number(costRaw) : undefined;
      const details: string[] = [];
      if (t["attached_condition"]) details.push(`Condition: ${String(t["attached_condition"])}`);
      if (t["used_key_parts"]) details.push(`Key Parts: ${String(t["used_key_parts"])}`);
      const warning =
        access === "ALL"
          ? pick("全表扫描 (ALL)", "Full table scan (ALL)")
          : t["using_filesort"]
            ? pick("Filesort 排序", "Using filesort")
            : t["using_temporary_table"]
              ? pick("临时表", "Using temporary table")
              : undefined;
      seq += 1;
      out.push({
        id: `my-${seq}`,
        operation: `${label} · ${access}`,
        relation,
        index,
        cost: Number.isFinite(cost) ? cost : undefined,
        rows: Number.isFinite(rows) ? rows : undefined,
        details,
        warning,
        children: [],
      });
    }
    if (Array.isArray(obj["nested_loop"])) {
      const children: ExplainPlanNode[] = [];
      for (const item of obj["nested_loop"]) {
        if (item && typeof item === "object") {
          children.push(...walk(item as Record<string, unknown>, "Nested Loop"));
        }
      }
      seq += 1;
      out.push({
        id: `my-${seq}`,
        operation: "Nested Loop Join",
        details: [],
        children,
      });
    }
    if (obj["ordering_operation"] && typeof obj["ordering_operation"] === "object") {
      const ord = obj["ordering_operation"] as Record<string, unknown>;
      const children = walk(ord, "Sort");
      seq += 1;
      out.push({
        id: `my-${seq}`,
        operation: "Ordering / Sort",
        details: ord["using_filesort"] ? ["Using filesort"] : [],
        warning: ord["using_filesort"] ? "Using filesort" : undefined,
        children,
      });
    }
    if (obj["grouping_operation"] && typeof obj["grouping_operation"] === "object") {
      const grp = obj["grouping_operation"] as Record<string, unknown>;
      const children = walk(grp, "Group");
      seq += 1;
      out.push({
        id: `my-${seq}`,
        operation: "Grouping",
        details: grp["using_temporary_table"] ? ["Using temporary"] : [],
        warning: grp["using_temporary_table"] ? "Using temporary" : undefined,
        children,
      });
    }
    return out;
  };

  return walk(qb, "Table Access");
}

function parseMysqlPipeOrTabLines(text: string, pick: (zh: string, en: string) => string): ExplainPlanNode[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  const nodes: ExplainPlanNode[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\|?\s*-+/.test(line)) continue;
    const cells = line.includes("|")
      ? line.replace(/^\||\|$/g, "").split("|").map((c) => c.trim())
      : line.split("\t").map((c) => c.trim());
    if (i === 0 && cells.some((c) => c.toLowerCase() === "select_type" || c.toLowerCase() === "table")) {
      continue;
    }
    if (cells.length >= 6) {
      const selectType = cells[1] || "SIMPLE";
      const table = cells[2] || undefined;
      const accessType = (cells[4] || "").toUpperCase();
      const key = cells[6] && cells[6] !== "NULL" ? cells[6] : undefined;
      const rows = cells[9] ? Number(cells[9]) : undefined;
      const extra = cells[11] || "";
      const warning =
        accessType === "ALL"
          ? pick("全表扫描 (ALL)", "Full table scan (ALL)")
          : /filesort/i.test(extra)
            ? "Using filesort"
            : /temporary/i.test(extra)
              ? "Using temporary"
              : undefined;
      const details: string[] = [];
      if (cells[5] && cells[5] !== "NULL") details.push(`possible_keys: ${cells[5]}`);
      if (extra) details.push(`Extra: ${extra}`);
      nodes.push({
        id: `my-row-${i}`,
        operation: `${selectType}${accessType ? ` · ${accessType}` : ""}`,
        relation: table,
        index: key,
        rows: Number.isFinite(rows) ? rows : undefined,
        details,
        warning,
        children: [],
      });
    }
  }
  return nodes;
}

function parseSqliteExplain(text: string, pick: (zh: string, en: string) => string): ExplainPlanNode[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const byId = new Map<string, { node: ExplainPlanNode; parentId: string }>();
  const roots: ExplainPlanNode[] = [];
  const stack: Array<{ indent: number; node: ExplainPlanNode }> = [];
  let structured = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    // Format: "id | parent | notused | detail" or tab-separated
    const idMatch = raw.match(/^\s*(\d+)\s*[\|\t]\s*(\d+)\s*[\|\t]\s*\d+\s*[\|\t]\s*(.+)$/);
    if (idMatch) {
      structured = true;
      const [, id, parentId, detailRaw] = idMatch;
      const detail = detailRaw.trim();
      const scanMatch = detail.match(/^SCAN\s+(?:TABLE\s+)?([^\s]+)/i);
      const searchMatch = detail.match(/^SEARCH\s+(?:TABLE\s+)?([^\s]+)(?:\s+USING\s+(?:COVERING\s+)?INDEX\s+([^\s(]+))?/i);
      const op = scanMatch ? "SCAN" : searchMatch ? "SEARCH" : detail.split(" ").slice(0, 3).join(" ");
      const warning = scanMatch && !/COVERING INDEX/i.test(detail) ? pick("全表扫描 (SCAN)", "Full table scan (SCAN)") : undefined;
      const node: ExplainPlanNode = {
        id: `sq-${id}`,
        operation: op,
        relation: scanMatch?.[1] ?? searchMatch?.[1],
        index: searchMatch?.[2],
        details: [detail],
        warning,
        children: [],
      };
      byId.set(id, { node, parentId });
    } else {
      const indent = raw.search(/\S/);
      const detail = raw.trim().replace(/^(--|`--|\|--)\s*/, "");
      const scanMatch = detail.match(/^SCAN\s+(?:TABLE\s+)?([^\s]+)/i);
      const searchMatch = detail.match(/^SEARCH\s+(?:TABLE\s+)?([^\s]+)(?:\s+USING\s+(?:COVERING\s+)?INDEX\s+([^\s(]+))?/i);
      const node: ExplainPlanNode = {
        id: `sq-l-${i}`,
        operation: scanMatch ? "SCAN" : searchMatch ? "SEARCH" : detail.split(" ").slice(0, 3).join(" "),
        relation: scanMatch?.[1] ?? searchMatch?.[1],
        index: searchMatch?.[2],
        details: [detail],
        warning: scanMatch && !/COVERING INDEX/i.test(detail) ? pick("全表扫描 (SCAN)", "Full table scan (SCAN)") : undefined,
        children: [],
      };
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
        stack.pop();
      }
      if (stack.length === 0) roots.push(node);
      else stack[stack.length - 1].node.children.push(node);
      stack.push({ indent, node });
    }
  }

  if (structured) {
    for (const { node, parentId } of byId.values()) {
      const parent = byId.get(parentId);
      if (parent && parent.node.id !== node.id) {
        parent.node.children.push(node);
      } else {
        roots.push(node);
      }
    }
  }
  return roots;
}

function parseGenericLines(text: string): ExplainPlanNode[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const roots: ExplainPlanNode[] = [];
  const stack: Array<{ indent: number; node: ExplainPlanNode }> = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const indent = raw.search(/\S/);
    const trimmed = raw.trim();
    const node: ExplainPlanNode = {
      id: `gen-${i}`,
      operation: trimmed.slice(0, 64),
      details: trimmed.length > 64 ? [trimmed] : [],
      children: [],
    };
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    if (stack.length === 0) roots.push(node);
    else stack[stack.length - 1].node.children.push(node);
    stack.push({ indent, node });
  }
  return roots;
}

export function parseExplainPlan(engine: DbEngine, planText: string, lang?: AppLanguage): ParsedExplainSummary {
  const pick = (zh: string, en: string) => (lang ? trLang(lang, zh, en) : t(zh, en));
  const trimmed = planText.trim();
  if (!trimmed) {
    return { nodes: [], totalNodes: 0, maxCost: 0, maxRows: 0, warnings: [] };
  }

  let nodes: ExplainPlanNode[] = [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (engine === "postgres") {
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        nodes = arr
          .map((item, i) => {
            if (item && typeof item === "object" && "Plan" in item) {
              const plan = (item as Record<string, unknown>)["Plan"];
              if (plan && typeof plan === "object") {
                return parsePgJsonNode(plan as Record<string, unknown>, `pg-${i + 1}`, pick);
              }
            }
            return null;
          })
          .filter((x): x is ExplainPlanNode => x !== null);
      } else if (engine === "mysql" || engine === "mariadb") {
        nodes = parseMysqlJsonPlan(parsed, pick);
      }
    } catch {
      // fall through to text parsers
    }
  }

  if (nodes.length === 0) {
    if (engine === "postgres") nodes = parsePgTextLines(trimmed, pick);
    else if (engine === "sqlite") nodes = parseSqliteExplain(trimmed, pick);
    else if (engine === "mysql" || engine === "mariadb") nodes = parseMysqlPipeOrTabLines(trimmed, pick);
  }
  if (nodes.length === 0) {
    nodes = parseGenericLines(trimmed);
  }

  const stats = collectStats(nodes);
  return { nodes, ...stats };
}
