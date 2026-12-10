/**
 * ADR-009 — Dependency-free metrics registry with Prometheus text exposition.
 *
 * In-process counters only (study-case scope; AGENTS.md Zone 2: no prom-client
 * for something this small). Production would scrape these into a real
 * collector and set SLO alerts on posting volume, reconciliation breaks, and
 * fill rates. Counters are operationally useful but never financial records —
 * they may drift on process restart, by design.
 */
interface CounterEntry {
  name: string;
  labels: Record<string, string | number>;
  value: number;
}

const counters = new Map<string, CounterEntry>();

export function incrementCounter(
  name: string,
  labels: Record<string, string | number> = {},
  delta = 1
): void {
  const key = `${name}|${JSON.stringify(labels, Object.keys(labels).sort())}`;
  const existing = counters.get(key);
  if (existing) {
    existing.value += delta;
    return;
  }
  counters.set(key, { name, labels, value: delta });
}

function escapeLabelValue(value: string | number): string {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export function renderMetrics(): string {
  const byName = new Map<string, CounterEntry[]>();
  for (const entry of counters.values()) {
    const list = byName.get(entry.name) ?? [];
    list.push(entry);
    byName.set(entry.name, list);
  }

  const lines: string[] = [];
  for (const [name, entries] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`# TYPE ${name} counter`);
    lines.push(`# HELP ${name} Aegis in-process counter`);
    for (const entry of entries.sort((a, b) => JSON.stringify(a.labels).localeCompare(JSON.stringify(b.labels)))) {
      const labelStr = Object.entries(entry.labels)
        .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
        .join(',');
      lines.push(labelStr ? `${name}{${labelStr}} ${entry.value}` : `${name} ${entry.value}`);
    }
  }

  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}