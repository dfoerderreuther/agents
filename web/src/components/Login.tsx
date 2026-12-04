import { useState } from "react";
import { Alert, Button, Card, Flex, Form, Input, Typography } from "antd";
import { CodeOutlined, LockOutlined, UserOutlined } from "@ant-design/icons";
import { signIn } from "../lib/auth";

interface Values {
  login: string;
  password: string;
}

export default function Login() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(v: Values) {
    setBusy(true);
    setError(null);
    const login = v.login.trim();
    // Username sign-in; accounts created before usernames existed sign in with their email.
    const res = login.includes("@")
      ? await signIn.email({ email: login, password: v.password })
      : await signIn.username({ username: login, password: v.password });
    setBusy(false);
    if (res.error) setError(res.error.message ?? "Something went wrong");
  }

  return (
    <div className="login-bg">
      <div style={{ width: "100%", maxWidth: 400 }}>
        <Flex align="center" gap={12} style={{ marginBottom: 28 }}>
          <div className="logo-mark" style={{ width: 42, height: 42, fontSize: 21 }}>
            <CodeOutlined />
          </div>
          <div>
            <div className="mono" style={{ fontSize: 18, fontWeight: 700, letterSpacing: "-0.02em" }}>agents</div>
            <Typography.Text type="secondary" className="mono" style={{ fontSize: 12 }}>
              claude sessions, on call
            </Typography.Text>
          </div>
        </Flex>

        <Card styles={{ body: { padding: 28 } }} style={{ boxShadow: "0 30px 80px rgb(0 0 0 / 0.45)" }}>
          <Typography.Title level={4} style={{ marginTop: 0, marginBottom: 4 }}>Sign in</Typography.Title>
          <Typography.Paragraph type="secondary" style={{ marginBottom: 24 }}>
            This console runs shells on this machine. Accounts are created by an admin.
          </Typography.Paragraph>

          <Form<Values> layout="vertical" requiredMark={false} onFinish={submit} size="large">
            <Form.Item name="login" label="Username" rules={[{ required: true, message: "Enter your username" }]}>
              <Input prefix={<UserOutlined />} autoComplete="username" autoFocus />
            </Form.Item>
            <Form.Item name="password" label="Password" rules={[{ required: true, message: "Enter your password" }]}>
              <Input.Password prefix={<LockOutlined />} autoComplete="current-password" />
            </Form.Item>

            {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}

            <Button type="primary" htmlType="submit" block loading={busy}>Sign in</Button>
          </Form>
        </Card>
      </div>
    </div>
  );
}
