import { CodeOutlined, RobotOutlined } from "@ant-design/icons";
import { Tooltip } from "antd";
import type { Agent } from "../lib/api";

export default function NodeIcon({ node }: { node: Pick<Agent, "kind" | "color" | "run"> }) {
  const shell = node.kind === "shell";
  const Icon = shell ? CodeOutlined : RobotOutlined;
  const label = shell ? (node.run === "job" ? "Shell job" : "Shell service") : "Agent";
  return (
    <Tooltip title={label}>
      <span className="node-icon" aria-label={label} style={{ color: node.color, background: `color-mix(in srgb, ${node.color} 14%, transparent)` }}>
        <Icon />
      </span>
    </Tooltip>
  );
}
