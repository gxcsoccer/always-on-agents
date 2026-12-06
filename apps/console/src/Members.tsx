import { Input } from "./ui/controls";
import { Button, FormPage, TabList } from "./ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog, Tabs } from "radix-ui";
import type {
  MemberChange,
  MemberDirectory,
  MemberEntry,
  MemberRole,
} from "../../../src/web/member-types";
import { gmail } from "../../../src/web/member-types";
import { api, ApiError } from "./api";

import { monthDay } from "./work";
import { roleName } from "./workspace";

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
  // A denied read stays local until the viewer explicitly retries.
  const [readAttempt, setReadAttempt] = useState<number | null>(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [form, setForm] = useState<Form>();
  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin">("member");
  const [emailTouched, touchEmail] = useState(false);
  const validEmail = gmail(email);
  const emailError = emailTouched && !validEmail;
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
    (e: unknown, operation: "read" | "change") => {
      // A change may be forbidden for one target while the viewer can still read the directory.
      if (e instanceof ApiError && (e.status === 401 || e.status === 404 || (operation === "read" && e.status === 403))) {
        setDirectory(undefined);
        setEmail("");
        setForm(undefined);
        setNotice("");
        setReadAttempt(null);
        setError("暂时无法查看成员名单。");
        if (e.status === 401) onExpired();
        return;
      }
      setError(e instanceof Error ? e.message : "暂时无法访问工作台，请重试。");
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
        if (!signal?.aborted) failure(e, "read");
      }
    },
    [url, failure],
  );
  useEffect(() => {
    // Someone can join in a different browser while the manager has this page open.
    if (form || readAttempt === null) return;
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
  }, [load, form, readAttempt]);
  const show = (value: Form) => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setError("");
    setNotice("");
    setForm(value);
  };
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!form || busy) return;
    if (form.kind === "invite" && !validEmail) {
      touchEmail(true);
      e.currentTarget.querySelector<HTMLInputElement>('input[type="email"]')?.focus();
      return;
    }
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
      failure(e, "change");
      if (e instanceof ApiError && e.status === 409) await load();
    } finally {
      setBusy(false);
    }
  }
  function confirm(row: MemberEntry, change: MemberChange, label: string) {
    show({ kind: "confirm", row, change, label });
  }
  const entries = directory?.entries ?? [];
  const pendingInvites = entries.filter((row) => row.state === "pending").length;
  const inviting = form?.kind === "invite";
  function closeInvite() {
    setForm(undefined);
    setError("");
    addButton.current?.focus();
  }

  return (
    <FormPage aria-labelledby="workspace-title" contentClassName="member-page">
      <Tabs.Root
        defaultValue="members"
        className="member-tabs"
        onValueChange={() => {
          setForm(undefined);
          setNotice("");
          if (form) setError("");
        }}
      >
        <TabList
          label="成员"
          disabled={busy}
          items={[
            { value: "members", label: "成员" },
            { value: "requests", label: "申请" },
          ]}
        />
        <Tabs.Content value="members" className="member-sections">
          <section className="member-section">
            <header className="member-heading">
              <div>
                <h2>
                  成员名单{directory && <span className="member-count">{entries.length}</span>}
                </h2>
                <p className="member-note">
                  管理员能邀请和管理成员。一般成员可以和 agent 私聊，只能看到自己的网页对话。
                </p>
              </div>
              <Button
                ref={addButton}
                variant="secondary"
                aria-controls="member-invitation"
                aria-expanded={inviting}
                disabled={busy || !directory}
                onClick={() => {
                  if (inviting) {
                    closeInvite();
                    return;
                  }
                  setEmail("");
                  touchEmail(false);
                  setInviteRole("member");
                  show({ kind: "invite" });
                }}
              >
                邀请…
              </Button>
            </header>
            {inviting && (
              <form
                noValidate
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
                  <Input
                    autoFocus
                    type="email"
                    required
                    maxLength={254}
                    aria-label="受邀 Gmail 地址"
                    aria-invalid={emailError}
                    aria-describedby={emailError ? "invite-email-error" : undefined}
                    onBlur={() => {
                      if (email) touchEmail(true);
                    }}
                    placeholder="对方的 Gmail 地址"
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
                  <Button type="submit" variant="primary" disabled={busy}>
                    {busy ? "正在保存…" : "保存邀请"}
                  </Button>
                  <Button type="button" disabled={busy} onClick={closeInvite}>
                    取消
                  </Button>
                </div>
                {emailError && (
                  <p className="field-error" id="invite-email-error" role="alert">
                    {email.trim()
                      ? "请输入以 @gmail.com 结尾的有效邮箱。"
                      : "请填写对方用于登录的 Gmail 地址。"}
                  </p>
                )}
                <p className="member-note">
                  保存后，把工作台链接发给对方。对方在七天内用受邀的 Gmail 登录即可加入。
                </p>
                {error && <p role="alert">{error}</p>}
              </form>
            )}
            {error && !form && (
              <p role="alert">
                {error}{" "}
                <Button
                  onClick={() => {
                    setError("");
                    setReadAttempt(previous => (previous ?? 0) + 1);
                  }}
                >
                  刷新列表
                </Button>
              </p>
            )}
            {notice && (
              <p className="member-note" role="status">
                {notice}
              </p>
            )}
            {!directory ? (
              !error && <p role="status">正在读取成员…</p>
            ) : (
              <>
                <div className="member-table-box" role="region" aria-label="成员名单" tabIndex={0}>
                  <table className="member-table">
                    <thead>
                      <tr>
                        <th>名字</th>
                        <th>角色</th>
                        <th>从哪里加入</th>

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
                            <td className="member-role">{roleName[row.role]}</td>
                            <td className="join-source muted">
                              {row.role === "owner"
                                ? "所有者认领"
                                : pending || row.joinedAt
                                  ? "邮箱邀请"
                                  : "—"}
                            </td>

                            <td className={"since muted" + (pending ? " pending" : "")}>
                              {pending
                                ? "已邀请 · 待登录"
                                : row.joinedAt
                                  ? monthDay(row.joinedAt) + " 加入"
                                  : "—"}
                              {pending && row.expires && (
                                <small>
                                  {monthDay(row.expires)} 到期
                                </small>
                              )}
                            </td>
                            <td className="row-actions">
                              {pending ? (
                                <Button
                                  variant="quiet"
                                  onClick={() =>
                                    confirm(row, { action: "cancel", id: row.id }, "撤回邀请")
                                  }
                                >
                                  撤回邀请
                                </Button>
                              ) : (
                                canManage && (
                                  <>
                                    <Button
                                      variant="quiet"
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
                                    </Button>
                                    <Button
                                      variant="quiet"
                                      onClick={() =>
                                        confirm(row, { action: "remove", id: row.id }, "移除成员")
                                      }
                                    >
                                      移除
                                    </Button>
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
                  {pendingInvites > 0 && (
                    <span className="member-note">{pendingInvites} 个邀请待接受</span>
                  )}
                  <Button variant="quiet" className="member-link" onClick={copyLink}>
                    复制工作台链接
                  </Button>
                </div>
              </>
            )}
          </section>
        </Tabs.Content>
        <Tabs.Content value="requests" className="member-sections">
          <section className="member-section">
            <h2>加入申请</h2>
            <p className="member-note">群聊和仓库的加入申请尚未开放。</p>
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
            <div className="aoa">
              <Dialog.Overlay className="aoa-scrim" />
              <Dialog.Content
                className="aoa-dialog"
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
                  <footer className="aoa-dialog__foot">
                    <Dialog.Close asChild>
                      <Button variant="secondary" type="button" disabled={busy}>
                        取消
                      </Button>
                    </Dialog.Close>
                    <Button type="submit" variant="primary" disabled={busy}>
                      {busy ? "正在保存…" : form.label}
                    </Button>
                  </footer>
                </form>
              </Dialog.Content>
            </div>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    </FormPage>
  );
}
