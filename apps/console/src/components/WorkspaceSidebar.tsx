import { useEffect } from "react";
import { DropdownMenu } from "radix-ui";
import { WorkbenchIcon } from "./WorkbenchIcon";
import avatar from "../../../../brand/avatars-blob/png/manbo.png";
import { canManageAgent, roleName, type Agent, type Viewer } from "../workspace";
import { WORK_PAGE_SIZE, updatedLabel, type WorkSummary } from "../work";
import { WorkStatusIcon } from "./WorkStatus";
import { OverflowTitle } from "./OverflowTitle";

// Radix moves focus on hover and restores it on close. Chromium can keep matching
// :focus-visible while the user switches from the keyboard to a pointer.
export function useSidebarMenuFocus() {
  useEffect(() => {
    const root = document.documentElement;
    const pointer = () => root.setAttribute("data-pointer-input", "");
    const keyboard = () => root.removeAttribute("data-pointer-input");
    const hoverItem = (event: PointerEvent) => {
      if (root.hasAttribute("data-pointer-input")) return;
      if (event.target instanceof Element && event.target.closest('.menu [role="menuitem"]'))
        pointer();
    };
    document.addEventListener("pointermove", hoverItem, true);
    document.addEventListener("pointerdown", pointer, true);
    document.addEventListener("keydown", keyboard, true);
    return () => {
      document.removeEventListener("pointermove", hoverItem, true);
      document.removeEventListener("pointerdown", pointer, true);
      document.removeEventListener("keydown", keyboard, true);
      keyboard();
    };
  }, []);
}

export function WorkspaceSidebar({
  viewer,
  agent,
  compact,
  area,
  workId,
  works,
  navigate,
  logout,
}: {
  viewer: Viewer;
  agent?: Agent;
  compact: boolean;
  area: "chat" | "works" | "settings" | "account";
  workId?: string;
  works?: Pick<WorkSummary, "id" | "title" | "state" | "needsMe" | "updatedAt">[];
  navigate: (path: string) => void;
  logout: () => void;
}) {
  const base = "/a/" + agent?.id;
  const managing = area === "settings" && canManageAgent(agent);
  const attention = works?.filter((work) => work.needsMe).length ?? 0;
  const handle = viewer.email.split("@")[0];
  return (
    <>
      {viewer.agents.length > 0 && (
        <div className="side-top">
          <DropdownMenu.Root>
            <DropdownMenu.Trigger
              className="menu-trigger workspace-picker"
              aria-label={"切换工作台，" + (agent?.name ?? "我的 agent")}
              title={agent?.name ?? "切换工作台"}
            >
              <img src={avatar} alt="" />
              {!compact && (
                <>
                  <strong>{agent?.name ?? "我的 agent"}</strong>
                  <WorkbenchIcon name="switchWorkspace" />
                </>
              )}
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                className="menu identity-menu workspace-menu"
                aria-label="工作台"
                align="start"
                side={compact ? "right" : "bottom"}
                sideOffset={6}
                collisionPadding={8}
              >
                {viewer.agents.map((a) => (
                  <DropdownMenu.Item
                    key={a.id}
                    aria-current={a.id === agent?.id ? "true" : undefined}
                    onSelect={() =>
                      navigate(
                        "/a/" + a.id + (managing && canManageAgent(a) ? "/settings/members" : ""),
                      )
                    }
                  >
                    <img className="menu-avatar" src={avatar} alt="" />
                    <span className="menu-identity">
                      <strong>{a.name}</strong>
                      <small>{roleName[a.role]}</small>
                    </span>
                    {agent?.id === a.id && <WorkbenchIcon name="done" />}
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      )}
      {agent &&
        (managing ? (
          <>
            <button
              className="nav"
              aria-label="回到工作"
              title="回到工作"
              onClick={() => navigate(base)}
            >
              <WorkbenchIcon name="back" />
              {!compact && "回到工作"}
            </button>
            {!compact && <span className="settings-group">工作台设置</span>}
            <button
              className="nav selected"
              aria-current="page"
              aria-label="成员"
              title="成员"
              onClick={() => navigate(base + "/settings/members")}
            >
              <WorkbenchIcon name="members" />
              {!compact && "成员"}
            </button>
          </>
        ) : (
          <>
            <button
              className={"nav" + (area === "chat" ? " selected" : "")}
              aria-current={area === "chat" ? "page" : undefined}
              aria-label="对话"
              title="对话"
              onClick={() => navigate(base)}
            >
              <WorkbenchIcon name="chat" />
              {!compact && "对话"}
            </button>
            {!compact && !!works?.length && (
              <div className="side-work">
                <div className="work-group">
                  <span>工作</span>
                  {attention > 0 && <small className="attention">{attention} 件需要你</small>}
                </div>
                {works.slice(0, WORK_PAGE_SIZE).map((w) => (
                  <div key={w.id}>
                    <button
                      title={w.state + " · " + w.title}
                      aria-label={w.title + "，" + w.state}
                      aria-current={workId === w.id ? "page" : undefined}
                      onClick={() => navigate(base + "/works/" + encodeURIComponent(w.id))}
                    >
                      <OverflowTitle text={w.title} />
                      {w.state !== "已完成" && <WorkStatusIcon work={w} />}
                      <small className={w.needsMe ? "attention" : undefined}>
                        {w.needsMe ? w.state : updatedLabel(w.updatedAt)}
                      </small>
                    </button>
                  </div>
                ))}
              </div>
            )}
            <button
              className={"nav" + (area === "works" && !workId ? " selected" : "")}
              aria-current={area === "works" && !workId ? "page" : undefined}
              aria-label="全部工作"
              title="全部工作"
              onClick={() => navigate(base + "/works")}
            >
              <WorkbenchIcon name="works" />
              {!compact && (
                <>全部工作{works && <small className="nav-count">{works.length}</small>}</>
              )}
            </button>
          </>
        ))}
      <div className="sidebar-footer">
        {canManageAgent(agent) && !managing && (
          <button
            className="nav workspace-settings"
            aria-label="工作台设置"
            title="工作台设置"
            onClick={() => navigate(base + "/settings/members")}
          >
            <WorkbenchIcon name="settings" />
            {!compact && "工作台设置"}
          </button>
        )}
        <div className="side-bottom">
          <DropdownMenu.Root>
            <DropdownMenu.Trigger
              className="menu-trigger account-picker"
              aria-label={"账号菜单，" + viewer.email}
              title={viewer.email}
            >
              <span className="user-avatar">{handle[0].toUpperCase()}</span>
              {!compact && (
                <>
                  <span className="account-name">{handle}</span>
                  <WorkbenchIcon name="accountMenu" />
                </>
              )}
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                className="menu identity-menu"
                align={compact ? "end" : "start"}
                side={compact ? "right" : "top"}
                sideOffset={6}
                collisionPadding={8}
              >
                <DropdownMenu.Label className="account-address">{viewer.email}</DropdownMenu.Label>
                <DropdownMenu.Separator className="menu-separator" />
                <DropdownMenu.Item onSelect={() => navigate("/account/agents")}>
                  <WorkbenchIcon name="agents" />
                  我的 agent
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={logout}>
                  <WorkbenchIcon name="signOut" />
                  退出登录
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      </div>
    </>
  );
}
