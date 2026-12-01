# 群里关注仓库：缺事件时等待开通，并告诉能开通的人

状态：草案 v1，2026-12-02。待 Codex 评审。依赖 #204（仓库关注，RFC #201），基于 `repo-watch` 分支 978401e。用户原话：“另开一个 PR 来做 缺事件时的引导”。

## 0. 问题

#204 在群里设关注时会自检（`src/connectors/github-watch.ts` 的 `reaches`）：GitHub App 的安装没订阅 `issues` / `pull_request` 事件，就什么都不设，回一句“需要 App 的所有者去勾选……”。问题有三个：

1. 在群里说这句话的人，通常不是 App 的所有者；
2. 真正能改的人从头到尾不知道；
3. 改好之后什么也不会发生，群里还得再说一遍。

GitHub 没有接口能修改一个已有 App 订阅的事件，所以这件事没法自动化，我们能做的就是把人引导到位。

## 1. 先看别人怎么做（能确认的才写）

- **GitHub 自己的流程**（文档确认）：
  - App 增加权限后，每个安装都要由安装所在账号的所有者批准，批准前继续用旧权限。GitHub 会发邮件给组织所有者或用户。
  - 批准时，App 会收到 `installation` 事件，action 为 `new_permissions_accepted`。
  - 删除权限或事件会立刻生效。
  - 文档**没有说**：只改订阅的事件、不改权限时，会不会有 webhook。所以我们不能只靠 webhook，见 §5。
- **Renovate**：2018 年 Renovate 申请漏洞告警权限时，组织所有者收到的是 GitHub 的批准邮件，Renovate 自己没有在对话里引导（Mozilla bug 1483529）。
- **Linear、Slack 的 GitHub 应用**：没有查到它们缺权限时的提示原文，这里不写。
- **结论**：这类集成大多依赖 GitHub 的邮件，只告诉组织所有者，而且只在权限变化时发。“在群里提问的人”和“负责这个 App 的人”都没人告诉，改好之后也不会自动接上。下面就补这几块。

## 2. 用哪个原语：复用“等待的请求”，加一种等待对象 `setup`

现有的“工作等缺的东西，到了自己接着做”的机制（#137 / #195 的 waiting requests，即 `continuations`）正好合用：

- **形式**：工具返回 `Waiting`，带上 `condition`、`until` 和 `request`。Brain 把它记成一条等待中的请求。
- **检查**：每次检查都由连接器的 `holds(condition)` 回答。
  - 回答 `not_yet`（可以带 `again_in_ms`）时，按时间再检查；
  - 收到 `conditionReported(connector, subject)` 时，立刻再检查；
  - 回答 `holds` 时，用原来的 `request` 再调一次同一个工具，这次运行的回答就发回原来的地方。
- **到期**：到期时最后检查一次，还不满足就结束，并告诉对方。

需要的改动是通用的，不只给 GitHub 用：

- **`Waiting.on` 增加 `"setup"`**，意思是“在等别人开通一项能力”。
  - 现有的取值有 `authorisation`、`confirmation`、`reply`、`link`。`setup` 和它们一样，在群里说的话是系统的固定措辞，不是模型写的。
  - 不同的是：它带一个结构化的 `setup` 字段，固定措辞按字段填空，模型不会写进任何一个字：
    - `missing`：缺哪些事件或权限；
    - `who`：谁能开通，取 `"operator"`（服务的运营方）或 `"installation_owner"`（安装所在账号的所有者）；
    - `account`：账号名，只在后者时有。
  - 飞书应用缺权限（hosted-agents §3.3“用到时再加”）以后也能用同一个 `setup`。
- **没有要本人做的事，所以没有 `interaction`**。在群里说的是 `setup` 的固定措辞，不是“已经交出去处理了”（`underWay`）。
- **不用 continuations 的理由**：一条也没有。它已经具备持久化、按时间检查、外部提醒、到期结束、在原地说结果这几样，而且每一样都测过。另起一套状态机只会多出第二种“等待”。

