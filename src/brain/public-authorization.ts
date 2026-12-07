import type { Env } from "../env";
import type { Target } from "../events";
import { publicAuthEnabled, publicAuthWords as words } from "../public-authorization";

import { feishuPublicNames } from "../connectors/feishu-api";
import type { BrainStore, InboxRow } from "./store";
import type { Continuation, RequestsHost } from "./requests";

type InstallResult = "installed" | "another" | "revoked" | "installed_then_revoked" | "obsolete";

export interface PublicAuthProvider {
  accepts(wait: Continuation): boolean;
  configured(env: Env): boolean;
  link(env: Env, brain: string, entry: string): Promise<string>;
  visit(
    env: Env,
    wait: Continuation,
    entry: string,
    who: { tenant: string; chat_app_id: string; tenant_key: string; open_id: string },
    labels: { person: string; chat: string },
  ): Promise<string | undefined>;
  credential(
    env: Env,
    owner: string,
  ): {
    matchPublic(entry: string, generation: number, code: string, event: string): Promise<{ nonce: string; until: number } | undefined>;
    installPublic(entry: string, nonce: string, generation: number, event: string, claim: string): Promise<InstallResult>;
    publicGeneration(generation: number): Promise<boolean>;
    closePublic(entry: string): Promise<void>;
  };
}

export interface CodeReply {
  tenant: string;
  app: string;
  org: string;
  person: string;
  chat: string;
  session: string;
  parent: string;
  root?: string;
  event: string;
  code: string;
}

interface Card extends Continuation {
  entry: string;
  app: string;
  org: string;
  person: string;
  session: string;
  cardInteraction: string;
  receipt: string | null;
  url: string | null;
  errors: number;
  claim: string | null;
  attempt: string | null;
  matched: string | null;
  cancel_after: number;
  installed: number;
}

const cards = `SELECT c.*, p.interaction AS cardInteraction, p.entry, p.app, p.org, p.receipt, p.url, p.errors, p.claim, p.attempt,
  p.matched, p.cancel_after, p.installed, s.session_key AS session
  FROM public_auth_cards p JOIN continuations c ON c.id=p.request
  JOIN sessions s ON s.id=c.session_id`;

export class PublicAuthorization {
  constructor(
    private store: BrainStore,
    private host: RequestsHost,
    private provider: PublicAuthProvider,
  ) {}

  /** Called only for the unambiguous original message of a still-waiting private invitation. */
  offer(wait: Continuation, basis: InboxRow[]): boolean {
    const env = this.host.env;
    if (!publicAuthEnabled(env) || !this.provider.configured(env) || !wait.person || wait.until <= Date.now() || wait.direct !== 1) return false;
    const scope = this.store.scope(),
      target = JSON.parse(wait.target) as Target;
    if (
      scope.kind !== "chat" ||
      target.connector !== "feishu" ||
      target.address.chat_id !== scope.id ||
      !target.address.message_id ||
      target.address.visible_to ||
      target.address.open_id
    )
      return false;
    if (!this.provider.accepts(wait)) return false;
    const anchor = this.store.rows(
      "SELECT 1 FROM inbox WHERE source='feishu' AND source_id=? AND reply_to=? AND kind='message' AND status IN ('claimed','done') AND json_extract(principal,'$.kind')='human' AND json_extract(principal,'$.id')=? AND json_extract(data,'$.group')=1 AND json_type(data,'$.card') IS NULL AND json_type(data,'$.routed_from') IS NULL AND json_type(data,'$.reply_only') IS NULL AND json_type(data,'$.question') IS NULL",
      target.address.message_id,
      wait.target,
      wait.person,
    );
    if (!anchor.length) return false;
    const origins = basis.map((event) => JSON.parse(event.data ?? "{}").origin ?? {});
    const org = origins[0]?.tenant_key,
      app = target.address.app_id;
    if (!org || !app || !origins.length || origins.some((o) => o.app_id !== app || o.tenant_key !== org)) return false;
    const original = "invite:" + wait.interaction;
    const events = JSON.parse(wait.events);
    const direct = JSON.stringify({ connector: "feishu", address: { app_id: app, open_id: wait.person } });
    const hops = events.directly
      ? [
          [original, events.here],
          [original + ":direct", direct],
        ]
      : [[original, direct]];
    if (
      hops.some(
        ([id, to]) =>
          !to ||
          !this.store.rows("SELECT 1 FROM outbox WHERE idem=? AND target=? AND status='dead' AND uncertain=0 AND public_refusal IS NOT NULL", id, to).length,
      )
    )
      return false;
    const entry = crypto.randomUUID();
    const created = this.store.rows(
      "INSERT OR IGNORE INTO public_auth_cards(entry,request,interaction,owner,person,app,org) VALUES(?,?,?,?,?,?,?) RETURNING entry",
      entry,
      wait.id,
      wait.interaction,
      wait.subject,
      wait.person,
      app,
      org,
    );
    if (created.length)
      this.host.enqueueMessage("public-auth:" + entry, wait.session_id, null, "需要先授权 GitHub，我才能继续。", undefined, undefined, { target: wait.target });
    return true;
  }

