import { Component, type ErrorInfo, type ReactNode } from "react";
import { isChunkLoadError } from "../utils/lazyWithPreload";

interface Props {
  children: ReactNode;
  /** Clears the error when it changes (e.g. the active tab/route). */
  resetKey?: unknown;
}

interface State {
  error: Error | null;
}

/**
 * Catches failures to download a route chunk (network blip, stale deploy)
 * and offers a retry instead of crashing the app. Other errors are rethrown
 * so the regular ErrorBoundary handles them.
 */
export default class ChunkErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (isChunkLoadError(error)) console.warn("Route chunk failed to load", error, info);
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (!isChunkLoadError(error)) throw error;
    return (
      <div role="alert" className="card" style={{ padding: "1rem", textAlign: "center" }}>
        <p>This section failed to load. Check your connection and try again.</p>
        <button type="button" className="btn-primary" onClick={() => this.setState({ error: null })}>
          Retry
        </button>{" "}
        <button type="button" onClick={() => window.location.reload()}>
          Reload page
        </button>
      </div>
    );
  }
}
