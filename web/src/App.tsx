import { App as AntApp, ConfigProvider, Spin } from "antd";
import { useSession, type SessionUser } from "./lib/auth";
import ChangePasswordDialog from "./components/ChangePasswordDialog";
import { appTheme } from "./theme";
import Login from "./components/Login";
import Dashboard from "./components/Dashboard";

function Gate() {
  const { data, isPending, refetch } = useSession();
  if (isPending) {
    return (
      <div style={{ height: "100%", display: "grid", placeItems: "center" }}>
        <Spin size="large" />
      </div>
    );
  }
  if (!data?.user) return <Login />;
  const user = data.user as SessionUser;
  return (
    <>
      <Dashboard user={user} onUserChanged={() => refetch()} />
      {user.mustChangePassword && <ChangePasswordDialog forced onClose={() => {}} onDone={() => refetch()} />}
    </>
  );
}

export default function App() {
  return (
    <ConfigProvider theme={appTheme}>
      <AntApp style={{ height: "100%" }}>
        <Gate />
      </AntApp>
    </ConfigProvider>
  );
}
