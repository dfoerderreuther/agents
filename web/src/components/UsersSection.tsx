import { useEffect, useState } from "react";
import { Alert, App, Button, Flex, Form, Input, Modal, Popconfirm, Select, Table, Tag, Tooltip, Typography } from "antd";
import { DeleteOutlined, KeyOutlined, PlusOutlined, StopOutlined, CheckCircleOutlined } from "@ant-design/icons";
import { authClient, type SessionUser } from "../lib/auth";

interface Props {
  me: SessionUser;
}

interface Row {
  id: string;
  name: string;
  email: string;
  username?: string | null;
  role?: string | null;
  banned?: boolean | null;
  mustChangePassword?: boolean | null;
  createdAt: string | Date;
}

type Role = "admin" | "user" | "collaborator";

const ROLES: { value: Role; label: string; title: string }[] = [
  { value: "admin", label: "Admin", title: "Everything, plus settings and users" },
  { value: "user", label: "User", title: "Projects, nodes, files: everything but settings and users" },
  { value: "collaborator", label: "Collaborator", title: "Only project inboxes: read and edit items, apply inbox actions" },
];

const roleOf = (r: string | null | undefined): Role => (r === "admin" || r === "collaborator" ? r : "user");

function errorOf(res: { error?: { message?: string } | null }): string | null {
  return res.error ? res.error.message ?? "Something went wrong" : null;
}

/** Admin-only: list, add, reset, block and remove accounts. There is no public sign-up. */
export default function UsersSection({ me }: Props) {
  const { message } = App.useApp();
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [resetting, setResetting] = useState<Row | null>(null);

  async function load() {
    setLoading(true);
    const res = await authClient.admin.listUsers({ query: { limit: 200, sortBy: "createdAt", sortDirection: "asc" } });
    setLoading(false);
    if (res.error) return message.error(res.error.message ?? "Could not load users");
    setRows((res.data?.users ?? []) as Row[]);
  }

  useEffect(() => {
    load();
  }, []);

  async function run(fn: () => Promise<{ error?: { message?: string } | null }>, ok: string) {
    const err = errorOf(await fn());
    if (err) message.error(err);
    else {
      message.success(ok);
      load();
    }
  }

  const admins = rows.filter((r) => r.role === "admin" && !r.banned).length;

  return (
    <>
      <Flex justify="space-between" align="center" style={{ marginBottom: 14 }}>
        <Typography.Text type="secondary">{rows.length} account{rows.length === 1 ? "" : "s"}</Typography.Text>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setAdding(true)}>Add user</Button>
      </Flex>
      <Table<Row>
        size="small"
        rowKey="id"
        loading={loading}
        dataSource={rows}
        pagination={false}
        columns={[
          {
            title: "User",
            render: (_, r) => (
              <div>
                <Flex gap={6} align="center">
                  <b>{r.username || r.email}</b>
                  {r.id === me.id && <Tag>you</Tag>}
                  {r.banned && <Tag color="error">blocked</Tag>}
                  {r.mustChangePassword && <Tooltip title="Must set a new password at next sign-in"><Tag color="warning">temp password</Tag></Tooltip>}
                </Flex>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>{r.name}{r.username ? "" : " · signs in with email"}</Typography.Text>
              </div>
            ),
          },
          {
            title: "Role",
            width: 130,
            render: (_, r) => (
              <Select
                size="small"
                style={{ width: 110 }}
                value={roleOf(r.role)}
                options={ROLES.map(({ value, label, title }) => ({ value, label, title }))}
                popupMatchSelectWidth={false}
                disabled={r.id === me.id}
                onChange={(role) => run(() => authClient.admin.setRole({ userId: r.id, role: role as Role as "user" /* the client's type only knows admin/user; the server accepts any role */ }), "Role changed")}
              />
            ),
          },
          {
            title: "Created",
            width: 120,
            render: (_, r) => <Typography.Text type="secondary">{new Date(r.createdAt).toLocaleDateString()}</Typography.Text>,
          },
          {
            title: "",
            width: 130,
            align: "right",
            render: (_, r) => (
              <Flex gap={2} justify="flex-end">
                <Tooltip title="Set a temporary password">
                  <Button type="text" icon={<KeyOutlined />} disabled={r.id === me.id} onClick={() => setResetting(r)} />
                </Tooltip>
                {r.banned ? (
                  <Tooltip title="Unblock">
                    <Button type="text" icon={<CheckCircleOutlined />} onClick={() => run(() => authClient.admin.unbanUser({ userId: r.id }), "Unblocked")} />
                  </Tooltip>
                ) : (
                  <Popconfirm title="Block this user?" description="Their sessions end and they can't sign in." okText="Block" okButtonProps={{ danger: true }}
                    disabled={r.id === me.id}
                    onConfirm={() => run(() => authClient.admin.banUser({ userId: r.id }), "Blocked")}>
                    <Tooltip title="Block">
                      <Button type="text" icon={<StopOutlined />} disabled={r.id === me.id} />
                    </Tooltip>
                  </Popconfirm>
                )}
                <Popconfirm title="Delete this user?" description="The account is removed. Agents and files are not affected." okText="Delete" okButtonProps={{ danger: true }}
                  disabled={r.id === me.id || (r.role === "admin" && admins <= 1)}
                  onConfirm={() => run(() => authClient.admin.removeUser({ userId: r.id }), "User deleted")}>
                  <Tooltip title={r.id === me.id ? "You can't delete yourself" : "Delete"}>
                    <Button type="text" danger icon={<DeleteOutlined />} disabled={r.id === me.id || (r.role === "admin" && admins <= 1)} />
                  </Tooltip>
                </Popconfirm>
              </Flex>
            ),
          },
        ]}
      />
      {adding && <AddUserDialog onClose={() => setAdding(false)} onDone={() => { setAdding(false); load(); }} />}
      {resetting && <ResetPasswordDialog user={resetting} onClose={() => setResetting(null)} onDone={() => { setResetting(null); load(); }} />}
    </>
  );
}

function AddUserDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [form] = Form.useForm<{ username: string; name: string; password: string; role: Role }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(v: { username: string; name: string; password: string; role: Role }) {
    setBusy(true);
    setError(null);
    const username = v.username.trim().toLowerCase();
    const res = await authClient.admin.createUser({
      email: `${username}@agents.local`,
      password: v.password,
      name: v.name?.trim() || username,
      role: v.role as "user", // see setRole above
      data: { username },
    });
    setBusy(false);
    const err = errorOf(res);
    if (err) setError(err);
    else onDone();
  }

  return (
    <Modal open title="Add user" onCancel={onClose} onOk={() => form.submit()} okText="Add user" confirmLoading={busy} destroyOnHidden>
      <Form form={form} layout="vertical" requiredMark={false} onFinish={submit} initialValues={{ role: "user" }} style={{ marginTop: 12 }}>
        <Form.Item name="username" label="Username"
          rules={[{ required: true, pattern: /^[a-zA-Z0-9_.]{3,30}$/, message: "3–30 letters, digits, _ or ." }]}>
          <Input autoFocus autoComplete="off" />
        </Form.Item>
        <Form.Item name="name" label="Display name">
          <Input autoComplete="off" />
        </Form.Item>
        <Form.Item name="password" label="Temporary password" extra="They must choose their own password at first sign-in."
          rules={[{ required: true, min: 8, message: "At least 8 characters" }]}>
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Form.Item name="role" label="Role">
          <Select options={ROLES} />
        </Form.Item>
        {error && <Alert type="error" showIcon title={error} />}
      </Form>
    </Modal>
  );
}

function ResetPasswordDialog({ user, onClose, onDone }: { user: Row; onClose: () => void; onDone: () => void }) {
  const [form] = Form.useForm<{ password: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(v: { password: string }) {
    setBusy(true);
    setError(null);
    const res = await authClient.admin.setUserPassword({ userId: user.id, newPassword: v.password });
    if (!res.error) await authClient.admin.revokeUserSessions({ userId: user.id });
    setBusy(false);
    const err = errorOf(res);
    if (err) setError(err);
    else onDone();
  }

  return (
    <Modal open title={`Temporary password for ${user.username || user.email}`} onCancel={onClose} onOk={() => form.submit()} okText="Set password" confirmLoading={busy} destroyOnHidden>
      <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>
        They are signed out and must choose their own password at next sign-in.
      </Typography.Paragraph>
      <Form form={form} layout="vertical" requiredMark={false} onFinish={submit}>
        <Form.Item name="password" label="Temporary password" rules={[{ required: true, min: 8, message: "At least 8 characters" }]}>
          <Input.Password autoFocus autoComplete="new-password" />
        </Form.Item>
        {error && <Alert type="error" showIcon title={error} />}
      </Form>
    </Modal>
  );
}
