import { zhText } from "./zh-text";
import { Action, TextLink, Input } from "./ui/controls";
import type { WebIdentityResponse } from "../../../src/person-identity";
import { useEffect, useRef, useState } from "react";
import { AlertDialog } from "radix-ui";
import { api, ApiError } from "./api";
import { chatChannelName } from "./chat-identity";
import { useWorkFeed } from "./WorkFeed";
import { Button, FormPage, Panel, PanelRow, Tabs } from "./ui";
import { OverlaySurface } from "./ui/Surface";
import { dateTime } from "./run-status";
import {
  groupFor,
  missingRequirements,
  myAuthorizations,
  readinessGroups,
  readinessHint,
  readinessLabel,
  reasonText,
  safeFixLink,
  type AuthorizationList,
  type GrantDetail,
  type GrantReceipt,
  type RepositoryReadiness,
} from "./github-access";

type Props = {
  name: string;
  agent: string;
  onExpired: () => void;
  navigate: (path: string, replace?: boolean) => void;
};
const root = (agent: string) => "agents/" + encodeURIComponent(agent);
const grants = (agent: string) => root(agent) + "/connectors/github/authorizations";
const grantState = (state: string) => (state === "active" ? "有效" : "需要重新授权");
const showDate = (at: number | null) => (at === null ? "暂无记录" : dateTime(at));

function ReadProblem({
  status,
  retry,
  resource = false,
}: {
  status?: number;
  retry: () => void;
  resource?: boolean;
}) {
  return (
    <div role="alert" className="access-notice">
      <p>
        {status === 404 || status === 403
          ? resource
            ? "找不到这个仓库，或者你没有查看权限。"
            : "找不到这条记录，或者你没有查看权限。"
          : "现在查不了，请稍后再试。"}
      </p>
      <Button onClick={retry}>再查一次</Button>
    </div>
  );
}
export function MyAuthorizations({
  name,
  agent,
  onExpired,
  navigate,
  id,
  configuredChannels,
}: { id?: string; configuredChannels?: readonly string[] } & Props) {
  const channel = chatChannelName(configuredChannels);
  const account = channel + "账号";
  const list = useWorkFeed(id ? null : grants(agent), onExpired, myAuthorizations);
  const identity = useWorkFeed<WebIdentityResponse>(
    id ? null : root(agent) + "/identity",
    onExpired,
  );
  if (id)
    return (
      <AuthorizationDetail
        name={name}
        key={id}
        agent={agent}
        id={id}
        onExpired={onExpired}
        navigate={navigate}
      />
    );
  const authHeadline =
    identity.status === 503 ||
    (list.status === 503 &&
      (list.error === "chat_verification_unavailable" || identity.data?.link?.state === "linked"))
      ? "暂时无法确认你的" + account
      : list.data?.length
        ? list.data.every((row) => row.authorization.state === "active")
          ? "你的 GitHub 授权有效"
          : "你的 GitHub 授权需要重新授权"
        : list.data && identity.data?.link?.state === "linked"
          ? "还没有 GitHub 个人授权"
          : list.data &&
              !identity.error &&
              identity.data?.linking === "available" && identity.data.oauth !== "not_configured" &&
              (identity.data.link?.state === "none" || identity.data.link?.state === "pending")
            ? identity.data.link.state === "pending"
              ? account + "正在关联"
              : "先关联你的" + account
            : "我的授权";
  return (
    <FormPage headline={authHeadline} summary={zhText(name, "以你的名义使用 GitHub 时，会用到这里的授权。")} contentClassName="access-page">
      {identity.status === 503 ||
      (list.status === 503 &&
        (list.error === "chat_verification_unavailable" || identity.data?.link?.state === "linked")) ? (
        <Panel title="GitHub">
          <PanelRow
            title={"暂时无法确认你的" + account}
            action={
              <Button
                onClick={() => {
                  identity.refresh();
                  list.refresh();
                }}
              >
                重试
              </Button>
            }
          />
        </Panel>
      ) : list.error ? (
        <ReadProblem status={list.status} retry={list.refresh} />
      ) : !list.data ? (
        <p role="status">正在读取授权…</p>
      ) : list.data.length ? (
        <Panel title="GitHub">
          {list.data.map((row) => (
            <PanelRow
              key={row.id}
              title={row.authorization.providerLogin || "个人授权"}
              description={grantState(row.authorization.state)}
              action={
                <Button
                  onClick={() => navigate("/a/" + agent + "/settings/authorizations/" + row.id)}
                >
                  查看授权
                </Button>
              }
            />
          ))}
        </Panel>
      ) : (
        <Panel title="GitHub">
          {!identity.data && !identity.error ? (
            <PanelRow title={"正在核对你的" + account + "…"} />
          ) : identity.data?.link?.state === "linked" ? (
            <PanelRow
              title="你现在没有 GitHub 授权"
              description={zhText("需要时，", name, "会在", channel, "里给你一张授权卡片。")}
            />
          ) : !identity.error &&
            identity.data?.linking === "available" && identity.data.oauth !== "not_configured" &&
            (identity.data.link?.state === "none" || identity.data.link?.state === "pending") ? (
            <PanelRow
              title={identity.data.link.state === "pending" ? account + "正在关联" : "先关联你的" + account}
              description={"关联后，可以在这里查看你在" + channel + "里授予的权限。"}
              action={
                <Button
                  onClick={() => navigate("/a/" + agent + "/settings/account?section=identity")}
                >
                  {identity.data.link.state === "pending" ? "继续关联" : "关联" + account}
                </Button>
              }
            />
          ) : identity.data?.linking === "available" && identity.data.oauth === "not_configured" ? (
            <PanelRow title="这里还看不到你的 GitHub 授权" description="账号关联暂时不可用，需要管理员完成配置。" />
          ) : identity.data?.linking === "unavailable" ? (
            <PanelRow
              title="这里还看不到你的 GitHub 授权"
              description="这个工作台还没有开放网页账号和聊天账号的关联，所以无法确认哪些授权是你的。"
            />
          ) : (
            <PanelRow
              title="暂时无法核对你的授权"
              description={"当前无法核对网页账号对应的" + account + "。"}
              action={<Button onClick={identity.refresh}>再查一次</Button>}
            />
          )}
        </Panel>
      )}
    </FormPage>
  );
}
const hiddenImpactNote = "另有未在此列出的提醒或工作流也可能暂停。";

