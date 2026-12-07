import { useEffect, useRef, useState } from "react";
import { Button } from "./ui";
import { api } from "./api";
import mark from "../../../brand/logo/aoa-mark-mono.svg";

interface GoogleButton {
  initialize(config: {
    client_id: string;
    nonce: string;
    callback: (value: { credential: string }) => void;
  }): void;
  renderButton(element: HTMLElement, options: Record<string, string | number>): void;
}
declare global {
  interface Window {
    google?: { accounts: { id: GoogleButton } };
  }
}
let loader: Promise<GoogleButton> | undefined;
function loadGoogle() {
  if (window.google?.accounts.id) return Promise.resolve(window.google.accounts.id);
  return (loader ??= new Promise<GoogleButton>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    const fail = () => {
      loader = undefined;
      script.remove();
      reject(new Error("暂时无法加载 Google 登录，请重试。"));
    };
    script.onload = () =>
      window.google?.accounts.id ? resolve(window.google.accounts.id) : fail();
    script.onerror = fail;
    document.head.append(script);
  }));
}
export function Login({ signedIn }: { signedIn: () => Promise<void> }) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    setError("");
    setBusy(false);
    async function start() {
      const { clientId, nonce } = await api<{ clientId: string; nonce: string }>("challenge", {});
      const google = await loadGoogle();
      if (!active || !host.current) return;
      google.initialize({
        client_id: clientId,
        nonce,
        callback: async ({ credential }) => {
          if (!active) return;
          setBusy(true);
          try {
            await api("login", { credential });
            if (active) await signedIn();
          } catch (e) {
            if (active) {
              setError(e instanceof Error ? e.message : "登录失败，请重试。");
              setBusy(false);
            }
          }
        },
      });
      host.current.replaceChildren();
      google.renderButton(host.current, {
        type: "standard",
        shape: "rectangular",
        size: "large",
        text: "signin_with",
        locale: "zh-CN",
        width: 264,
      });
    }
    start().catch((e) => {
      if (active) setError(e.message);
    });
    return () => {
      active = false;
    };
  }, [attempt, signedIn]);
  return (
    <main className="signin">
      <div className="horizon" aria-hidden="true" />
      <section>
        <img className="brand-mark" src={mark} alt="aoa" />
        <h1>交给它，然后去忙你的</h1>
        <p>在网页和聊天群里接活，在云端做完，结果回到原处。</p>
        <div className="google-button" ref={host} hidden={!!error || busy} />
        {!error && !busy && <small>使用受邀的 Google 账号登录；在聊天群里使用无需单独注册。</small>}
        {busy && <p role="status">正在登录…</p>}
        {error && (
          <div role="alert">
            <p>{error}</p>
            <Button className="signin-retry" onClick={() => retry((i) => i + 1)}>重试登录</Button>
          </div>
        )}
      </section>
    </main>
  );
}
