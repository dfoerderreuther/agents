import { useState } from "react";
import { Alert, Button, Form, Input, Modal, Typography } from "antd";
import { authClient } from "../lib/auth";

interface Props {
  /** Forced: shown after signing in with a default or reset password; cannot be dismissed. */
  forced?: boolean;
  onClose: () => void;
  onDone: () => void;
}

interface Values {
  current: string;
  next: string;
  repeat: string;
}

function usePasswordForm(onDone: () => void) {
  const [form] = Form.useForm<Values>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(v: Values) {
    setBusy(true);
    setError(null);
    const res = await authClient.changePassword({ currentPassword: v.current, newPassword: v.next, revokeOtherSessions: true });
    setBusy(false);
    if (res.error) return setError(res.error.message ?? "Could not change the password");
    form.resetFields();
    onDone();
  }
  return { form, busy, error, submit };
}

function PasswordFields({ form, error, submit, autoFocus }: ReturnType<typeof usePasswordForm> & { autoFocus?: boolean }) {
  return (
      <Form form={form} layout="vertical" requiredMark={false} onFinish={submit} style={{ marginTop: 12 }}>
        <Form.Item name="current" label="Current password" rules={[{ required: true, message: "Enter your current password" }]}>
          <Input.Password autoComplete="current-password" autoFocus={autoFocus} />
        </Form.Item>
        <Form.Item name="next" label="New password" rules={[{ required: true, min: 8, message: "At least 8 characters" }]}>
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Form.Item
          name="repeat"
          label="Repeat new password"
          dependencies={["next"]}
          rules={[
            { required: true, message: "Repeat the new password" },
            ({ getFieldValue }) => ({
              validator: (_, v) => (!v || v === getFieldValue("next") ? Promise.resolve() : Promise.reject(new Error("Passwords don't match"))),
            }),
          ]}
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        {error && <Alert type="error" showIcon title={error} />}
      </Form>
  );
}

/** The change-password form on its own (settings page). */
export function PasswordForm({ onDone }: { onDone: () => void }) {
  const f = usePasswordForm(onDone);
  return (
    <>
      <PasswordFields {...f} />
      <Button type="primary" loading={f.busy} onClick={() => f.form.submit()}>Change password</Button>
    </>
  );
}

export default function ChangePasswordDialog({ forced, onClose, onDone }: Props) {
  const f = usePasswordForm(onDone);
  const { form, busy } = f;

  return (
    <Modal
      open
      title={forced ? "Set a new password" : "Change password"}
      onCancel={forced ? undefined : onClose}
      closable={!forced}
      maskClosable={!forced}
      keyboard={!forced}
      destroyOnHidden
      footer={
        <>
          {!forced && <Button onClick={onClose}>Cancel</Button>}
          <Button type="primary" loading={busy} onClick={() => form.submit()}>Change password</Button>
        </>
      }
    >
      {forced && (
        <Typography.Paragraph type="secondary">
          You signed in with a default or temporary password. Choose your own before continuing.
        </Typography.Paragraph>
      )}
      <PasswordFields {...f} autoFocus />
    </Modal>
  );
}