function AuthorizationDetail({ name, agent, id, onExpired, navigate }: Props & { id: string }) {
  const path = grants(agent) + "/" + id;
  const detail = useWorkFeed<GrantDetail>(path, onExpired);
  const [attempt, setAttempt] = useState<{ record: GrantDetail; key: string }>();
  const [confirming, setConfirming] = useState(false),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState(""),
    [receipt, setReceipt] = useState<GrantReceipt>();
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const mine = detail.data?.authorization.version ? detail.data : undefined;
  async function revoke() {
    if (!attempt?.record.authorization.version || controller.current) return;
    const signal = new AbortController();
    controller.current = signal;
    setBusy(true);
    setError("");
    try {
      const outcome = await api<GrantReceipt>(path, undefined, signal.signal, {
        method: "DELETE",
        headers: {
          "If-Match": '"' + attempt.record.authorization.version + '"',
          "Idempotency-Key": attempt.key,
        },
      });
      if (!signal.signal.aborted) {
        setReceipt(outcome);
        setAttempt(undefined);
        setConfirming(false);
      }
    } catch (e) {
      if (signal.signal.aborted) return;
      if (e instanceof ApiError && e.status === 401) {
        onExpired();
        return;
      }
      if (e instanceof ApiError && [403, 404, 409, 412].includes(e.status)) {
        setAttempt(undefined);
        setConfirming(false);
        detail.refresh();
        setError(
          e.status === 412
            ? "授权已变化，请重新查看影响范围后再决定。"
            : "这项授权已无法按上次的记录撤销，请重新查看。",
        );
      } else setError("尚未收到撤销回执，可以重试这一次请求。");
    } finally {
      if (!signal.signal.aborted) {
        controller.current = null;
        setBusy(false);
      }
    }
  }
  const impact = attempt?.record.affects;
  return (
    <FormPage
      headline="GitHub 个人授权"
      summary={receipt ? undefined : mine?.authorization.providerLogin}
      contentClassName="access-page"
      beforeHead={<Action className="access-back" onClick={() => navigate("/a/" + agent + "/settings/authorizations")}>
        ← 我的授权
      </Action>}
    >
      {error && !confirming && <p role="alert">{error}</p>}
      {receipt ? (
        <Panel title="已撤销本地授权">
          <PanelRow
            title={receipt.pending ? "正在通知受影响的工作" : "撤销已完成"}
            description={
              <>
                {receipt.pending ? "部分工作尚未确认暂停。" : zhText(name, "已停止使用这项授权。")}
                {receipt.affects.hasHiddenDependents && <><br />{hiddenImpactNote}</>}
              </>
            }
          />
        </Panel>
      ) : detail.error || (detail.data && !mine) ? (
        <ReadProblem status={detail.status ?? 404} retry={detail.refresh} />
      ) : mine ? (
        <>
          <section className="access-facts">
            <h2>授权记录</h2>
            <dl className="run-facts">
              {Object.entries({
                状态: grantState(mine.authorization.state),
                授权入口: "飞书",
                授权时间: showDate(mine.authorization.linkedAt),
                上次使用: showDate(mine.authorization.lastUsedAt),
              }).map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </section>
          <Panel title="撤销授权">
            <PanelRow
              title="停止用你的 GitHub 账号做事"
              description="确认前可以查看受影响的定时任务和工作流。"
              action={
                <Button
                  onClick={() => {
                    setError("");
                    setAttempt((old) =>
                      old?.record.authorization.version === mine.authorization.version
                        ? old
                        : { record: mine, key: crypto.randomUUID() },
                    );
                    setConfirming(true);
                  }}
                >
                  撤销授权
                </Button>
              }
            />
          </Panel>
        </>
      ) : (
        <p role="status">正在读取授权…</p>
      )}
      <AlertDialog.Root
        open={confirming && !!attempt}
        onOpenChange={(open) => {
          if (!busy) setConfirming(open);
        }}
      >
        <AlertDialog.Portal>
          <OverlaySurface>
            <AlertDialog.Overlay className="aoa-scrim" />
            <AlertDialog.Content className="aoa-dialog access-confirm">
              <AlertDialog.Title>撤销这项 GitHub 授权？</AlertDialog.Title>
              <AlertDialog.Description>
                {zhText(name, "将停止使用")}
                {attempt?.record.authorization.providerLogin
                  ? " " + attempt.record.authorization.providerLogin + " "
                  : "你的 GitHub 账号"}
                的授权。
              </AlertDialog.Description>
              {impact && (
                <div className="access-impact">
                  {impact.timers.length + impact.workflows.length === 0 ? (
                    !impact.hasHiddenDependents && <p>当前记录中没有会暂停的工作。</p>
                  ) : (
                    <>
                      <b>这些工作会暂停</b>
                      <ul>
                        {impact.timers.map((t) => (
                          <li key={"t" + t.id}>
                            <span>定时任务 · </span>
                            {t.name}
                          </li>
                        ))}
                        {impact.workflows.map((w) => (
                          <li key={"w" + w.id}>
                            <span>工作流 · </span>
                            {w.name}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                  {impact.hasHiddenDependents && <p>{hiddenImpactNote}</p>}
                </div>
              )}
              {error && <p role="alert">{error}</p>}
              <div className="aoa-dialog__foot">
                <AlertDialog.Cancel asChild>
                  <Button disabled={busy}>取消</Button>
                </AlertDialog.Cancel>
                <Button variant="danger" disabled={busy} onClick={revoke}>
                  {busy ? "正在撤销…" : error ? "重试撤销" : "确认撤销"}
                </Button>
              </div>
            </AlertDialog.Content>
          </OverlaySurface>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </FormPage>
  );
}

export function GitHubSettings({
  name,
  agent,
  onExpired,
  navigate,
  params,
}: Props & { params: URLSearchParams }) {
  const [page, setPage] = useState(1);
  const [verifiedResource, setVerifiedResource] = useState<string | null>(null);
  const first = useWorkFeed<AuthorizationList>(grants(agent), onExpired);
  const rest = useWorkFeed<AuthorizationList>(
    page > 1 ? grants(agent) + "?page=" + page : null,
    onExpired,
  );
  const members = page === 1 ? first : rest;
  const ready = (
    <Readiness
      name={name}
      agent={agent}
      onExpired={onExpired}
      params={params}
      navigate={navigate}
      onResource={setVerifiedResource}
    />
  );
  const canView = first.data?.can?.viewMembers === true;
  const activeTab = canView && params.get("tab") === "members" ? "members" : "ready";
  // Only promote a repository name into the page heading after the readiness API confirms it.
  const githubHeadline =
    activeTab === "members"
      ? "成员的 GitHub 授权"
      : verifiedResource
        ? verifiedResource + " 的仓库能力"
        : "GitHub 仓库能力";
  return (
    <FormPage
      headline={githubHeadline}
      summary={zhText("查看", name, "在仓库里可以做哪些事。")}
      contentClassName="access-page"
      beforeHead={params.has("turn") && params.has("scope") && (
        <Action
          className="access-back"
          onClick={() => {
            const workflow = params.get("workflow");
            const scoped = workflow && /^[a-f0-9]{64}$/.test(workflow);
            const query = new URLSearchParams(params);
            for (const key of [...query.keys()]) {
              if (!(scoped ? ["turn", "scope", "via", "cursor", "kind", "place", "groupPage", "directoryPage"] : ["turn", "scope"]).includes(key)) query.delete(key);
            }
            navigate("/a/" + agent + (scoped ? "/workflows/" + workflow : "") + "?" + query);
          }}
        >
          ← 回到刚才那一轮
        </Action>
      )}
    >
      {canView ? (
        <Tabs
          label="GitHub 设置"
          value={params.get("tab") === "members" ? "members" : "ready"}
          onValueChange={(tab) => {
            const next = new URLSearchParams(params);
            if (tab === "members") next.set("tab", tab);
            else next.delete("tab");
            navigate("/a/" + agent + "/settings/github" + (next.size ? "?" + next : ""), true);
          }}
          items={[
            { value: "ready", label: "能用什么", content: ready },
            {
              value: "members",
              label: "成员授权",
              content: members.error ? (
                <ReadProblem status={members.status} retry={members.refresh} />
              ) : !members.data ? (
                <p role="status">正在读取成员授权…</p>
              ) : (
                <>
                  <Panel title="成员的 GitHub 授权">
                    {members.data!.authorizations.map((row) => (
                      <PanelRow
                        key={row.id}
                        title={row.authorization.providerLogin ?? "GitHub 账号"}
                        description={[
                          row.authorization.member ? "群成员" : null,
                          grantState(row.authorization.state),
                          row.authorization.lastUsedAt === null
                            ? null
                            : "上次使用 " + dateTime(row.authorization.lastUsedAt),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        action={
                          row.authorization.version && (
                            <Button
                              onClick={() =>
                                navigate("/a/" + agent + "/settings/authorizations/" + row.id)
                              }
                            >
                              去我的授权
                            </Button>
                          )
                        }
                      />
                    ))}
                    {!members.data!.authorizations.length && <PanelRow title="暂无成员授权" />}
                  </Panel>
                  <div className="access-pager">
                    {page > 1 && <Button onClick={() => setPage(page - 1)}>上一页</Button>}
                    {members.data!.nextPage && (
                      <Button onClick={() => setPage(members.data!.nextPage!)}>下一页</Button>
                    )}
                  </div>
                </>
              ),
            },
          ]}
        />
      ) : (
        <>
          <h2>能用什么</h2>
          {ready}
        </>
      )}
    </FormPage>
  );
}
function Readiness({
  agent,
  onExpired,
  navigate,
  params,
  onResource,
}: Props & { params: URLSearchParams; onResource?: (resource: string | null) => void }) {
  const selected = params.get("repository") ?? "";
  const [input, setInput] = useState(selected);
  useEffect(() => setInput(selected), [selected]);
  const feed = useWorkFeed<RepositoryReadiness>(
    root(agent) +
      "/connectors/github/readiness" +
      (selected ? "?" + new URLSearchParams({ repository: selected }) : ""),
    onExpired,
  );
  const resource = selected && !feed.error && feed.data?.resource?.repository ? feed.data.resource.repository : null;
  useEffect(() => {
    onResource?.(resource);
  }, [onResource, resource]);
  const rows = feed.data?.actions ?? [];
  return (
    <div className="access-ready">
      <div className="aoa-panel access-query">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const next = new URLSearchParams(params);
            if (input.trim()) next.set("repository", input.trim());
            else next.delete("repository");
            if (selected === input.trim()) feed.refresh();
            else navigate("/a/" + agent + "/settings/github" + (next.size ? "?" + next : ""));
          }}
        >
          <label className="aoa-field-target">
            仓库
            <Input
              insideLabel
              aria-label="仓库"
              placeholder="例如 owner/repo"
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
          </label>
          <Button type="submit">查看</Button>
        </form>
        {feed.error ? (
          <ReadProblem status={feed.status} retry={feed.refresh} resource />
        ) : !feed.data ? (
          <p role="status">正在读取仓库权限…</p>
        ) : !selected ? (
          <p>输入仓库名，查看这里可用的操作和触发条件。</p>
        ) : (
          <p className="access-summary">{rows.filter((row) => row.state === "ready").length} / {rows.length} 项已就绪</p>
        )}
      </div>
      {selected && feed.data && !feed.error && readinessGroups.map((title) => {
        const group = rows.filter((row) => groupFor(row) === title);
        if (!group.length) return null;
        const observed = new Set(group.map((row) => (row.observedAt !== null ? dateTime(row.observedAt) : null)));
        const sharedObserved = observed.size === 1 ? [...observed][0] : null;
        return (
          <Panel
            key={title}
            title={
              sharedObserved
                ? `${title} · ${group.length} 项 · 核对于 ${sharedObserved}`
                : `${title} · ${group.length} 项`
            }
          >
            {group.map((row) => {
              const link = safeFixLink(row.fixLink);
              const missing = missingRequirements(row);
              return (
                <PanelRow
                  key={row.action}
                  title={readinessLabel(row)}
                  description={[
                    readinessHint(row),
                    missing.length ? "仍需 " + missing.join("、") : null,
                    !sharedObserved && row.observedAt !== null ? "核对于 " + dateTime(row.observedAt) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  action={
                    <span className="access-row-meta">
                      <span className="access-kind">{row.kind === "trigger" ? "事件触发" : "工具操作"}</span>
                      {link ? (
                        <TextLink standalone href={link} target="_blank" rel="noreferrer">
                          去 GitHub 设置 ↗
                        </TextLink>
                      ) : (
                        row.reason === "personal_authorization_not_checked" && (
                          <Button
                            onClick={() => navigate("/a/" + agent + "/settings/authorizations")}
                          >
                            我的授权
                          </Button>
                        )
                      )}
                    </span>
                  }
                />
              );
            })}
          </Panel>
        );
      })}
      {selected && feed.data && !feed.error && !rows.length && <p>这个仓库暂无可用操作记录。</p>}
    </div>
  );
}
