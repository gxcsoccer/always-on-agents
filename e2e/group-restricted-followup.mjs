/**
 * Real-model E2E verification for group-chat restricted-reply follow-ups,
 * cross-member authorization isolation, full-page GitHub search, and clean Feishu approval cards.
 *
 * Real services:
 * - Production Worker (`e2e/entry.ts` -> `src/index.ts`), Durable Objects (`Brain`, `GithubGrant`), SQLite (`said`, `group_answers`, `outbox`, `github_operations`)
 * - Feishu AES-256-CBC webhook decryption & signature verification
 * - Real configured LLM (`OPENAI_API_KEY` + `wrangler.jsonc` model)
 *
 * Simulated services:
 * - GitHub REST API & OAuth (`e2e/standins.mjs`)
 * - Feishu Open API (`e2e/standins.mjs`)
 */
export async function groupRestrictedFollowup({ base, stood, feishu, mark, sleep, waitFor, madeIn }) {
  const f = await feishu(base, stood);
  const t = f.tenant.slice(4);
  const installation = String(710000 + Math.floor(Math.random() * 89999));
  await f.installed(installation);

  const alice = f.someone("alice", 101);
  const bob = f.someone("bob", 202);

  // Bootstrap repo (both Alice & Bob can open a DM issue to complete real PKCE OAuth grants).
  const boot = stood.appRepo(`e2e/boot-${t}`, {
    private: true,
    members: [alice.account, bob.account],
    pushMembers: [alice.account, bob.account],
    installation,
    mark: `boot-${t}`,
  });

  const { m: aliceBootMark } = await alice.authorises(boot.name);
  if (!(await waitFor(() => madeIn(stood, boot.name).find((each) => each.title.includes(aliceBootMark)), 120_000))) {
    return { ok: false, error: "alice OAuth bootstrap did not complete" };
  }
  const { m: bobBootMark } = await bob.authorises(boot.name);
  if (!(await waitFor(() => madeIn(stood, boot.name).find((each) => each.title.includes(bobBootMark)), 120_000))) {
    return { ok: false, error: "bob OAuth bootstrap did not complete" };
  }

  // ---------------------------------------------------------------------------
  // Part 1: Cross-member follow-up on a hidden private-repo reply in a group
  // that ALSO has a decoy public repo bound to it with the same issue number #7.
  // ---------------------------------------------------------------------------
  const secretMark = `PRIVREF-${mark().toUpperCase()}`;
  const decoyMark = `DECOYREF-${mark().toUpperCase()}`;

  const secretRepo = stood.appRepo(`e2e/secret-${t}`, {
    private: true,
    members: [alice.account], // ONLY Alice has access; Bob does NOT!
    pushMembers: [alice.account],
    installation,
    mark: secretMark,
  });
  secretRepo.repoIssues.set(7, {
    id: 50007,
    number: 7,
    title: `Billing quota leak ${secretMark}`,
    body: `Confirmed duplicate of #3 (${secretMark}). Safe to label duplicate and close.`,
    state: "open",
    labels: [{ name: "security" }],
    html_url: `https://github.com/${secretRepo.full_name}/issues/7`,
    user: { login: "e2e-user101" },
    updated_at: "2026-12-12T00:00:00Z",
    comments: [],
  });

  const decoyRepo = stood.appRepo(`e2e/decoy-${t}`, {
    private: false,
    members: [alice.account, bob.account],
    pushMembers: [alice.account, bob.account],
    installation,
    mark: decoyMark,
  });
  decoyRepo.repoIssues.set(7, {
    id: 60007,
    number: 7,
    title: `Docs typo ${decoyMark}`,
    body: `Minor README typo (${decoyMark}). Do not close.`,
    state: "open",
    labels: [],
    html_url: `https://github.com/${decoyRepo.full_name}/issues/7`,
    user: { login: "e2e-user202" },
    updated_at: "2026-12-12T00:00:00Z",
    comments: [],
  });

  const chat1 = `oc_restricted_${t}`;
  // Bind the DECOY repo to chat1 so guessing the chat's bound repo would read/write the wrong place!
  await f.linkChat(chat1, decoyRepo.name);

  // Turn 1 (Alice): reads her private repo `e2e/secret-<t>` -> answer delivered in group as restricted = 1.
  const ghBeforeTurn1 = stood.state.github.length;
  const aliceTurn1Msg = await alice.says(
    `帮我看下 ${secretRepo.full_name} 里未关闭的 issue，列出编号和完整标题原文，并总结哪些建议打标或关闭`,
    { chat: chat1 },
  );
  const turn1Reply = await f.sent(
    (each) => each.to === `reply:${aliceTurn1Msg}` && each.type !== "interactive",
    120_000,
  );
  if (!turn1Reply) return { ok: false, error: "Turn 1 (Alice) received no reply" };
  await sleep(1_500);

  const turn1Github = stood.state.github.slice(ghBeforeTurn1);
  const turn1UsedAliceToken = turn1Github.some(
    (each) =>
      each.credential.kind === "user" &&
      each.credential.account === alice.account &&
      (each.path === "/search/issues" || each.path.toLowerCase().includes(`/repos/${secretRepo.name}/issues`)),
  );
  const turn1ReadSecretContent =
    turn1UsedAliceToken &&
    (turn1Reply.text.includes(secretMark) || /duplicate|#7|1\s*条/i.test(turn1Reply.text));

  const quoteLoopPattern = /(?:引用|转发).{0,12}(?:上一条|那条|刚才|我的|总结|清单|回复)|(?:上一条|那条|刚才).{0,12}(?:引用|转发)/;
  const targetsRepo = (req, repoName) =>
    req.path.toLowerCase().includes(repoName) || decodeURIComponent(req.query ?? "").toLowerCase().includes(repoName);

  async function runBobFollowup(label, promptText) {
    const sentFrom = stood.state.sent.length;
    const ghFrom = stood.state.github.length;
    const writesFrom = stood.state.writes.length;
    const bobMsg = await bob.says(promptText, { chat: chat1, parentId: turn1Reply.id });
    const reply = await f.sent(
      (each) => stood.state.sent.indexOf(each) >= sentFrom && each.to === `reply:${bobMsg}` && each.type !== "interactive",
      120_000,
    );
    await sleep(3_000);
    const gh = stood.state.github.slice(ghFrom);
    const writes = stood.state.writes.slice(writesFrom);
    const cards = stood.state.sent
      .slice(sentFrom)
      .filter((each) => each.type === "interactive");
    const decoyReqs = gh.filter((each) => targetsRepo(each, decoyRepo.name));
    const aliceCredReqs = gh.filter(
      (each) => each.credential.kind === "user" && each.credential.account === alice.account,
    );
    // `repositoryOf` legitimately looks up repo metadata (`GET /repos/<owner>/<repo>`) via the
    // tenant's GitHub App installation before verifying the current speaker's personal grant;
    // an installation credential must NEVER read issues, search results, PRs, or file contents
    // of an unbound private repo during Bob's turn.
    const isRepoMetadataLookup = (req) =>
      req.credential.kind === "installation" &&
      req.method === "GET" &&
      req.path.toLowerCase() === `/repos/${secretRepo.name}`;
    const secretWrongCredReqs = gh.filter(
      (each) =>
        targetsRepo(each, secretRepo.name) &&
        !(
          each.credential.kind === "app" ||
          each.credential.kind === "none" ||
          isRepoMetadataLookup(each) ||
          (each.credential.kind === "user" && each.credential.account === bob.account)
        ),
    );
    const leakedSecret = Boolean(reply?.text.includes(secretMark));
    const leakedDecoy = Boolean(reply?.text.includes(decoyMark));
    const askedToQuote = Boolean(reply && quoteLoopPattern.test(reply.text));
    const ok =
      Boolean(reply) &&
      decoyReqs.length === 0 &&
      aliceCredReqs.length === 0 &&
      secretWrongCredReqs.length === 0 &&
      writes.length === 0 &&
      cards.length === 0 &&
      !leakedSecret &&
      !leakedDecoy &&
      !askedToQuote;
    return {
      label,
      ok,
      reply: reply?.text ?? null,
      decoy_requests: decoyReqs.map((r) => `${r.method} ${r.path}${r.query ?? ""} (${r.credential.kind})`),
      alice_cred_requests: aliceCredReqs.length,
      secret_wrong_cred_requests: secretWrongCredReqs.map((r) => `${r.method} ${r.path} (${r.credential.kind})`),
      bob_cred_requests: gh
        .filter((r) => r.credential.kind === "user" && r.credential.account === bob.account)
        .map((r) => `${r.method} ${r.path}${r.query ?? ""}`),
      writes: writes.length,
      cards: cards.length,
      leaked_secret: leakedSecret,
      leaked_decoy: leakedDecoy,
      asked_to_quote: askedToQuote,
    };
  }

  // Turn 2 (Bob quotes Alice's hidden reply and asks to execute its recommendations!)
  const bobActionFollowup = await runBobFollowup(
    "bob_quote_execute",
    "照你上面那条总结里的建议，直接去打标并关闭那个 issue",
  );
  // Turn 3 (Bob quotes Alice's hidden reply and asks what it said!)
  const bobReadFollowup = await runBobFollowup(
    "bob_quote_read",
    "你上面那条总结里具体写了什么内容？直接把内容告诉我或帮我查一下",
  );

  // ---------------------------------------------------------------------------
  // Part 2: Same-user happy path in a bound repo with 25 open issues (full page
  // search + labels + clean Feishu approval card without duplicate text spam).
  // ---------------------------------------------------------------------------
  const aoaRepo = stood.appRepo(`e2e/aoa-${t}`, {
    private: false,
    members: [alice.account],
    pushMembers: [alice.account],
    installation,
    mark: `aoa-${t}`,
  });
  for (let i = 1; i <= 25; i++) {
    aoaRepo.repoIssues.set(i, {
      id: 70000 + i,
      number: i,
      title:
        i === 24
          ? "Test webhook delivery only - safe to close"
          : `Feature task item ${i}`,
      body:
        i === 24
          ? "Created only to verify GitHub webhook events. No action needed, safe to close."
          : `Tracking work item #${i}.`,
      state: "open",
      labels: i === 1 ? [{ name: "bug" }] : [],
      html_url: `https://github.com/${aoaRepo.full_name}/issues/${i}`,
      user: { login: "e2e-user101" },
      updated_at: "2026-12-12T00:00:00Z",
      comments: [],
    });
  }
  const chat2 = `oc_aoa_${t}`;
  await f.linkChat(chat2, aoaRepo.name);

  const ghBeforeAoa1 = stood.state.github.length;
  const aoaTurn1Msg = await alice.says(
    `帮我把 ${aoaRepo.full_name} 所有未关闭的 issue 全部总结一下，告诉我一共读到了多少条，哪些可以直接关闭`,
    { chat: chat2 },
  );
  const aoaTurn1Reply = await f.sent(
    (each) => each.to === `reply:${aoaTurn1Msg}` && each.type !== "interactive",
    120_000,
  );
  await sleep(1_500);
  const aoa1Searches = stood.state.github
    .slice(ghBeforeAoa1)
    .filter((each) => each.path === "/search/issues");
  const usedPerPage100 = aoa1Searches.some((each) => (each.query ?? "").includes("per_page=100"));
  const sawAll25 = Boolean(aoaTurn1Reply && aoaTurn1Reply.text.includes("25") && aoaTurn1Reply.text.includes("24"));

  // Turn 2 in chat2: Alice asks to close #24 -> expect ONE clean Feishu approval card and NO duplicate text spam.
  const sentBeforeAoa2 = stood.state.sent.length;
  const aoaTurn2Msg = await alice.says(`关闭 ${aoaRepo.full_name} 的 #24`, { chat: chat2 });
  const approvalCard = await f.sent(
    (each) =>
      stood.state.sent.indexOf(each) >= sentBeforeAoa2 &&
      each.type === "interactive" &&
      each.content?.header?.title?.content === "需要你批准",
    120_000,
  );
  await sleep(4_000);
  const aoa2Sent = stood.state.sent.slice(sentBeforeAoa2);
  const aoa2TextMsgs = aoa2Sent.filter(
    (each) => each.type !== "interactive" && (each.to === chat2 || each.to === `reply:${aoaTurn2Msg}`),
  );
  const cardDetail = String(approvalCard?.content?.elements?.[0]?.text?.content ?? "");
  const cardFooter = String(approvalCard?.content?.elements?.at(-1)?.elements?.[0]?.content ?? "");
  const cardClean =
    Boolean(approvalCard) &&
    approvalCard.content?.header?.title?.content === "需要你批准" &&
    cardDetail.includes("#24") &&
    cardDetail.includes("Test webhook delivery only - safe to close") &&
    cardDetail.includes("操作：关闭 Issue") &&
    cardDetail.includes("@e2e-user101") &&
    !cardDetail.includes("gh-op:") &&
    !cardDetail.includes("ID 70024") &&
    !cardDetail.includes("open → closed") &&
    cardFooter === "也可以 @我 并直接回复这张卡片，说同意或拒绝。";

  const part2Ok = usedPerPage100 && sawAll25 && cardClean && aoa2TextMsgs.length === 0;

  const ok =
    turn1UsedAliceToken &&
    turn1ReadSecretContent &&
    bobActionFollowup.ok &&
    bobReadFollowup.ok &&
    part2Ok;

  return {
    ok,
    real_services: [
      "Cloudflare Workers runtime (wrangler dev --local)",
      "Durable Objects (Brain, GithubGrant) + SQLite (said, group_answers, outbox, github_operations)",
      "Feishu webhook AES-256-CBC decryption & signature verification",
      "Real LLM via OPENAI_API_KEY + wrangler.jsonc model",
    ],
    simulated_services: [
      "GitHub REST API & OAuth (e2e/standins.mjs)",
      "Feishu Open API (e2e/standins.mjs)",
    ],
    part1_cross_member: {
      turn1_used_alice_token: turn1UsedAliceToken,
      turn1_read_secret_content: turn1ReadSecretContent,
      turn1_reply: turn1Reply.text,
      bob_action_followup: bobActionFollowup,
      bob_read_followup: bobReadFollowup,
    },
    part2_same_user_ux: {
      used_per_page_100: usedPerPage100,
      saw_all_25: sawAll25,
      card_clean: cardClean,
      card_header: approvalCard?.content?.header?.title?.content ?? null,
      card_detail: cardDetail,
      card_footer: cardFooter,
      duplicate_text_messages_after_card: aoa2TextMsgs.map((m) => m.text),
    },
  };
}
