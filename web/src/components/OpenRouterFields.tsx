import { useEffect, useMemo, useState } from "react";
import { Alert, Flex, Form, Input, Segmented, Select, Space, Typography } from "antd";
import { FileImageOutlined, FileTextOutlined, VideoCameraOutlined } from "@ant-design/icons";
import { api, type AgentInput, type OpenRouterModel, type OpenRouterOutput } from "../lib/api";
import { MONO } from "../theme";

interface Props {
  form: AgentInput;
  set: <K extends keyof AgentInput>(k: K, v: AgentInput[K]) => void;
  /** Working folder relative to the project, for the output folder hint ("." = project folder). */
  workdir: string;
}

const OUTPUTS: { value: OpenRouterOutput; label: React.ReactNode; hint: string }[] = [
  { value: "text", label: <span><FileTextOutlined /> Text</span>, hint: "Chat completion, saved as a .md file." },
  { value: "image", label: <span><FileImageOutlined /> Image</span>, hint: "One image per run (or more, if the model returns several)." },
  { value: "video", label: <span><VideoCameraOutlined /> Video</span>, hint: "Runs as a job at OpenRouter; checked every 10 s until the video is ready (usually minutes)." },
];

/** Model, output and options of an OpenRouter agent. */
export default function OpenRouterFields({ form, set, workdir }: Props) {
  const output = form.output ?? "text";
  const [models, setModels] = useState<OpenRouterModel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keys, setKeys] = useState<string[]>([]);
  const [imagePrice, setImagePrice] = useState<string | null>(null);

  useEffect(() => {
    api.me().then((m) => setKeys(m.openrouter_keys)).catch(() => {});
  }, []);

  useEffect(() => {
    let alive = true;
    setModels(null);
    setError(null);
    api.openRouterModels(output)
      .then((r) => alive && setModels(r.models))
      .catch((e) => alive && setError((e as Error).message));
    return () => {
      alive = false;
    };
  }, [output]);

  const model = useMemo(() => models?.find((m) => m.id === form.model) ?? null, [models, form.model]);

  useEffect(() => {
    setImagePrice(null);
    if (output !== "image" || !form.model) return;
    let alive = true;
    api.openRouterImagePrice(form.model).then((r) => alive && setImagePrice(r.price)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [output, form.model]);

  function pickOutput(v: OpenRouterOutput) {
    set("output", v);
    set("model", null);
    set("aspect_ratio", null);
    set("resolution", null);
    set("duration", null);
  }

  function pickModel(id: string) {
    set("model", id);
    // drop options the new model doesn't offer
    const m = models?.find((x) => x.id === id);
    if (form.aspect_ratio && !m?.options.aspect_ratio?.includes(form.aspect_ratio)) set("aspect_ratio", null);
    if (form.resolution && !m?.options.resolution?.includes(form.resolution)) set("resolution", null);
    if (form.duration && !m?.options.duration?.includes(String(form.duration))) set("duration", null);
  }

  const options = model?.options ?? {};
  const price = output === "image" ? imagePrice : model?.price;
  const takesImages = model?.inputs.includes("image");

  return (
    <>
      <Form.Item label="Output" extra={OUTPUTS.find((o) => o.value === output)?.hint}>
        <Segmented value={output} onChange={(v) => pickOutput(v as OpenRouterOutput)} options={OUTPUTS.map(({ value, label }) => ({ value, label }))} />
      </Form.Item>

      <Form.Item
        label="Model"
        extra={model ? (
          <span>
            {price && <b style={{ color: "#c3c8d3" }}>{price} · </b>}
            {takesImages ? "takes images · " : ""}
            {model.description}
          </span>
        ) : models ? `${models.length} models from OpenRouter` : undefined}
      >
        <Select
          showSearch
          value={form.model || undefined}
          onChange={pickModel}
          loading={!models && !error}
          placeholder={models ? "Search by name or id" : "Loading models…"}
          optionFilterProp="search"
          popupMatchSelectWidth={520}
          style={{ fontFamily: MONO }}
          options={[
            ...(form.model && models && !model ? [{ value: form.model, search: form.model, label: <span>{form.model} <Typography.Text type="warning">· not in the list</Typography.Text></span> }] : []),
            ...(models ?? []).map((m) => ({
              value: m.id,
              search: `${m.name} ${m.id}`,
              label: (
                <Flex justify="space-between" gap={12}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{m.name} <span style={{ opacity: 0.5 }}>{m.id}</span></span>
                  {m.price && <span style={{ opacity: 0.6, flexShrink: 0 }}>{m.price}</span>}
                </Flex>
              ),
            })),
          ]}
        />
      </Form.Item>
      {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}

      {output !== "text" && model && (options.aspect_ratio?.length || options.resolution?.length || options.duration?.length) ? (
        <Flex gap={12} wrap>
          {!!options.aspect_ratio?.length && (
            <Form.Item label="Aspect ratio" style={{ width: 150 }}>
              <Select allowClear placeholder="Default" value={form.aspect_ratio ?? undefined} onChange={(v) => set("aspect_ratio", v ?? null)}
                options={options.aspect_ratio.map((v) => ({ value: v, label: v }))} />
            </Form.Item>
          )}
          {!!options.resolution?.length && (
            <Form.Item label="Resolution" style={{ width: 150 }}>
              <Select allowClear placeholder="Default" value={form.resolution ?? undefined} onChange={(v) => set("resolution", v ?? null)}
                options={options.resolution.map((v) => ({ value: v, label: v }))} />
            </Form.Item>
          )}
          {!!options.duration?.length && (
            <Form.Item label="Duration" style={{ width: 150 }}>
              <Select allowClear placeholder="Default" value={form.duration != null ? String(form.duration) : undefined}
                onChange={(v) => set("duration", v ? Number(v) : null)}
                options={options.duration.map((v) => ({ value: v, label: `${v} s` }))} />
            </Form.Item>
          )}
        </Flex>
      ) : null}

      <Flex gap={12}>
        <Form.Item label="Output folder" style={{ flex: 1 }}
          extra="Every run writes a new file here (node name and time), so triggers with a pattern like *.png can pick it up.">
          <Space.Compact block>
            <Space.Addon><span className="mono" style={{ fontSize: 12 }}>./{workdir === "." ? "" : `${workdir}/`}</span></Space.Addon>
            <Input style={{ fontFamily: MONO, fontSize: 13 }} placeholder="output" value={form.output_folder ?? ""}
              onChange={(e) => set("output_folder", e.target.value)} />
          </Space.Compact>
        </Form.Item>
        <Form.Item label="API key" style={{ width: 200 }}>
          <Select
            value={form.api_key ?? ""}
            onChange={(v) => set("api_key", v || null)}
            options={[{ value: "", label: "Default key" }, ...keys.map((k) => ({ value: k, label: k }))]}
          />
        </Form.Item>
      </Flex>
    </>
  );
}
