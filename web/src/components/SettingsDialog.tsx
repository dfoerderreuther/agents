import { useEffect, useState } from "react";
import { Alert, App, Button, Card, Flex, Form, Input, InputNumber, Modal, Select, Spin, Switch, Typography } from "antd";
import { BellOutlined, CheckCircleFilled, CloseCircleFilled, QuestionCircleFilled, ReloadOutlined, SendOutlined, UserOutlined } from "@ant-design/icons";
import { api, type Settings, type SettingsInput } from "../lib/api";
import { relTime } from "../lib/format";
import { C, MONO } from "../theme";

interface Props {
  onClose: () => void;
}

const PRIORITIES = [
  { value: 1, label: "Min" },
  { value: 2, label: "Low" },
  { value: 3, label: "Default" },
  { value: 4, label: "High" },
  { value: 5, label: "Urgent" },
];

/** Admin settings: ntfy push notifications and the claude login check. */
export default function SettingsDialog({ onClose }: Props) {
  const { message } = App.useApp();
  const [data, setData] = useState<Settings | null>(null);
  const [form, setForm] = useState<SettingsInput>({});
  const [token, setToken] = useState<string | null>(null); // null: unchanged
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function load(s: Settings) {
    setData(s);
    const { token_set: _, ...rest } = s.ntfy;
    setForm(rest);
    setToken(null);
  }

  useEffect(() => {
    api.settings().then(load).catch((e) => setError((e as Error).message));
  }, []);

  const set = <K extends keyof SettingsInput>(k: K, v: SettingsInput[K]) => setForm((f) => ({ ...f, [k]: v }));

  async function save(): Promise<boolean> {
    setSaving(true);
    setError(null);
    try {
      load(await api.saveSettings({ ...form, ...(token !== null ? { token } : {}) }));
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function test() {
    if (!(await save())) return;
    setTesting(true);
    try {
      load(await api.testNtfy());
      message.success("Test notification sent");
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setTesting(false);
    }
  }

  async function checkLogin() {
    setChecking(true);
    try {
      setData(await api.checkLogin());
    } finally {
      setChecking(false);
    }
  }

  const login = data?.login;
  const ntfyPublic = (form.server ?? "").replace(/\/+$/, "") === "https://ntfy.sh";

  return (
    <Modal
      open
      width={640}
      title="Settings"
      onCancel={onClose}
      destroyOnHidden
      footer={
        <Flex gap={8} justify="flex-end">
          <Button onClick={onClose}>Close</Button>
          <Button type="primary" loading={saving} disabled={!data} onClick={() => save().then((ok) => ok && message.success("Settings saved"))}>Save</Button>
        </Flex>
      }
    >
      {!data ? (
        error ? <Alert type="error" showIcon title={error} /> : <Flex justify="center" style={{ padding: 40 }}><Spin /></Flex>
      ) : (
        <Flex vertical gap={16} style={{ marginTop: 12 }}>
          <Card
            size="small"
            title={<Flex align="center" gap={8} style={{ padding: "4px 0" }}><BellOutlined /> Push notifications (ntfy)</Flex>}
            extra={<Switch checked={form.enabled} onChange={(v) => set("enabled", v)} />}
          >
            <Typography.Paragraph type="secondary" style={{ fontSize: 13 }}>
              Sends <i>Agent "name" requires your input.</i> with a link when an agent waits for you: a permission prompt, a
              question or the folder-trust dialog. Only the agent's name is sent, never prompts or output.
            </Typography.Paragraph>
            <Form layout="vertical" requiredMark={false}>
              <Flex gap={12}>
                <Form.Item label="Server" style={{ flex: 1 }}>
                  <Input style={{ fontFamily: MONO, fontSize: 13 }} value={form.server} onChange={(e) => set("server", e.target.value)} placeholder="https://ntfy.sh" />
                </Form.Item>
                <Form.Item label="Topic" style={{ flex: 1 }}>
                  <Input style={{ fontFamily: MONO, fontSize: 13 }} value={form.topic} onChange={(e) => set("topic", e.target.value)} placeholder="agents-x7k2…" />
                </Form.Item>
              </Flex>
              {ntfyPublic && (
                <Alert type="info" showIcon style={{ marginBottom: 16, fontSize: 12 }}
                  title="On ntfy.sh anyone who knows the topic can read it. Use a long, random topic name or a reserved topic with an access token." />
              )}
              <Form.Item label="Access token" extra="Optional, for protected topics or your own server.">
                <Input.Password
                  style={{ fontFamily: MONO, fontSize: 13 }}
                  value={token ?? ""}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder={data.ntfy.token_set ? "•••••• stored, leave empty to keep" : "tk_…"}
                  autoComplete="new-password"
                />
                {data.ntfy.token_set && token === null && (
                  <Button type="link" size="small" style={{ padding: 0 }} onClick={() => setToken("")}>Remove stored token</Button>
                )}
                {token === "" && data.ntfy.token_set && <Typography.Text type="warning" style={{ fontSize: 12 }}>Token will be removed on save</Typography.Text>}
              </Form.Item>
              <Form.Item label="Link to this app" extra="Where the notification's link points; use the address you open the app with on your phone.">
                <Input style={{ fontFamily: MONO, fontSize: 13 }} value={form.public_url} onChange={(e) => set("public_url", e.target.value)} />
              </Form.Item>
              <Flex gap={12} align="flex-start">
                <Form.Item label="Notify after" extra="No message if answered sooner." style={{ width: 190 }}>
                  <InputNumber min={0} max={3600} value={form.delay_s} onChange={(v) => set("delay_s", v ?? 0)} suffix="s" style={{ width: "100%" }} />
                </Form.Item>
                <Form.Item label="Priority" style={{ width: 150 }}>
                  <Select value={form.priority} onChange={(v) => set("priority", v)} options={PRIORITIES} />
                </Form.Item>
              </Flex>
              <Flex align="center" gap={12} style={{ marginBottom: 16 }}>
                <Switch size="small" checked={form.notify_idle} onChange={(v) => set("notify_idle", v)} />
                <span>
                  Also when an agent has finished and waits for its next prompt
                  <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>Terminal agents only; Claude reports this after about a minute idle.</Typography.Text>
                </span>
              </Flex>
            </Form>
            <Flex align="center" gap={12}>
              <Button icon={<SendOutlined />} loading={testing} disabled={!form.topic} onClick={test}>Save and send test</Button>
              {data.last_send.at && (
                <Typography.Text type={data.last_send.ok ? "secondary" : "danger"} style={{ fontSize: 12 }}>
                  Last message {relTime(data.last_send.at)}: {data.last_send.ok ? "delivered to ntfy" : data.last_send.error}
                </Typography.Text>
              )}
            </Flex>
          </Card>

          <Card size="small" title={<Flex align="center" gap={8} style={{ padding: "4px 0" }}><UserOutlined /> Claude login</Flex>}
            extra={<Button size="small" icon={<ReloadOutlined />} loading={checking} onClick={checkLogin}>Check now</Button>}>
            <Flex align="center" gap={8} style={{ marginBottom: 12 }}>
              {login?.logged_in === true && <><CheckCircleFilled style={{ color: C.idle }} /> Signed in{login.detail && <Typography.Text type="secondary"> · {login.detail}</Typography.Text>}</>}
              {login?.logged_in === false && <><CloseCircleFilled style={{ color: C.dead }} /> Not signed in. Run <code>claude auth login</code> on this machine.</>}
              {login?.logged_in == null && <><QuestionCircleFilled style={{ color: C.muted }} /> {login?.error ?? "Not checked yet"}</>}
              {login?.checked_at && <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: "auto" }}>checked {relTime(login.checked_at)}</Typography.Text>}
            </Flex>
            <Flex align="center" gap={12} wrap>
              <Switch size="small" checked={form.login_check} onChange={(v) => set("login_check", v)} />
              <span>Check every 10 minutes and send a reminder when signed out, every</span>
              <InputNumber size="small" min={0.5} max={168} step={1} value={form.login_remind_h} onChange={(v) => set("login_remind_h", v ?? 6)} suffix="h" style={{ width: 90 }} />
            </Flex>
          </Card>
          {error && <Alert type="error" showIcon title={error} />}
        </Flex>
      )}
    </Modal>
  );
}
