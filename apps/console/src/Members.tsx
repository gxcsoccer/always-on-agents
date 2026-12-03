import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog, Tabs } from "radix-ui";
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
  viewerEmail,
  onExpired,
}: {
  agent: string;
  role: MemberRole;
  viewerEmail: string;
  onExpired: () => void;
}) {
  const url = "agents/" + encodeURIComponent(agent) + "/members";
  const [directory, setDirectory] = useState<MemberDirectory>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [form, setForm] = useState<Form>();
  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin">("member");
  const validEmail = /^[a-z0-9][a-z0-9.+_-]*@gmail\.com$/i.test(email.trim());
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
    if (!form || busy || (form.kind === "invite" && !validEmail)) return;
    const change: MemberChange =
      form.kind === "invite" ? { action: "invite", email, role: inviteRole } : form.change;
    setBusy(true);
    setError("");
    try {
      const result = await api<MemberDirectory>(url, change);
      setDirectory(result);
      setForm(undefined);
      if (form.kind === "invite") requestAnimationFrame(() => addButton.current?.focus());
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
  const inviting = form?.kind === "invite";
  function closeInvite() {
    setForm(undefined);
    setError("");
    addButton.current?.focus();
  }

  return (
    <section className="member-page" aria-labelledby="members-title">
      <h1 id="members-title">成员</h1>
      <Tabs.Root
        defaultValue="members"
        className="member-tabs"
        onValueChange={() => {
          setForm(undefined);
          setNotice("");
          setError("");
        }}
      >
        <Tabs.List className="member-tab-list" aria-label="成员">
          <Tabs.Trigger value="members" disabled={busy}>
            成员
          </Tabs.Trigger>
          <Tabs.Trigger value="requests" disabled={busy}>
            申请
          </Tabs.Trigger>
        </Tabs.List>
        <Tabs.Content value="requests" className="member-sections">
          <p className="member-note">
            群聊和仓库的加入申请尚未开放。现在可以在「成员」里邀请对方。
          </p>
        </Tabs.Content>
        <Tabs.Content value="members" className="member-sections">
          <section className="member-section">
            <header className="member-heading">
              <div>
                <h2>成员</h2>
                <p className="member-note">
                  管理员能邀请和管理成员。一般成员可以和 agent 私聊，只能看到自己的网页对话。
                </p>
              </div>
              <button
                ref={addButton}
                className="secondary"
                aria-controls="member-invitation"
                aria-expanded={inviting}
                disabled={busy || !directory}
                onClick={() => {
                  if (inviting) {
                    closeInvite();
                    return;
                  }
                  setEmail("");
                  setInviteRole("member");
                  show({ kind: "invite" });
                }}
              >
                邀请…
              </button>
            </header>
            {inviting && (
              <form
                id="member-invitation"
                className="member-invite"
                onSubmit={submit}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && !busy) {
                    e.preventDefault();
                    closeInvite();
                  }
                }}
              >
                <div className="invite-controls">
                  <input
                    autoFocus
                    type="email"
                    required
                    maxLength={254}
                    aria-label="对方的 Google 邮箱"
                    placeholder="对方的 Google 邮箱"
                    value={email}
                    disabled={busy}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                  <div className="invite-roles" role="radiogroup" aria-label="角色">
                    {(["member", "admin"] as const).map((r) => (
                      <label key={r}>
                        <input
                          type="radio"
                          name="invite-role"
                          value={r}
                          checked={inviteRole === r}
                          disabled={busy}
                          onChange={() => setInviteRole(r)}
                        />
                        <span>{roleName[r]}</span>
                      </label>
                    ))}
                  </div>
                  <button className="primary" disabled={busy || !validEmail}>
                    {busy ? "正在保存…" : "保存邀请"}
                  </button>
                  <button type="button" disabled={busy} onClick={closeInvite}>
                    取消
                  </button>
                </div>
                <p className="member-note">
                  保存后，把工作台链接发给对方。对方在七天内用受邀的 Gmail 登录即可加入。
                </p>
                {error && <p role="alert">{error}</p>}
              </form>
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
            {notice && (
              <p className="member-note" role="status">
                {notice}
              </p>
            )}
            {!directory ? (
              <p role="status">正在读取成员…</p>
            ) : (
              <>
                <div className="member-table-box" role="region" aria-label="成员名单" tabIndex={0}>
                  <table className="member-table">
                    <thead>
                      <tr>
                        <th>名字</th>
                        <th>角色</th>
                        <th>从哪里加入</th>
                        <th>电脑</th>
                        <th className="since">加入</th>
                        <th>
                          <span className="sr-only">操作</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {entries.map((row) => {
                        const pending = row.state === "pending";
                        const canManage =
                          row.role !== "owner" && (role === "owner" || row.role === "member");
                        return (
                          <tr key={row.id}>
                            <td>
                              {row.email.split("@")[0]}
                              {viewerEmail.toLowerCase() === row.email.toLowerCase() && "（你）"}
                              <small>{row.email}</small>
                            </td>
                            <td>{roleName[row.role]}</td>
                            <td className="muted">
                              {row.role === "owner"
                                ? "所有者认领"
                                : pending || row.joinedAt
                                  ? "邮箱邀请"
                                  : "—"}
                            </td>
                            <td className="muted">
                              <span title="工作台尚未接入设备记录" aria-label="暂无设备数据">
                                —
                              </span>
                            </td>
                            <td className="since muted">
                              {pending
                                ? "已邀请 · 待登录"
                                : row.joinedAt
                                  ? new Date(row.joinedAt).toLocaleDateString("zh-CN")
                                  : "—"}
                              {pending && row.expires && (
                                <small>
                                  {new Date(row.expires).toLocaleDateString("zh-CN")} 到期
                                </small>
                              )}
                            </td>
                            <td className="row-actions">
                              {pending ? (
                                <button
                                  onClick={() =>
                                    confirm(row, { action: "cancel", id: row.id }, "撤回邀请")
                                  }
                                >
                                  撤回邀请
                                </button>
                              ) : (
                                canManage && (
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
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="member-table-foot">
                  {!entries.some((e) => e.role === "member" && e.state === "active") && (
                    <span className="member-note">还没有一般成员。</span>
                  )}
                  <button className="member-link" onClick={copyLink}>
                    复制工作台链接
                  </button>
                </div>
              </>
            )}
          </section>
          <section className="member-section">
            <div>
              <h2>用过它的人</h2>
              <p className="member-note">在开放的地点里用它不需要加入，这里只记录使用情况。</p>
            </div>
            <p className="member-note">群聊和仓库的使用记录尚未接入工作台。</p>
          </section>
        </Tabs.Content>
      </Tabs.Root>
      <Dialog.Root
        open={form?.kind === "confirm"}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setForm(undefined);
            setError("");
          }
        }}
      >
        {form?.kind === "confirm" && (
          <Dialog.Portal>
            <Dialog.Overlay className="overlay" />
            <Dialog.Content
              className="member-dialog"
              onCloseAutoFocus={(e) => {
                e.preventDefault();
                (trigger.current?.isConnected ? trigger.current : addButton.current)?.focus();
              }}
            >
              <Dialog.Title>{form.label}</Dialog.Title>
              <Dialog.Description>{form.row.email}</Dialog.Description>
              <form onSubmit={submit}>
                <p>
                  {form.change.action === "cancel"
                    ? "撤回后，这个邀请将失效。"
                    : form.change.action === "remove"
                      ? "移除后，对方将失去这个工作台的访问权限。"
                      : "角色调整后，新的管理权限立即生效。"}
                </p>
                {error && <p role="alert">{error}</p>}
                <footer>
                  <Dialog.Close asChild>
                    <button className="secondary" type="button" disabled={busy}>
                      取消
                    </button>
                  </Dialog.Close>
                  <button className="primary" disabled={busy}>
                    {busy ? "正在保存…" : form.label}
                  </button>
                </footer>
              </form>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    </section>
  );
}
