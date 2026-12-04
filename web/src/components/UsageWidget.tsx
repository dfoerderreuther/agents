import { Divider, Flex, Popover, Progress, Tag, Typography } from "antd";
import { DashboardOutlined } from "@ant-design/icons";
import type { Usage, UsageWindow } from "../lib/api";
import { clockTime, relTime } from "../lib/format";
import { C } from "../theme";

const LABELS: Record<string, string> = { five_hour: "5h", seven_day: "7d", spend_limit: "spend" };
const TITLES: Record<string, string> = { five_hour: "5-hour session window", seven_day: "Weekly limit", spend_limit: "Spend limit" };

export function meterColor(pct: number) {
  return pct >= 85 ? C.dead : pct >= 60 ? C.busy : C.accent;
}

function Meter({ k, w, wide }: { k: string; w: UsageWindow; wide?: boolean }) {
  const pct = Math.round(w.used_percentage);
  return (
    <div className="meter">
      <span style={{ width: wide ? 44 : 22 }}>{wide ? TITLES[k]?.split(" ")[0] ?? k : (LABELS[k] ?? k)}</span>
      <Progress
        percent={Math.min(100, pct)}
        showInfo={false}
        size={[wide ? 180 : 64, 6]}
        strokeColor={meterColor(pct)}
      />
      <b>{pct}%</b>
    </div>
  );
}

export default function UsageWidget({ usage }: { usage: Usage | null }) {
  if (!usage?.enabled) return null;
  const entries = Object.entries(usage.windows).filter(([k]) => k in LABELS);

  const details = (
    <div style={{ width: 300 }}>
      <Typography.Text strong>Claude subscription usage</Typography.Text>
      <div style={{ marginTop: 12, display: "grid", gap: 14 }}>
        {entries.length === 0 && (
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            No data yet. Usage appears after an agent's Claude session has answered a request. Only Pro, Max and Ultra plans report limits.
          </Typography.Text>
        )}
        {entries.map(([k, w]) => (
          <div key={k}>
            <Flex justify="space-between" style={{ fontSize: 13, marginBottom: 4 }}>
              <span>{TITLES[k] ?? k}</span>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {w.resets_at ? `resets ${clockTime(w.resets_at)} · ${relTime(w.resets_at)}` : ""}
              </Typography.Text>
            </Flex>
            <Progress percent={Math.min(100, Math.round(w.used_percentage))} strokeColor={meterColor(w.used_percentage)} size="small" />
          </div>
        ))}
      </div>
      <Divider style={{ margin: "14px 0 10px" }} />
      <Flex justify="space-between" style={{ fontSize: 12 }}>
        <Typography.Text type="secondary">Running sessions (list-price estimate)</Typography.Text>
        <span className="mono">${usage.session_cost_usd.toFixed(2)}</span>
      </Flex>
      <Typography.Paragraph type="secondary" style={{ fontSize: 11.5, marginTop: 10, marginBottom: 0 }}>
        There's no public API for subscription usage. These numbers come from Claude Code's status line
        inside the agent sessions.{usage.updated_at ? ` Updated ${relTime(usage.updated_at)}.` : ""}
      </Typography.Paragraph>
    </div>
  );

  return (
    <Popover content={details} placement="bottomRight" trigger="click">
      <Flex align="center" gap={14} style={{ cursor: "pointer", padding: "4px 10px", borderRadius: 8, border: "1px solid #1b2029" }}>
        <DashboardOutlined style={{ color: C.muted }} />
        {entries.length ? (
          entries.map(([k, w]) => <Meter key={k} k={k} w={w} />)
        ) : (
          <Tag variant="filled" style={{ margin: 0 }} className="mono">usage —</Tag>
        )}
      </Flex>
    </Popover>
  );
}