  generationStands(wait: Continuation) {
    return this.provider.credential(this.host.env, wait.subject).publicGeneration(wait.generation);
  }

  private card(entry: string) {
    return this.store.rows<Card>(cards + " WHERE p.entry=?", entry)[0];
  }
  private active(card?: Card): boolean {
    return (
      !!card &&
      card.interaction === card.cardInteraction &&
      publicAuthEnabled(this.host.env) &&
      card.status === "waiting" &&
      card.until > Date.now() &&
      card.errors < 5 &&
      !card.claim
    );
  }

  async delivery(entry: string, target: Target) {
    const card = this.card(entry);
    if (!this.active(card) || card.receipt || card.target !== JSON.stringify(target)) return;
    if (card.url) return { asker: card.person, url: card.url };
    const link = await this.provider.link(this.host.env, this.store.scopeName(), entry);
    if (!this.active(this.card(entry))) return;
    const [saved] = this.store.rows<{ url: string }>(
      "UPDATE public_auth_cards SET url=COALESCE(url,?) WHERE entry=? AND receipt IS NULL RETURNING url",
      link,
      entry,
    );
    if (saved) return { asker: card.person, url: saved.url };
  }

  isOpen(entry: string) {
    const card = this.card(entry);
    return !!card?.receipt && this.active(card);
  }

  async open(entry: string) {
    const card = this.card(entry),
      scope = this.store.scope();
    if (!this.active(card) || !card.receipt || scope.kind !== "chat") return;
    const who = { tenant: scope.tenant, chat_app_id: card.app, tenant_key: card.org, open_id: card.person };
    const names = await feishuPublicNames(this.host.env, card.app, scope.id, card.org, card.person);
    if (!names || !this.active(this.card(entry))) return;
    return this.provider.visit(this.host.env, card, entry, who, names);
  }

  private notice(card: Card, key: string, text: string) {
    this.host.enqueueMessage("public-auth-notice:" + card.entry + ":" + key, card.session_id, null, text, undefined, undefined, {
      target: card.target,
      ...(text === words.other ? { mention: () => [card.person], names: () => ({ [card.person]: "@提问人" }) } : {}),
    });
  }

