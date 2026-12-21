import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import XdrPreviewDialog from "../components/XdrPreviewDialog";

/** Resolves `true` when the user approves signing, `false` when they cancel. */
export type RequestXdrPreview = (xdr: string, networkPassphrase: string) => Promise<boolean>;

const XdrPreviewContext = createContext<RequestXdrPreview | null>(null);

/**
 * Hosts the pre-signing transaction preview dialog (#1457). Any signing path
 * can `await requestPreview(xdr, passphrase)` before calling the wallet.
 */
export function XdrPreviewProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<{ xdr: string; networkPassphrase: string } | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const requestPreview = useCallback<RequestXdrPreview>((xdr, networkPassphrase) => {
    // A newer request supersedes an unanswered one.
    resolver.current?.(false);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
      setPending({ xdr, networkPassphrase });
    });
  }, []);

  const settle = useCallback((ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setPending(null);
  }, []);

  return (
    <XdrPreviewContext.Provider value={requestPreview}>
      {children}
      <XdrPreviewDialog
        open={pending !== null}
        xdr={pending?.xdr ?? ""}
        networkPassphrase={pending?.networkPassphrase ?? ""}
        onConfirm={() => settle(true)}
        onCancel={() => settle(false)}
      />
    </XdrPreviewContext.Provider>
  );
}

/** Returns the preview requester, or null when no provider is mounted. */
export function useXdrPreview(): RequestXdrPreview | null {
  return useContext(XdrPreviewContext);
}