这次关注的条件写作 `github|events|<installation>|issues,pull_request`，由 `holds` 回答：
- 调 `installationAllows`（`GET /app/installations/{id}`）。安装的 `events` 和 `permissions` 都满足时，回答 `holds`。
- 不满足时回答 `not_yet`，带上 `again_in_ms`，间隔见 §5。
- 安装已删除或已不属于这个租户时，回答 `gone`。
- `subject` 是 `github-installation:<installation>`，供 webhook 提醒用。

## 3. 状态

“设关注”只有两个结果：设好了，或者在等。后者对群来说就是“等待事件开通”。

```
            reaches()==ok                      holds
请求 ──────────────────────▶ 关注中 ◀───────────────────── 等待事件开通
  │                                                         │  │
  │ 缺事件，且能说清谁能开通                                │  │ 群里说“别再提醒了”/ 停止 → 结束（取消等待，释放名额）
  └──────────────────────────────────────────────────────────┘  │ 到期（7 天）仍不满足 → 结束（群里说一句，见 §4）
                                                                 │ 安装被删或不再属于本租户 → 结束（同上，措辞不同）
```

- **哪些情况会等**：
  - 只有 App 那条路的缺口才等：安装覆盖了这个仓库，但缺事件或缺读这类对象的权限。
  - 拿不准的情况维持现状：GitHub 一时答不上来，回答“请稍后再试”。
  - 仓库自己设的 webhook 缺事件，也维持现状：直接告诉群“仓库管理员去勾选”。这种情况没有安装可以查，我们也找不到仓库管理员是谁。
  - 根本没装 App，同样维持现状。
- **记录分两处**，各管一件事：
  - **Brain**：一条 `continuations`，管对话里的生命周期（等待、继续、在哪里说、到期）。
  - **Registry**：`chat_repo_watches` 里的一行，状态是 `waiting`（新状态），记着 `installation` 和 `until`。它有三个用途：
    - 占名额（§6）；
    - 收到 webhook 时找到在等这个安装的群（§5）；
    - 列表里显示“等待事件开通”。
- **两边如何一致**：
  - 两处由同一个工具调用写入：先写 Registry 那行，再返回 `Waiting`。
  - 工具重新执行、设好关注时，把那行改成 `active`。
  - 等待结束（取消、到期、安装没了）时，删掉那行，由 Brain 调 Registry 的 `endWaitingWatch(chat, repo_id)`。
  - Registry 的闹钟也会清掉过了 `until` 加 1 天还在的行，兜住 Brain 没通知到的情况。
- **只算一份**：同一个群对同一个仓库只有一份等待。再说一次“关注”，就是同一份等待：靠现有的 `twice` 判断和 Registry 的主键保证。

## 4. 谁被告诉什么

| 对象 | 何时 | 在哪 | 内容（固定措辞，填空） |
|---|---|---|---|
| 群里提出的人和群 | 设关注时缺事件 | 群里，回复原消息 | “已记下关注 `<repo>`。现在还收不到它的新 issue / PR：GitHub App 还没开通 `<Issues / Pull requests>` 事件。能开通的是 `<服务的运营方 / <account> 的 GitHub 所有者>`，我已经通知了（或：已在 GitHub 上发出批准请求）。开通后会自动开始，不用再说一遍。最多等 7 天。” |
| App 负责人（`who = operator`） | 每个 App 的每一种缺口一次 | 私聊卡片 | 见下 |
| 安装所有者（`who = installation_owner`） | GitHub 自己发批准邮件 | GitHub | 我们不在 GitHub 上写任何东西。群里那句告诉大家，要谁去批准、在哪批准（安装设置页的链接） |
| 群 | 开通后 | 群里 | “已开始关注 `<repo>`”。这是工具重新执行后那次运行的回答，和平时设好关注时说的一样 |
| 群 | 到期或安装没了 | 群里 | “等了 7 天，`<repo>` 的事件仍未开通，已不再等待。开通后再说一次‘关注’就行。”（安装没了时换成相应的说法） |
| App 负责人 | 开通后 | 私聊，更新原卡片 | 卡片改成“已开通，`N` 个群已开始关注” |