  async receive(reply: CodeReply, end: (id: string, why: string) => void) {
    const scope = this.store.scope();
    if (scope.kind !== "chat" || scope.id !== reply.chat || !/^[0-9]{6}$/.test(reply.code)) return false;
    const card = this.store.rows<Card>(cards + " WHERE p.receipt=?", reply.parent)[0];
    if (!card || (card.session !== reply.session && !(card.session === "chat" && reply.root === reply.parent))) return false;
    if (scope.tenant !== reply.tenant || card.app !== reply.app || card.org !== reply.org || card.person !== reply.person) {
      this.notice(card, reply.event, words.other);
      return true;
    }
    if (this.store.rows("SELECT 1 FROM public_auth_returns WHERE entry=? AND event=?", card.entry, reply.event).length) return true;
    if (!this.active(card)) {
      if (!card.claim && card.errors < 5) this.notice(card, reply.event, words.invalid);
      return true;
    }
    const attempt = await this.provider.credential(this.host.env, card.subject).matchPublic(card.entry, card.generation, reply.code, reply.event);
    this.store.transaction(() => {
      if (!this.active(this.card(card.entry))) return;
      if (!this.store.rows("INSERT OR IGNORE INTO public_auth_returns(entry,event) VALUES(?,?) RETURNING event", card.entry, reply.event).length) return;
      if (!attempt || attempt.until <= Date.now()) {
        const [row] = this.store.rows<{ errors: number }>("UPDATE public_auth_cards SET errors=errors+1 WHERE entry=? RETURNING errors", card.entry);
        this.notice(card, reply.event, row.errors >= 5 ? words.exhausted : words.invalid);
        if (row.errors >= 5) end(card.id, "public authorization code limit reached");
        return;
      }
      const claim = crypto.randomUUID();
      this.store.sql.exec("UPDATE continuations SET status='granting' WHERE id=? AND status='waiting'", card.id);
      this.store.sql.exec("UPDATE public_auth_cards SET claim=?,attempt=?,matched=?,retry_at=0 WHERE entry=?", claim, attempt.nonce, reply.event, card.entry);
    });
    return true;
  }

  close(request: string) {
    this.store.sql.exec("UPDATE public_auth_cards SET close_at=0 WHERE request=?", request);
  }

  nextWakeAt() {
    return this.store.rows<{ at: number | null }>(
      "SELECT MIN(at) AS at FROM (SELECT retry_at AS at FROM public_auth_cards WHERE retry_at IS NOT NULL UNION ALL SELECT close_at FROM public_auth_cards WHERE close_at IS NOT NULL)",
    )[0].at;
  }

  async settle(finish: (card: Continuation, result: "resume" | "cancel" | "end", reason: string) => void) {
    for (const row of this.store.rows<{ entry: string; owner: string }>("SELECT entry,owner FROM public_auth_cards WHERE close_at<=? LIMIT 12", Date.now())) {
      this.store.sql.exec("UPDATE public_auth_cards SET close_at=? WHERE entry=?", Date.now() + 30_000, row.entry);
      try {
        await this.provider.credential(this.host.env, row.owner).closePublic(row.entry);
        this.store.sql.exec("UPDATE public_auth_cards SET close_at=NULL WHERE entry=?", row.entry);
      } catch {
        /* Retry without reopening the card. */
      }
    }
    for (const card of this.store.rows<Card>(cards + " WHERE c.status='granting' AND c.interaction=p.interaction AND p.retry_at<=? LIMIT 12", Date.now())) {
      const provider = this.provider.credential(this.host.env, card.subject);
      this.store.sql.exec("UPDATE public_auth_cards SET retry_at=? WHERE entry=?", Date.now() + 5000, card.entry);
      try {
        const installed = await provider.installPublic(card.entry, card.attempt!, card.generation, card.matched!, card.claim!);
        const valid = installed === "installed" && (await provider.publicGeneration(card.generation));
        this.store.transaction(() => {
          const current = this.card(card.entry);
          if (current?.status !== "granting" || current.claim !== card.claim) return;
          this.store.sql.exec("UPDATE public_auth_cards SET retry_at=NULL,installed=? WHERE entry=?", Number(valid), card.entry);
          const message = valid
            ? current.cancel_after
              ? words.cancelled
              : words.success
            : installed === "another"
              ? "这个 GitHub 账号已绑定给其他成员，或你已绑定了另一个账号。这个请求没有继续。"
              : installed === "obsolete"
                ? words.invalid
                : words.revoked;
          finish(card, valid ? (current.cancel_after ? "cancel" : "resume") : "end", message);
          if (!valid || current.cancel_after) this.notice(card, "settled", message);
        });
      } catch {
        /* The durable claim remains due for retry with exactly the same identity. */
      }
    }
  }
}
