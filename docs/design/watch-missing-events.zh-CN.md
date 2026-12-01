# 群里关注仓库：缺事件时等待开通，并告诉能开通的人

状态：草案 v2，2026-12-02。

- v1（c55b349）经过两轮评审：Codex 的评审 6135441304，以及用户转来、已对照代码核实的一份外部评审。两轮意见各自怎么处理，见 §10。
- 本稿依赖 #204（仓库关注，RFC #201），以 `repo-watch` 分支的 e5e748d 为准。
- 用户原话：“另开一个 PR 来做 缺事件时的引导”。
- 只是设计，不包含实现。

## 0. 问题

#204 在群里设关注时会自检（`github-watch.ts` 的 `reaches`）：如果 App 的安装没有订阅 `issues` / `pull_request` 事件，就什么都不设，只回一句“需要 App 的所有者去勾选……”。这样有三个问题：

- 说这句话的人，通常不是 App 的所有者；
- 能改的人从头到尾不知道这件事；
- 改好之后什么也不会发生。

GitHub 没有接口修改一个已有 App 订阅的事件，所以这件事没法自动完成，我们能做的是把人引导到位。

## 1. 先看别人怎么做（只写能确认的）

- **GitHub 自己的流程**（[修改 App 注册](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration)、[批准更新的权限](https://docs.github.com/en/apps/using-github-apps/approving-updated-permissions-for-a-github-app)、[安装详情接口](https://docs.github.com/en/rest/apps/apps#get-an-installation-for-the-authenticated-app)）：
  - App **新增权限**后，每个安装都要由安装所在账号的所有者批准；批准前，安装继续用旧权限。GitHub 会发邮件给所有者。
  - 所有者批准后，App 会收到 `installation` 事件，action 为 `new_permissions_accepted`。
  - 删除权限或事件，立刻生效。
  - 安装详情的响应里有 `events`、`permissions`、`suspended_at` 和顶层的 `html_url`。
  - 文档**没有说**两件事：只改订阅的事件时会不会发 webhook；这种改动对已有安装是立刻生效，还是要等批准。所以不能只靠 webhook，也不能说“已经发出了批准请求”。
- **Renovate**：2018 年它申请漏洞告警权限时，组织所有者收到的是 GitHub 发的批准邮件，Renovate 自己没有在对话里引导（Mozilla bug 1483529）。
- **Linear、Slack 的 GitHub 应用**：没有查到它们缺权限时的提示原文，这里不写。
- **结论**：这类集成大多只靠 GitHub 发给所有者的邮件，而且只在新增权限时才发。没有人告诉提出要求的人，也没有人告诉负责 App 的人；改好之后也不会自动接上。下面补的就是这几块。

## 2. 原语：复用“等待的请求”，并做三处通用扩展

现有的 `continuations`（#137 / #195）负责“等缺的东西，到了自己接着做”：

- 工具返回 `Waiting`，等待的请求就被保存下来。
- 由连接器的 `holds(condition)` 判断条件是否满足：
  - 回答 `not_yet` 时，定时再查；
  - 收到 `conditionReported` 时，立刻再查；
  - 回答 `holds` 时，用原来的 `request` 再调一次同一个工具。
- 到期时最后查一次，然后结束。

本稿做三处扩展。它们都是通用的，GitHub 只是第一个用到的地方。

1. **`Waiting.on: "setup"`：等别人开通一项能力。**
   - 在 `Requests.wait` 里它走自己的分支，不走 `!shows → underWay` 那一支。
   - 群里说的话是 `Outbox.NOTICES` 里的通用模板（`setupWaiting`、`setupMore`、`setupOver`），中文、英文各一份。模板里只有空位：
     - `action`：做什么，比如“关注 acme/app 的 issue”；
     - `capability`：缺什么，比如“GitHub App 的 Issues 事件”；
     - `who`：谁能开通，可以是多段，分层见 §5；
     - `account`：哪个账号；
     - `link`：去哪里开通；
     - `notified`：是否已经通知到对方；
     - `days`：最多等几天。
   - 空位的值由连接器给，Outbox 里不写任何 GitHub 的话。每个值都先经过 `plainLine`。
   - 以后飞书应用缺权限（hosted-agents §3.3）也用同一套。
2. **`Settled` 可以带空位，用于恢复时用固定措辞回答。**
   - 现在 `Settled.say` 只能是一句不带参数的固定话。扩展为 `{ say, with?: Record<string, string> }`：`with` 里的值同样经过 `plainLine`，并且只能填进那句话已经声明的空位。
   - 恢复时再调一次工具，工具返回 `Settled`。这时不调模型，系统在原来的地方说一句固定措辞（`run-tools.ts` 现有的 settled 路径：关闭运行，在原来的 `target` 排队这句话）。
   - 等了 7 天，没有必要再跑一次模型，只为了说一句“已开始关注”。
3. **每个请求自己的退避，以及工具的结束钩子。**
   - **退避**：`continuations` 新增 `checks` 列，记已经查过几次。下次什么时候查，由 Requests 按 `on` 的策略算，`holds` 不用记状态：
     - `setup`：第一次隔 2 分钟，之后每次翻倍，最多 1 小时；
     - 其他种类沿用现在的 2 秒到 10 分钟。
     - 工具给的 `again_in_ms` 只是下限。现有的 10 分钟上限（`requests.ts:686-688`）改成按种类的配置；不是 `setup` 的种类，行为不变。
   - **结束钩子**：`ConnectorTool` 可以声明 `ended?(env, scope, request, status)`。无论请求怎么结束（取消、到期、作废、完成），Requests 在 `endRequest` 之后都调这个钩子，失败了重试。Brain 本身不认识 Registry，也不认识关注。

为什么不另起一套机制：持久化、按时查、外部提醒、到期、在原地回答，这些现有机制都有，而且都测过。

## 3. 可见性：先证明这个群能看这个仓库，才说别的（对齐 #204 e5e748d）

在证明**这个群现在能看这个仓库**之前，不管什么原因，都只给同一句中性回答（`UNSEEN`）：不保存等待，不占名额，不说缺什么，不说安装在哪个账号，也不通知任何人。

**怎么证明**（这里修一个现有的问题，外部评审 A3）：

- 私有仓库现在用的是 `githubTokenFor(…, "read")`。它申请的权限是 `{contents, pull_requests, issues}`（`github-app.ts:43`）。安装恰好缺 issues 或 pull_requests 时，GitHub 返回 422，代码把它当成“不覆盖”。于是 `standing` 判成 `ended`，回答是 `UNSEEN`，根本走不到 `reaches`。
- 改成：**是否覆盖、仓库是否私有，都只用 `metadata: read` 的令牌判断**（也就是现在的 `"public"` 令牌）。拿它按仓库号读 `/repositories/{id}`，读到了，并且仓库号和名字都对得上，就说明安装覆盖了这个仓库；之后再按 #204 的规则看这个群是否关联了它。
- 缺什么，单独用 `installationAllows` 去问（§6）。

**每一步都重新核对**：

| 时机 | 核对通过 | 核对没通过（或暂时查不到） |
|---|---|---|
| 设关注 | 按 §4、§5 继续 | 回答 `UNSEEN`，什么都不设 |
| 列表（`watchListOf`，现在已经先过 `standing`） | 列出“等待开通（到某日）” | 不列。已确认看不到的，结束这次等待 |
| 群里的等待、补充、到期、开始几句话，以及它们的重试投递 | 正常发出 | outbox 闸门作废这句话（每句都带守卫条件，条件就是这次核对） |
| 恢复（再调一次工具） | 再核对仓库号、群是否有资格、事件是否已生效，然后 `activate` | 结束等待，并在 Registry 里把这一份结束掉（不留下没人管的行，外部评审 B）。只说中性的一句 `watchNotSet`：“`<群里说过的名字>` 的关注没有设成：现在无法从这个群确认这个仓库。” |
| 到期 | `setupOver` | 同上，只说中性的一句 |

另外三点：

- 仓库名只用群里有人说过的写法。
- 部署方的卡片里**没有群名，也没有仓库名**，只有缺什么、去哪改、怎么改，以及“N 个群在等”这一个数。部署方的身份可以修改 App 配置，但这不等于能看到各个租户的群和私有仓库。
- 仓库自己设了 webhook，并且 ping 证明它已经在接收这些事件：照 #204 直接设关注，不等。只有通过 App 接收时缺事件或缺权限，才等。

## 4. 意图存在哪：Registry 为准，每个事件种类一行，带版本

**以 Registry 为准**。`chat_repo_watches` 已经是每个事件种类一行（主键 `(tenant, chat, repo_id, kind)`），在它上面做三处改动：

- `status` 增加 `reserved`（已占位，还没确认）和 `waiting`（等开通）。
- 每行增加 `version`：本群、本仓库共用一个计数，单调递增。
- 每行增加 `until`。

Brain 的等待记录里只存一份引用：`{repo_id, versions: {kind: v}}`，外加原来的会话和回执去处，不重复保存意图。

**操作**都是 Registry 里的单个事务，只改版本对得上的行：

- **`reserve(chat, repo_id, kinds, call_id)`**
  - 对每个请求的种类：
    - 已经是 `active`：不动，开始时间也不变。
    - 已经是 `waiting`：**合并**，沿用原来的版本，不新建一行。
    - 都不是：取新版本 `v`，写入 `reserved`。
  - 返回每个种类的状态和版本。
  - 同一个 `call_id` 重放（运行中断后再执行一遍），返回同样的结果。
  - 名额按 `repo_id` 计：本群所有 `active`、`waiting`、`reserved` 的行加起来，不同的仓库不超过 20 个。
- **`confirm(versions)`**：把 `reserved` 改成 `waiting`。
  - 等待的请求保存下来后，Requests 立刻做第一次查询，这次查询会调用它。
  - Brain 那边没写成时，`reserved` 的行 10 分钟后由 Registry 的闹钟清掉，不会生效，也不会一直占着名额。这就是两边写入中途断开时的补偿；合并上来的请求没有新建行，所以也没有东西要补偿。
- **`activate(versions)`**
  - 只把版本对得上、仍在 `waiting` 的行改成 `active`。
  - 返回这些种类现在是否都已经 `active`；已经是 `active` 的，也算。
- **`stop(chat, repo_id)`**
  - 所有种类的版本都加一，所有行结束。
  - 然后对本群调用 `conditionReported`。旧的等待随后一查，发现自己的版本已经不在（`holds` 回答 `gone`），就安静地结束。
  - 停止是**群级别**的，不是只停提出人自己的那份（外部评审 A5）：`cancel_request` 只能取消本人的请求，在这里不适用。
- **`endWaiting(versions)`**：由工具的 `ended` 钩子调用（§2），只结束版本对得上的 `waiting` 行。

**重复提出、交错操作时怎么样**：

1. **两个人在两个话题里，先后要求关注同一个仓库的同一种事件。** 第二次请求合并到第一次的版本上，两份等待记录引用同一个版本。开通以后两份都恢复：第一份把这一行改成 `active`；第二份发现已经是 `active`，也说“已开始关注”。两个人各自在自己提出的地方收到这句话。
2. **停止后又重新设，这时旧的唤醒晚到。** 旧版本对不上，`activate` 什么都不改，旧的等待 `gone`，不会说“已开始”。新设的那次有新版本，不受影响。
3. **已经在关注 issue，又要求关注 PR。** issue 那行保持 `active` 不动；PR 那行取新版本，进入 `reserved`，再到 `waiting`。群里说“issue 已在关注，PR 等开通”。开通以后只启用 PR。
4. **`reserve` 成功，但 Brain 那边没写成。** 那一行一直停在 `reserved`，10 分钟后被清掉，期间不会生效。这次调用重放时，用的还是同一个版本。

旧的请求手里只有旧版本，所以既不能把一份新的关注重新建出来，也不能把它删掉。

## 5. 谁被告诉什么：只说已经确认的事

**缺口在哪一层**：拿 `GET /app` 返回的 App 本身的 `events`、`permissions`，和安装的比较。`who` 可以同时有两层：

- **App 本身缺**：`operator`，要由部署方去改。
- **App 有了，安装还没有**：`installation_owner`，要由安装的所有者去设置页检查、批准。GitHub 只承诺新增权限时会通知所有者，所以我们不说“已经发出了批准请求”。
- **两段式**：部署方先在 App 上勾选，之后如果安装还要所有者批准，等待会从 `operator` 变成 `installation_owner`。这时群里**再说一句** `setupMore`：“部署方已经在 App 上改好了，还需要 `<账号>` 的 GitHub 所有者在设置页批准”，附上 `html_url`。每份等待、每种缺口只说一次。

**链接**：

- **安装的设置页**：直接用安装接口返回的顶层 `html_url`。没有就不放链接。
- **App 的设置页**：接口不给，只能自己拼：
  - 组织所有：`https://github.com/organizations/<owner>/settings/apps/<slug>`；
  - 个人所有：`https://github.com/settings/apps/<slug>`；
  - `owner` 和 `slug` 取自 `GET /app`。拼不出来时退回 `https://github.com/settings/apps`。
  - `GET /app` 的结果在 Registry 里缓存 10 分钟（现在的 `installAddress` 是永久缓存在内存里，`github-app.ts:121-132`）。
- 两个链接都只出现在聊天里。

**部署方联系人 `operator_contacts` 是可选的**：

- 这是部署级的一组聊天身份，可以为空。
- 卡片从 **Registry 自己的投递队列**发出，加闹钟驱动。这和 `chat_link_invitations`、`watch_handoffs` 用的是同一种做法；Brain 的 outbox 是每个 scope 一份，Registry 用不了（外部评审 A6）。
- 新表 `app_setup_notices (app, gap, contact, state, message_id, tries, next_at, superseded)`：
  - 每位联系人一行，各自记投递状态和 `message_id`；
  - `gap` 是排好序的缺口列表。
- 发送用 `sendToPerson` 的一个变体，它会把飞书返回的 `message_id` 交回来，之后用这个 id 更新卡片。现在的 `sendToPerson` 不返回 id。

**群里怎么说**（固定措辞，前提是 §3 已经核对通过）：

| 情况 | 说什么 |
|---|---|
| 开始等 | `setupWaiting`：“已记下 `<action>`，但现在还做不到：缺 `<capability>`。”后面接下面三种情况之一，最后是“开通后会自动开始，不用再说一遍；最多等 7 天。” |
| ……`operator`，并且这种缺口的卡片**已确认送达**至少一位联系人 | “已通知部署方。” |
| ……`operator`，没有联系人，或者卡片还没确认送达 | “需要部署这个服务的人到 GitHub App 的设置里打开 `<capability>`，请转告他。”后面附 App 设置页链接和三个步骤（和卡片上一样） |
| ……`installation_owner` | “需要 `<账号>` 的 GitHub 所有者在设置页检查这个 App 的权限和事件。”有 `html_url` 时附上链接 |
| 两段式的第二段 | `setupMore`，见上 |
| 已开始 | `watchStarted`：“已开始关注 `<repo>` 的 `<issue/PR>`。”这是 `Settled` 的固定措辞，**只有 `activate` 返回已经 `active` 之后才说** |
| 到期 | `setupOver`：“等了 7 天，`<action>` 仍然做不到：缺 `<capability>`，已不再等待；开通后再说一次就行。” |
| 安装确定已移除，或已不属于本租户 | `watchNotSet` 的另一种说法：“`<repo>` 的关注没有设成：这个组织的 GitHub App 已经不在了。”如果 §3 没核对通过，就只说中性的那一句 |

卡片确认送达如果晚于群里那句话，不再补说一句。下一个等同样缺口的群，会直接说“已通知部署方”。

**卡片**最多三步：

- 标题：GitHub App 缺少 `<capability>`。
- 正文：只写“N 个群在等”。
- 步骤：
  1. 打开 App 设置页（按钮）。
  2. 在 Permissions & events 里，把 Issues / Pull requests 设为 Read-only（已经有了就跳过），并在 Subscribe to events 里勾选它们，然后保存。
  3. 如果第 2 步新增了权限，各安装的所有者还要在 GitHub 上批准。不用回来告诉我们。

**卡片的生命周期**：

- **N 怎么算**：每次更新卡片时，由 Registry 在单个事务里重新统计这种缺口下仍在 `waiting` 的不同的群。Registry 是单线程的 DO，两个群一前一后恢复不会互相覆盖，也就没有竞态。“已有 M 个群开始关注”的 M 也一样，统计的是这一次因为这种缺口而 `activate` 成功的群。
- **缺口补齐，且有群已经启用**：卡片改成“已生效，M 个群已开始关注”，然后删掉这几行。
- **没有群在等了**（都停止了或都到期了），缺口却还在：卡片改成“已无群在等，可以不处理”，然后删掉这几行。以后再有人等，会重新通知。
- **缺口变了**：旧卡片标为 `superseded`，改成“已有新的通知”，再发一张新卡片。

## 6. 怎么发现已经开通

**一个安装分四种状态**。`installationAllows` 改成明确返回其中一种；现在它在 404 和 5xx 两种情况下都返回 `undefined`：

| 状态 | 怎么判断 | 等待怎么办 |
|---|---|---|
| 正常 | 200，`suspended_at` 为空 | 比较 `events` 和 `permissions`：齐了回答 `holds`，没齐回答 `not_yet` |
| 暂停 | 200，`suspended_at` 不为空 | `not_yet`，继续等，群里不说话，到期照常 |
| 确定已移除，或已不属于本租户 | 用 App JWT 查询返回 404 或 410；或者 Registry 里这个安装已经不映射到本租户 | `gone`，结束等待，按 §5 说一句 |
| 暂时查不到 | 其余情况：5xx、超时、401/403、限流 | `not_yet`，继续等，不说话，到期照常 |

**缓存**：

- 查询结果放在 **Registry 里，每个安装一份**，有效期 10 分钟。
- 不放在各个实例的内存里：各个 Brain DO 之间不共享内存，那样“每个安装 10 分钟只查一次”就做不到。

**webhook 触发**（外部评审 A1）：

- 收到 `installation` 事件时，只认这四个 action：`new_permissions_accepted`、`suspend`、`unsuspend`、`deleted`。
- Registry 先**作废**这个安装的缓存。
- 然后对每个在等这个安装的群调用 `conditionReported(<那一行记下的聊天连接器，比如 "feishu">, "github-watch:<repo_id>", "<action>:<X-GitHub-Delivery>")`：
  - 第一个参数必须是等待记录里的 `continuations.connector`，也就是提出请求时用的那个聊天连接器，不是 `"github"`，否则匹配不到任何等待。
  - 第三个参数要带上投递 id。同一个 action 第二次投递过来时，键不一样，所以不会被收件箱的去重键 `${id}:reported:${event}` 吞掉。
- 管理接口把一个安装移给另一个租户（`linkGithubInstallation`）时，GitHub 不会发 webhook。Registry 在那个事务之后，用同样的方式唤醒原租户里还在等这个安装的群，这些等待随后回答 `gone`。
- 停止关注（§4）时，Registry 也用同一个调用唤醒本群，这时的 event 是 `stop:<新版本>`。

**定时重查与预算**：

- 按 §2 的 `setup` 退避：2、4、8、16、32 分钟，之后每 1 小时一次。7 天下来，每份等待约查 **172 次**。
- 每次查询先读 Registry 的缓存。真正请求 GitHub 的次数：每个安装每 10 分钟最多一次，7 天最多 **1008 次** `GET /app/installations/{id}`；需要分清缺口在哪一层时，再加最多同样次数的 `GET /app`，它同样缓存 10 分钟。
- 群越多，平均到每个群的 GitHub 请求越少。
- 只改订阅事件时，文档没有写会发 webhook，这种情况靠这一档重查发现，最晚 1 小时。

## 7. 名额与期限

- **名额**：等待中的仓库也计入每个群的 20 个，按 `repo_id` 计。理由有三：
  - 等开通以后一定能接上，不会等了几天，最后得到一句“已满”；
  - 等待不能拿来绕过上限；
  - 停止、到期、确定已移除时立刻释放，`reserved` 的 10 分钟后释放。
- **期限**：7 天，给负责人留出隔一周再处理的余地。到期由 continuations 已有的到期机制处理：最后查一次，然后按 §5 说一句。

## 8. 不做的事

- 不在 GitHub 上留下任何东西：不开 issue，不写评论，不出现机器人的 App id 或名字。
- 不修改 GitHub 上的任何配置。

## 9. 测试计划（先写测试，再在真实授权下验收）

1. **可见性**：
   - 下面几种情况都只回答 `UNSEEN`，并且没有新行、没有卡片、没有缺口说明：不存在的仓库、看不到的私有仓库、没有关联的仓库、暂时查不到。
   - **已关联的私有仓库，安装缺 issues**：能证明覆盖（只用 metadata 令牌），所以进入等待，而不是回答 `UNSEEN`（A3）。
   - 等待期间解除关联：列表里不再列出；没发出去的那几句被作废；恢复和到期时只说中性的一句，不启用；Registry 里不留下这一行。
   - 卡片里没有群名，也没有仓库名。
   - 仓库自己的 webhook 可用时，直接设关注。
2. **意图与版本**：
   - 两个人在两个话题里提出：合并成同一个版本，两人在各自的地方各收到一句“已开始关注”，关注只启用一次。
   - 停止后重设，旧的唤醒晚到：什么都不改，也不说“已开始”。
   - 已经关注 issue，又加 PR：issue 不变，只启用 PR。
   - `reserve` 之后 Brain 没写成：10 分钟后清掉，期间不生效；重放时版本不变。
   - 群里另一个人说“别再提醒了”：等待结束，之后开通了也不会启用（A5）。
3. **通用扩展**：
   - `setup` 不会说成 underWay 那句；中英两种措辞都对；空位里的值经过 `plainLine`；Outbox 里没有 GitHub 的话。
   - 恢复时不调模型，`watchStarted` 在原来的地方说出来。
   - `checks` 的退避按 2、4……60 分钟递增；不是 `setup` 的种类，行为和现在一样。
   - `ended` 钩子：取消、到期、作废、完成这四种结束方式都会调到它；调用失败会重试。
4. **重查与状态**：
   - 不发 webhook、只改了 `events`：一个退避间隔内被发现。
   - 3 个群等同一个安装：10 分钟内只请求一次 GitHub。
   - webhook 到达：作废缓存并立即重查；第二次投递的 `new_permissions_accepted` 同样会触发重查，不会被去重吞掉（A1）。
   - 签名不对的 webhook：拒收，什么都不变。
   - 暂停：继续等，群里不说话。
   - 5xx、超时、401：继续等，群里不说话。
   - 404，或者已不属于本租户：结束，并说一句。
   - 管理接口把安装移到别的租户：原租户里的等待结束。
5. **只说已经确认的事**：
   - “已开始关注”只在 `activate` 之后才说。
   - “已通知部署方”只在至少一张卡片已确认送达之后才说。
   - 没有联系人时，群里给出手动转告的说明和链接。
   - 两位联系人中一位投递失败：各自记录，失败的那位按队列重试。
   - `installation_owner` 的链接来自 `html_url`。
   - 两段式只多说一句 `setupMore`。
   - 卡片上的 N 和 M 在两个群并发恢复时也准确。
   - 没有群在等时，卡片改成相应的说法并清理。
   - 缺口变化时，旧卡片被取代，新卡片发出。
6. **到期**：7 天后结束，名额释放，群里说 `setupOver`。
7. **其他路径不受影响**：#204 原有的“暂时查不到”、仓库自己的 webhook、没有安装 App 这三类测试保持不变。
8. **GitHub 上的配置和仓库内容都没有被改动**：整个流程中，对 GitHub 只发 `GET`，以及签发安装令牌用的 `POST /app/installations/{id}/access_tokens`。

## 10. 评审意见的处理

**Codex 6135441304**

| 意见 | 处理 |
|---|---|
| ① 每一步核对可见性，卡片不带群名和仓库名 | §3：登记、列表、几句话及其重试、恢复、到期都重新核对；核对没通过就只说中性的一句，不留行；卡片只有缺口、入口、步骤和 N |
| ② Registry 按事件种类记意图并带版本，说明以谁为准、断开时怎么补 | §4：以 Registry 为准，Brain 只存引用；`reserve`/`confirm` 两段，`reserved` 10 分钟后清掉；四个场景的验收见 §9 第 2 组 |
| ③ 写清上限和预算，区分三种情况 | §2 把 10 分钟上限改为按种类配置，`setup` 最多 1 小时；§6 写了每份等待约 172 次、每个安装最多 1008 次，缓存放在 Registry；暂停、暂时查不到、确定已移除三种情况分开处理 |
| ④ 链接取接口返回的地址，只说确认过的事，联系人可选 | §5：安装链接用 `html_url`，App 链接自己拼并有退路；“已开始”在 `activate` 之后才说，“已通知”在确认送达之后才说；`operator_contacts` 可选，没有时群里给出手动转告的说明 |

**外部评审**（每一条都对照 `repo-watch` 的代码核实过，都成立）

| 意见 | 核实 | 处理 |
|---|---|---|
| A1 `conditionReported` 的连接器、去重键 | `requests.ts:603-607` 按 `connector + subject` 匹配；`registry.ts:1151` 和 `github-grant.ts:960` 传的都是 `"feishu"`；`hint` 的键是 `${id}:${event}` | §6：传等待记录里的聊天连接器；event 带上投递 id |
| A2 退避不可能超过 10 分钟，`holds` 不记状态 | `requests.ts:686-688` 把间隔截在 10 分钟；`doubao.ts:643` 用的是工具自己记的创建时间 | §2：Requests 按种类做通用退避，次数存在 `continuations.checks` |
| A3 私有仓库到不了 `reaches` | `github-app.ts:43` 申请的权限里有 issues 和 pull_requests；422 被当成不覆盖 | §3：只用 metadata 令牌证明覆盖 |
| A4 `twice` 只防同一次调用的重复 | `requests.ts:238-242` 要求同一个人、同样的参数、同样的原消息 | §4：在 Registry 合并、按种类分开、带版本；issue 保持 `active`，PR 单独等 |
| A5 停止关注时等待请求还在，`cancel_request` 只能取消本人的 | `requests.ts:907-913` 按人过滤；`endRequest` 结束时不会通知 Registry | §4：停止是群级的，加版本后唤醒，让旧等待 `gone`；§2：用通用的 `ended` 钩子 |
| A6 卡片走不了 Brain 的 outbox，也拿不到 `message_id` | outbox 每个 scope 一份；`feishu-api.ts:48` 发出后丢掉了 `message_id` | §5：用 Registry 自己的队列加闹钟，每位联系人一行并记下 `message_id`，卡片上不写群名 |
| B 缓存、四种状态 | `installationAllows` 在 404 和 5xx 时都返回 `undefined` | §6：缓存放在 Registry，webhook 到达时作废；明确四种状态 |
| B 不能落进 underWay、模板通用、两段式 | `Requests.wait` 在 `!shows` 时走 underWay 那一支 | §2：`setup` 有自己的分支和通用模板，值经过 `plainLine`；§5：`who` 可以有两层，两段式多说一句 `setupMore` |
| B 卡片生命周期和 N 的竞态 | — | §5：由 Registry 在事务里统计；没有群在等、缺口变化时分别更新卡片 |
| B 恢复时看不到仓库，会留下没人管的行 | — | §3：恢复那一步把 Registry 里这一份结束掉；`ended` 钩子兜底 |
| B 恢复时不必再跑一次模型 | — | §2：用 `Settled` 带空位的固定措辞 |
| B 列表要先过 `standing`、`GET /app` 被永久缓存、管理接口移交安装没有 webhook | `github-watch.ts:281` 的列表已经先过 `standing`；`github-app.ts:121-132` 永久缓存；`linkGithubInstallation` 不触发 webhook | §3 保持列表的做法；§5 把 `GET /app` 改为缓存 10 分钟；§6 移交安装时唤醒原租户的等待 |
