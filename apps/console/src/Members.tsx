import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { Link, UserPlus } from "lucide-react";
import type {
  MemberChange,
  MemberDirectory,
  MemberEntry,
  MemberRole,
} from "../../../src/web/member-types";
import { api, ApiError } from "./api";

export const roleName: Record<MemberRole, string> = {
  owner: "所有者",
  admin: "管理员",
  member: "一般成员",
};
type Form =
  | { kind: "invite" }
  | { kind: "confirm"; row: MemberEntry; change: MemberChange; label: string };

export function Members({
  agent,
  role,
  onExpired,
}: {
  agent: string;
  role: MemberRole;
  onExpired: () => void;
}) {
  const url = "agents/" + encodeURIComponent(agent) + "/members";
  const [directory, setDirectory] = useState<MemberDirectory>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [form, setForm] = useState<Form>();
  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin">("member");
  const [busy, setBusy] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  async function copyLink() {
    const link = location.origin + "/a/" + encodeURIComponent(agent);
    try {
      await navigator.clipboard.writeText(link);
      setNotice("已复制工作台链接。");
    } catch {
      setNotice("工作台链接：" + link);
    }
  }
  const failure = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && [401, 403, 404].includes(e.status)) {
        onExpired();
        return;
      }
      setError(e instanceof Error ? e.message : "无法连接工作台，请重试。");
    },
    [onExpired],
  );
  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const data = await api<MemberDirectory>(url, undefined, signal);
        if (!signal?.aborted) {
          setDirectory(data);
          if (signal) setError("");
        }
      } catch (e) {
        if (!signal?.aborted) failure(e);
      }
    },
    [url, failure],
  );
  useEffect(() => {
    // Someone can join in a different browser while the manager has this page open.
    if (form) return;
    let controller: AbortController | undefined;
    const refresh = () => {
      if (document.hidden) return;
      controller?.abort();
      controller = new AbortController();
      void load(controller.signal);
    };
    refresh();
    const timer = window.setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load, form]);
  const show = (value: Form) => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setError("");
    setNotice("");
    setForm(value);
  };
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!form || busy) return;
    const change: MemberChange =
      form.kind === "invite" ? { action: "invite", email, role: inviteRole } : form.change;
    setBusy(true);
    setError("");
    try {
      const result = await api<MemberDirectory>(url, change);
      setDirectory(result);
      setForm(undefined);
      setNotice(
        form.kind === "invite" ? "邀请已保存。对方用这个 Gmail 登录即可加入。" : "成员列表已更新。",
      );
    } catch (e) {
      failure(e);
      if (e instanceof ApiError && e.status === 409) await load();
    } finally {
      setBusy(false);
    }
  }
  function confirm(row: MemberEntry, change: MemberChange, label: string) {
    show({ kind: "confirm", row, change, label });
  }
  const entries = directory?.entries ?? [];
  return (
    <section className="member-page">
      <header className="member-heading">
        <div>
          <h1>成员</h1>
          <p>管理谁可以用 Google 账号进入这个工作台。</p>
        </div>
        <div className="member-heading-actions">
          <button className="secondary member-add" onClick={copyLink}>
            <Link size={15} />
            复制工作台链接
          </button>
          <button
            ref={addButton}
            className="primary member-add"
            onClick={() => {
              setEmail("");
              setInviteRole("member");
              show({ kind: "invite" });
            }}
          >
            <UserPlus size={16} />
            邀请成员
          </button>
        </div>
      </header>
      {notice && (
        <p className="member-status" role="status">
          {notice}
        </p>
      )}
      {error && !form && (
        <p role="alert">
          {error}{" "}
          <button
            onClick={() => {
              setError("");
              void load();
            }}
          >
            刷新列表
          </button>
        </p>
      )}
      {!directory ? (
        <p role="status">正在读取成员…</p>
      ) : (
        <>
          {(["active", "pending"] as const).map((state) => {
            const rows = entries.filter((e) => e.state === state);
            return (
              <section className="member-group" key={state}>
                <h2>
                  {state === "active" ? "已加入" : "待加入"} <span>{rows.length}</span>
                </h2>
                {rows.length === 0 ? (
                  <p className="member-empty">暂无待加入的成员。</p>
                ) : (
                  <ul>
                    {rows.map((row) => (
                      <li key={row.id}>
                        <span className="member-symbol" aria-hidden="true">
                          {row.email[0].toUpperCase()}
                        </span>
                        <span className="member-name">
                          <strong>{row.email}</strong>
                          <small>
                            {roleName[row.role]}
                            {row.expires &&
                              " · 邀请有效至 " + new Date(row.expires).toLocaleDateString("zh-CN")}
                          </small>
                        </span>
                        <div className="member-actions">
                          {row.state === "pending" ? (
                            <button
                              onClick={() =>
                                confirm(row, { action: "cancel", id: row.id }, "撤回邀请")
                              }
                            >
                              撤回邀请
                            </button>
                          ) : (
                            row.role !== "owner" &&
                            (role === "owner" || row.role === "member") && (
                              <>
                                <button
                                  onClick={() =>
                                    confirm(
                                      row,
                                      {
                                        action: "role",
                                        id: row.id,
                                        role: row.role === "member" ? "admin" : "member",
                                      },
                                      row.role === "member" ? "设为管理员" : "设为一般成员",
                                    )
                                  }
                                >
                                  {row.role === "member" ? "设为管理员" : "设为一般成员"}
                                </button>
                                <button
                                  onClick={() =>
                                    confirm(row, { action: "remove", id: row.id }, "移除成员")
                                  }
                                >
                                  移除
                                </button>
                              </>
                            )
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </>
      )}
      <Dialog.Root
        open={!!form}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setForm(undefined);
            setError("");
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="overlay" />
          <Dialog.Content
            className="member-dialog"
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              (trigger.current?.isConnected ? trigger.current : addButton.current)?.focus();
            }}
          >
            <Dialog.Title>{form?.kind === "confirm" ? form.label : "邀请成员"}</Dialog.Title>
            <Dialog.Description>
              {form?.kind === "confirm"
                ? form.row.email
                : "指定对方登录时使用的 Gmail。邀请七天内有效。"}
            </Dialog.Description>
            <form onSubmit={submit}>
              {form?.kind === "invite" && (
                <>
                  <label>
                    Gmail 地址
                    <input
                      type="email"
                      required
                      maxLength={254}
                      placeholder="name@gmail.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </label>
                  <label>
                    角色
                    <select
                      value={inviteRole}
                      onChange={(e) => setInviteRole(e.target.value as "member" | "admin")}
                    >
                      <option value="member">一般成员</option>
                      <option value="admin">管理员</option>
                    </select>
                  </label>
                  <p className="member-role-note">
                    {inviteRole === "member"
                      ? "可以和 agent 私聊，只能看到自己的网页对话。"
                      : "可以邀请成员和管理一般成员。"}
                  </p>
                </>
              )}
              {form?.kind === "confirm" && (
                <p>
                  {form.change.action === "cancel"
                    ? "撤回后，这个邀请将失效。"
                    : form.change.action === "remove"
                      ? "移除后，对方将失去这个工作台的访问权限。"
                      : "角色调整后，新的管理权限立即生效。"}
                </p>
              )}
              {error && <p role="alert">{error}</p>}
              <footer>
                <Dialog.Close asChild>
                  <button className="secondary" type="button" disabled={busy}>
                    取消
                  </button>
                </Dialog.Close>
                <button className="primary" disabled={busy}>
                  {busy ? "正在保存…" : form?.kind === "confirm" ? form.label : "添加到邀请名单"}
                </button>
              </footer>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