**怎么判断缺口在哪一层**：
- 先比较 `GET /app` 返回的 App 本身的 `events` 和 `permissions`：
  - App 本身就没订阅或没这个权限，`who = operator`，要 App 的负责人去勾选；
  - App 有，但安装没有，说明是新权限在等安装所有者批准，`who = installation_owner`，同时附上安装设置页的链接。
- 两层都缺时，两边都说。

**App 负责人是谁**：
- 所有租户共用一个 GitHub App（hosted-agents §5），所以它的负责人是部署方：
  - 我们托管时是我们的运营方；
  - 团队自己部署时是部署它的管理员。
- 这些人记在部署级设置 `operator_contacts` 里：一组聊天身份（连接器、`app_id`、`open_id`），部署时登记一次，走现有的 admin 路由。它不属于某个租户的设置，也不要求群里任何人做什么。
- 没登记时，群里那句的说法换成“服务的运营方还没有登记联系方式，请转告部署这个服务的人”，事件记进日志。这种情况不算“已通知”。

**私聊卡片**最多三步，只在聊天里出现，GitHub 上不写任何东西：
- 标题：GitHub App 缺少事件：`Issues`、`Pull requests`。
- 正文：哪些群在等（只写群名和数量，不写仓库内容）。
- 步骤：
  1. 打开 App 设置页（直达链接，见下）。
  2. 在 Permissions 里把 Issues / Pull requests 设为 Read-only（已有就跳过）；在 Subscribe to events 里勾选 Issues / Pull requests；保存。
  3. 如果第 2 步改了权限，各安装的所有者会收到 GitHub 的批准邮件，批准后就会生效。不用回来告诉我们，我们会自己发现。
- 按钮：打开设置页。
- **直达链接**：从 `GET /app` 返回的 `owner.type`、`owner.login`、`slug` 拼出来：
  - 组织所有：`https://github.com/organizations/<owner>/settings/apps/<slug>/permissions`；
  - 个人所有：`https://github.com/settings/apps/<slug>/permissions`。
  - 这个格式 GitHub 文档没有写，是现在页面的实际地址。拼不出来时，退回 `https://github.com/settings/apps`，加一句“找到这个 App → Permissions & events”。
  - 安装设置页同理：组织是 `https://github.com/organizations/<org>/settings/installations/<id>`，个人是 `https://github.com/settings/installations/<id>`。
- **一个 App、一种缺口只发一次**：
  - Registry 新表 `app_setup_notices (app, missing, notified_at, card)`，主键是 `(app, missing)`，`missing` 是排好序的事件和权限列表。
  - 不管多少个群在等，都只发一次。之后再有群等同一个缺口，只更新原卡片上的群数，不再发新卡片。
  - 缺口变了（多缺或少缺一项），算一种新的缺口。
  - 开通后，把卡片改成“已开通”，并删掉这行，以后再缺时会重新通知。
- 卡片经现有的 outbox 发送，失败后的重试、确定没送到的处理都和别的消息一样。

## 5. 怎么发现已经开通

两路并用，以重新查询的结果为准：

1. **webhook（加速）**：
   - 收到 `installation` 的 `new_permissions_accepted` 时，Registry 找出在等这个安装的群，对每个群的 Brain 调 `conditionReported("github", "github-installation:<id>")`。各条等待随后立刻用 `holds` 再查一次，不直接相信 webhook 的内容。
   - 收到同一安装的 `deleted`、`suspend`、`unsuspend` 时也这样做。
