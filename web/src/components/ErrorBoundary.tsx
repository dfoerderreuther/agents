import { Component, type ReactNode } from "react";
import { Alert } from "antd";

/** Contains render errors of one part of the UI instead of blanking the whole app. */
export default class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24 }}>
          <Alert type="error" showIcon title="This view failed to render" description={<code style={{ whiteSpace: "pre-wrap" }}>{String(this.state.error.stack || this.state.error.message).slice(0, 1500)}</code>} />
        </div>
      );
    }
    return this.props.children;
  }
}
