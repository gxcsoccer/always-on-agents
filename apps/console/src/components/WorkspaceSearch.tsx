import { useEffect, useState } from "react";
import type { Page, PlaceSearch, WorkSummary as DirectoryWork } from "../../../../src/channel-directory-types";
import { api, ApiError } from "../api";
import { placePath, useDirectoryPage } from "../PlaceDirectory";
import { Action, CommandPalette, Glyph, IconButton, TextLink, type CommandGroup } from "../ui";
import { IconBrandGithub, IconFolder, IconLock, IconMessages, IconSearch, IconSettings, IconUser, IconUsers, IconWebhook, IconWorld } from "../ui/icons";
import { canManageAgent, usesCommandKey, workspaceRooms, type Agent, type WorkspaceRoom } from "../workspace";
import type { WorkCapability } from "../use-missing-work-capability";
import type { WorkSummary } from "../work";

type WorkHit = { work: DirectoryWork; cursor: string };
type WorkSearch = { term: string; hits: WorkHit[]; partial?: "cutoff" | "unavailable" };

const channelIcons = { github: IconBrandGithub, webhook: IconWebhook, web: IconWorld };

export function WorkspaceSearch({ agent, viewer, rooms, works, open, change, readStatus, workDirectory, expired, compact, showTrigger = true, navigate }: {
  agent: Agent; viewer: string; rooms: WorkspaceRoom[]; works: WorkSummary[]; compact: boolean;
  showTrigger?: boolean;
  workDirectory?: WorkCapability;
  open?: boolean; change?: (value: boolean) => void; readStatus?: string;
  expired: () => void; navigate: (path: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const typed = query.trim().normalize("NFC").toLocaleLowerCase();
  useEffect(() => {
    if (!typed) { setTerm(""); return; }
    const timer = setTimeout(() => setTerm(typed), 250);
    return () => clearTimeout(timer);
  }, [typed]);
  const searching = Boolean(typed && typed === term && open !== false);
  const base = "/a/" + encodeURIComponent(agent.id);
  const root = "agents/" + encodeURIComponent(agent.id);
  const places = useDirectoryPage<PlaceSearch>(viewer, searching
    ? root + "/places?" + new URLSearchParams({view: "search", q: term}) : null, expired);
  const [workSearch, setWorkSearch] = useState<WorkSearch>();
  const missingDirectory = workDirectory?.missing;
  const markMissing = workDirectory?.markMissing;
  useEffect(() => {
    if (!searching) { setWorkSearch(undefined); return; }
    if (missingDirectory) { setWorkSearch({ term, hits: [] }); return; }
    const controller = new AbortController();
    async function read() {
      const hits: WorkHit[] = [];
      let cursor = "";
      let truncated = false;
      let incomplete = false;
      try {
        // This endpoint shares the viewer's directory quota across tabs.
        for (let pageNumber = 0; pageNumber < 2; pageNumber++) {
          const params = new URLSearchParams({view: "all"});
          if (cursor) params.set("cursor", cursor);
          const page = await api<Page<DirectoryWork>>(root + "/works?" + params, undefined, controller.signal);
          if (controller.signal.aborted) return;
          incomplete ||= Boolean(page.incomplete);
          const rows = page.items ?? [];
          for (const [index, work] of rows.entries()) {
            if (!(work.title + " " + work.place.name).normalize("NFC").toLocaleLowerCase().includes(term)) continue;
            hits.push({ work, cursor });
            if (hits.length === 8) {
              truncated = index + 1 < rows.length;
              break;
            }
          }
          if (!page.nextCursor) break;
          if (pageNumber === 1 || hits.length === 8 || page.nextCursor === cursor) {
            truncated = true;
            break;
          }
          cursor = page.nextCursor;
        }
        const partial = incomplete ? "unavailable" : truncated ? "cutoff" : undefined;
        setWorkSearch({ term, hits, partial });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) { expired(); return; }
        // The private work feed remains the supported search scope on pre-directory servers.
        const unsupported = error instanceof ApiError && error.status === 404 && !cursor;
        if (unsupported) markMissing?.();
        setWorkSearch({ term, hits, partial: unsupported ? undefined : "unavailable" });
      }
    }
    void read();
    return () => controller.abort();
  }, [root, term, searching, expired, missingDirectory, markMissing]);
  const fromServer = workspaceRooms(agent, places.data?.items ?? [], id => placePath(base, undefined, id));
  const candidates = [...rooms, ...fromServer].map(room => ({
    id: room.path, title: room.name, detail: room.channelName,
    icon: channelIcons[room.channel as keyof typeof channelIcons] ?? IconMessages,
  }));
  const privateWorks = works.map(work => ({id: base + "/works/" + encodeURIComponent(work.id), title: work.title, detail: work.place, icon: IconFolder}));
  const found = searching && workSearch?.term === term ? workSearch : undefined;
  const directoryWorks = (found?.hits ?? []).map(({ work, cursor }) => {
    let href = base + "/works";
    if (work.place.channel === "web" && works.some(row => row.id === work.id)) {
      href += "/" + encodeURIComponent(work.id);
    } else {
      const location = work.run
        ? new URLSearchParams({ scope: work.run.scope, turn: work.run.turn_id })
        : new URLSearchParams({ q: work.title });
      if (cursor) location.set("cursor", cursor);
      href += "?" + location;
    }
    return { id: href, title: work.title, detail: work.place.name, icon: IconFolder };
  });
  const unique = (items: CommandGroup["items"]) => Array.from(new Map(items.map(item => [item.id, item])).values());
  const pending = typed && (!searching || (!places.data && !places.status) || !found);
  let resultNote: string | undefined;
  if (found?.partial === "unavailable") resultNote = "有些工作暂时读不到。";
  else if (found?.partial === "cutoff") {
    const hit = found.hits.length || privateWorks.some(item =>
      (item.title + " " + item.detail).normalize("NFC").toLocaleLowerCase().includes(typed));
    resultNote = hit ? "只找了最近的工作，更早的可以去全部工作里找。" : "最近的工作里没有找到，可以去全部工作里继续找。";
  } else if (typed && (places.status || places.data?.incomplete)) resultNote = "部分会话暂时无法加载。";
  const settingsItems: CommandGroup["items"] = typed
    ? [
        { id: base + "/workflows", title: "工作流", detail: "快捷跳转", icon: IconWebhook },
        { id: base + "/workflows?new=1", title: "新建工作流", detail: "快捷操作", icon: IconWebhook },
        { id: base + "/settings", title: "工作台设置", detail: "设置", icon: IconSettings },
        { id: base + "/settings/github", title: "GitHub 渠道设置", detail: "设置", icon: IconBrandGithub },
        { id: base + "/settings/tools", title: "外部工具设置", detail: "设置", icon: IconWorld },
        ...(canManageAgent(agent)
          ? agent.chat_channels
              .filter(channel => channel.linking === "oauth")
              .map(channel => ({
                id: base + "/settings/channels/" + encodeURIComponent(channel.id),
                title: channel.display_name + "渠道设置",
                detail: "设置",
                icon: IconMessages,
              }))
          : []),
        ...(canManageAgent(agent)
          ? [{ id: base + "/settings/members", title: "成员管理", detail: "设置", icon: IconUsers }]
          : []),
        { id: base + "/settings/authorizations", title: "我的授权", detail: "设置", icon: IconLock },
        { id: base + "/settings/account", title: "账号设置", detail: "设置", icon: IconUser },
      ]
    : [];
  const status = pending ? "正在查找…" : readStatus;
  const commandKey = usesCommandKey();
  return (
    <CommandPalette label="搜索会话和工作" open={open} onOpenChange={value => {
      if (!value) setQuery("");
      change?.(value);
    }} onQueryChange={setQuery} readStatus={status} resultNote={resultNote}
      trigger={showTrigger ? (compact ? (
        <IconButton label="搜索会话和工作" icon={IconSearch} aria-keyshortcuts={commandKey ? "Meta+K" : "Control+K"}
          side="right" shortcut={commandKey ? "⌘K" : "Ctrl+K"} />
      ) : (
        <Action type="button" className="sidebar-search-bar" aria-label="搜索会话和工作"
          aria-keyshortcuts={commandKey ? "Meta+K" : "Control+K"}>
          <Glyph icon={IconSearch} />
          <span>搜索</span>
          <kbd>{commandKey ? "⌘K" : "Ctrl+K"}</kbd>
        </Action>
      )) : null}
      groups={[
        {label:"会话", recentLabel:"最近会话", items:unique(candidates)},
        {label:"工作", recentLabel:"最近工作", items:typed ? unique([...privateWorks, ...directoryWorks]) : privateWorks.slice(0, 3)},
        {label:"设置", recentLabel:"设置", items:settingsItems},
      ]} empty="暂无最近会话或工作。" noMatch="没有匹配的会话或工作。" onSelect={navigate}
      footer={text => {
        const q = new URLSearchParams({ q: text.trim() });
        const links = [[base + "?places=1&" + q, "在全部会话中查找"], [base + "/works?" + q, "在全部工作中查找"]];
        return links.map(([href, label]) => <TextLink key={href} href={href} onClick={event => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault(); setQuery(""); change?.(false); navigate(href);
        }}>{label}</TextLink>);
      }} />
  );
}