2. **定时重查（兜底）**：只改事件、不改权限时，GitHub 文档没写会发什么 webhook。所以每条等待都有自己的 `not_yet` 间隔：
   - 起始 5 分钟，每次翻倍，最多 1 小时；
   - 7 天里最多查 7 × 24 + 10 次左右。
   - `installationAllows` 按安装缓存 60 秒，同一个安装下有多少个群在等，都只算一次查询。

## 6. 名额：等待中的关注算进每群 20 个

算进去，理由：

- **不出意外**：如果不算，群在等的时候可以再设满 20 个；等开通了，自动继续时却被“已满”拒掉。等了几天，最后收到的是失败。算进去等于先占住位子，开通后一定能接上。
- **防堆积**：20 个的上限本来就是防一个群无限扩张，而等待中的关注本身也在占资源（定时查询、Registry 里的行）。不算的话，“等待”就成了绕过上限的办法。
- **释放得及时**：取消、到期、安装没了，都会立刻删掉那一行，名额随即释放，不会长期占着。
- **看得见**：列表里显示“等待事件开通（到 `<日期>`）”，群里随时可以停掉。

## 7. 期限

- 7 天：让负责人隔周还有机会处理，又不会让群一直挂着一个等待。
- 到期时由 continuations 现有的 deadline 最后查一次；仍未开通就结束，按 §4 的措辞在群里说。

## 8. 不做的事

- 不在 GitHub 上留任何东西：不开 issue，不写评论，不写机器人的 App id 或名字。
- 不替任何人改 App 设置（做不到）。
- 仓库自己的 webhook 那条路不等，原因见 §3。

## 9. 测试计划（先写测试）

以下用例写在 `test/github-watch.test.ts`、`test/requests.test.ts`、`test/registry.test.ts` 和 Brain 端到端测试里。

1. **缺事件就等**：
   - 安装缺 `issues`，App 本身订阅了。设关注后结果是 `Waiting(on: "setup", who: "installation_owner")`，群里收到固定措辞，里面有安装设置页链接。
   - Registry 有一行 `waiting`，算进 20 个名额。
2. **App 本身缺**：
   - 结果是 `who: "operator"`。登记过的运营方收到一张私聊卡片，里面有直达链接，步骤不超过 3 步。
   - 另一个群再等同一缺口，不发第二张卡，只把原卡片上的群数更新为 2。
   - 缺口变了，发新卡。
3. **没登记运营方**：群里说“请转告部署这个服务的人”，不发卡片，记日志。
4. **webhook 唤醒**：
   - 收到 `new_permissions_accepted` 后，相关群的等待立刻重查。重查结果为满足时，关注设好、行改成 `active`，群里收到“已开始关注”，卡片改成已开通。
   - webhook 来了但重查结果仍不满足：继续等。
   - 签名不对的 webhook：拒收，什么都不变。
5. **定时重查**：
   - 不发 webhook，只改安装的 `events`：在下一次检查时被发现，并自动接上。
   - 检查间隔 5 分钟、10 分钟……最多 1 小时。
   - 同一安装下 3 个群在等，60 秒内只查询一次。
6. **到期**：到 7 天仍不满足，等待结束、那行被删、名额释放，群里收到到期的措辞。
7. **停止**：等待中说“别再提醒了”：等待取消、行被删，之后再开通也不会自己开始。
8. **安装没了**：等待中安装被删，或不再属于这个租户：结束，群里说明，不设关注。
9. **只算一份**：同一个群对同一仓库说两次“关注”，只有一份等待、一行记录。
10. **名额**：已有 19 个关注加 1 个等待，再关注一个时返回“已满”。等待到期后可以再设。
11. **不受影响的路径**：拿不准、仓库自己的 webhook、没装 App，三种情况的行为和 #204 一样（原有测试保持不变）。
12. **GitHub 上不写东西**：整个流程中，对 GitHub 只有 GET 请求。
