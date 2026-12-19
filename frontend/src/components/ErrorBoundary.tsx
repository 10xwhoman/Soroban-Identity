import React, { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  /**
   * A single scalar key (e.g. the current `pathname` from the router).
   * When the value changes between renders while the boundary is in an error
   * state, the error is automatically cleared so the new route can render
   * normally.
   *
   * @example
   * // In a route-aware parent:
   * const location = useLocation();
   * <ErrorBoundary resetKey={location.pathname}>…</ErrorBoundary>
   */
  resetKey?: unknown;
  /**
   * When any value in this array changes between renders, the error boundary
   * clears its error state automatically. Pass a key that changes on navigation
   * (e.g. the current tab or route) so the fallback UI is dismissed when the
   * user moves away from the erroring view.
   */
  resetKeys?: unknown[];
}

interface State {
  hasError: boolean;
  error: Error | null;
}

/**
 * Known API error codes mapped to user-friendly messages.
 * Mirrors the backend error-code enum; unknown codes fall back to the
 * server-provided message (or a generic message).
 */
const ERROR_CODE_MESSAGES: Record<string, string> = {
  DID_NOT_FOUND: "We could not find that DID. Check the identifier and try again.",
  ATTESTATION_EXPIRED: "This attestation has expired. Please request a new one.",
  ATTESTATION_NOT_FOUND: "We could not find that attestation.",
  INVALID_REQUEST: "Some of the submitted information is invalid. Please review and try again.",
  UNAUTHORIZED: "You are not authorized to perform this action. Please sign in again.",
  FORBIDDEN: "You do not have permission to access this resource.",
  NOT_FOUND: "The requested resource could not be found.",
  RATE_LIMITED: "Too many requests. Please wait a moment and try again.",
  INTERNAL_ERROR: "Something went wrong on our side. Please try again later.",
};

interface ApiErrorLike {
  error_code?: string;
  message?: string;
  request_id?: string;
}

function getApiErrorInfo(error: Error | null): ApiErrorLike | null {
  if (!error) return null;
  const candidate = error as Error & Partial<ApiErrorLike>;
  if (candidate.error_code || candidate.request_id) {
    return {
      error_code: candidate.error_code,
      message: candidate.message,
      request_id: candidate.request_id,
    };
  }
  return null;
}

export default class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error("Error caught by boundary:", error, errorInfo);
  }

  componentDidUpdate(prevProps: Props) {
    if (!this.state.hasError) return;

    // Scalar resetKey: clear error when the key changes (e.g. route pathname).
    if (prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null });
      return;
    }

    // Array resetKeys: clear error when any element changes.
    const prevKeys = prevProps.resetKeys ?? [];
    const nextKeys = this.props.resetKeys ?? [];

    const changed =
      prevKeys.length !== nextKeys.length ||
      prevKeys.some((key, i) => key !== nextKeys[i]);

    if (changed) {
      this.setState({ hasError: false, error: null });
    }
  }

  resetError = () => {
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (this.state.hasError) {
      const apiError = getApiErrorInfo(this.state.error);
      const friendlyMessage =
        (apiError?.error_code && ERROR_CODE_MESSAGES[apiError.error_code]) ||
        apiError?.message ||
        "We could not render this part of the application. Try again, or refresh the page if the problem continues.";

      return (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            minHeight: "100vh",
            backgroundColor: "var(--bg-color, #f5f5f5)",
            color: "var(--text-color, #333)",
            padding: "2rem",
            textAlign: "center",
          }}
        >
          <div
            style={{
              backgroundColor: "var(--error-bg, #fee)",
              border: "1px solid var(--error-border, #fcc)",
              borderRadius: "0.5rem",
              padding: "2rem",
              maxWidth: "500px",
            }}
          >
            <h1 style={{ marginTop: 0, color: "var(--error-text, #c33)" }}>
              Oops! Something went wrong
            </h1>
            <p style={{ marginBottom: "1rem", fontSize: "0.95rem" }}>
              {friendlyMessage}
            </p>
            {apiError?.request_id && (
              <p style={{ marginBottom: "1rem", fontSize: "0.8rem", color: "var(--text-muted, #666)" }}>
                Reference ID: <code>{apiError.request_id}</code>
              </p>
            )}
            {this.state.error?.message && (
              <details style={{ marginBottom: "1rem", textAlign: "left" }}>
                <summary style={{ cursor: "pointer" }}>Error details</summary>
                <pre
                  style={{
                    margin: "0.75rem 0 0",
                    padding: "0.75rem",
                    overflow: "auto",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    fontSize: "0.8rem",
                    backgroundColor: "var(--error-details-bg, rgba(0, 0, 0, 0.05))",
                    borderRadius: "0.25rem",
                  }}
                >
                  {this.state.error.message}{this.state.error.stack ? `\n\n${this.state.error.stack}` : ""}
                </pre>
              </details>
            )}
            <button
              onClick={this.resetError}
              style={{
                padding: "0.6rem 1.2rem",
                backgroundColor: "var(--primary-color, #007bff)",
                color: "white",
                border: "none",
                borderRadius: "0.3rem",
                cursor: "pointer",
                fontSize: "1rem",
              }}
            >
              Retry
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
