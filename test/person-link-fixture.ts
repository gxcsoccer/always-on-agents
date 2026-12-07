import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { Env } from "../src/env";
import { receiveFeishu } from "../src/connectors/feishu";
import { reg, invite, member, request, origin } from "./web-session";

const bindings = env as unknown as Env;

const getRegistry = () => reg();
export const identityPath = (t: string) => "web/agents/" + t + "/identity";
export async function browser(t: string) {
  const sub = crypto.randomUUID(),
    email = sub + "@gmail.com";
  const invitation = await invite(t, email);
  const cookie = await member(sub, email);
  expect((await request("web/invitations/accept", { invite: invitation }, cookie)).status).toBe(200);
  const account = await reg().webViewer(cookie.split("=")[1]);
  return { cookie, sub, email, entry: { issuer: "web", realm: t, subject: account!.person } };
}
async function chatApp(tenant: string, who: { app: string }) {
  await reg().setFeishuApp(tenant, {
    app_id: who.app,
    app_secret: "fixture",
    bot_open_id: "ou_bot",
    transport: "long_connection",
  });
  await reg().saveFeishuToken(who.app, "directory-test-token", Date.now() + 3600000);
  return (await reg().feishuApp(who.app))!;
}
function provider() {
  const directoryReads: string[] = [];
  const sends: { to: string; text: string; uuid: string }[] = [];
  const directory: { active: boolean; name: string; response?: number } = { active: true, name: "Test colleague" };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== "https://open.feishu.cn") throw new Error("unexpected provider origin");
    if (url.pathname.startsWith("/open-apis/contact/v3/users/")) {
      directoryReads.push(url.pathname);
      if (directory.response) return Response.json({ code: directory.response });
      return Response.json({
        code: 0,
        data: {
          user: {
            open_id: url.pathname.split("/").at(-1),
            name: directory.name,
            status: { is_activated: directory.active, is_resigned: !directory.active },
          },
        },
      });
    }
    if (url.pathname === "/open-apis/im/v1/messages") {
      const payload = JSON.parse(String(init?.body));
      sends.push({ to: payload.receive_id, text: JSON.parse(payload.content).text, uuid: payload.uuid });
      return Response.json({ code: 0 });
    }
    throw new Error("unexpected provider path");
  });
  return { sends, directory, directoryReads };
}
export const dbRows = async <T extends Record<string, SqlStorageValue>>(
  query: string,
  ...args: SqlStorageValue[]
) => runInDurableObject(getRegistry(), (_registry, state) => state.storage.sql.exec<T>(query, ...args).toArray());
async function issueCode(t: string, cookie: string) {
  const res = await request(identityPath(t) + "/code", {}, cookie);
  expect(res.status).toBe(201);
  return res.json() as Promise<{ attempt: string; code: string; expires_at: number }>;
}
export async function setup(tenant: string) {
  const who = { app: "cli_" + tenant.replaceAll("-", "_"), org: "fixture-org", subject: "ou_link_fixture" };
  const peer = { ...who, subject: "ou_other_fixture" };
  const web = await browser(tenant),
    app = await chatApp(tenant, who),
    fake = provider();
  const dm = async (
    text: string,
    sender = who,
    opts: {
      type?: string;
      id?: string;
      org?: string;
      parent?: string;
      thread?: string;
      at?: number;
      room?: string;
    } = {},
  ) =>
    receiveFeishu(bindings, app, {
      schema: "2.0",
      header: { event_type: "im.message.receive_v1", app_id: who.app, tenant_key: opts.org ?? who.org },
      event: {
        sender: { sender_type: "user", tenant_key: sender.org, sender_id: { open_id: sender.subject } },
        message: {
          message_type: "text",
          message_id: opts.id ?? crypto.randomUUID(),
          chat_type: opts.type ?? "p2p",
          chat_id: opts.room ?? "oc_fixture",
          create_time: String(opts.at ?? Date.now()),
          thread_id: opts.thread,
          parent_id: opts.parent,
          content: JSON.stringify({ text }),
        },
      },
    });
  return {
    ...fake,
    web,
    dm,
    tenant,
    who,
    peer,
    base: (t = tenant) => identityPath(t),
    issue: (cookie: string) => issueCode(tenant, cookie),
  };
}

/** Real registry and browser link, with only Feishu's token and identity responses simulated. */
export async function oauthFixture(tenant:string,cookie:string,who:{app:string;org:string;subject:string},confirm:boolean | {private_history:true}=true) {
  const app=(await reg().feishuApp(who.app))!;
  const event=(event_type:string,data:object,at=Date.now())=>receiveFeishu(bindings,app,{
    header:{app_id:who.app,tenant_key:who.org,event_type,create_time:String(at)},event:data
  });
  await event("fixture.verified",{});
  const base=identityPath(tenant)+"/oauth/feishu";
  const start=await request(base+"/start",{installation:who.app},cookie);
  expect(start.status).toBe(200);
  const state=new URL((await start.json<{authorize_url:string}>()).authorize_url).searchParams.get("state")!;
  const original=globalThis.fetch.bind(globalThis);
  const provider=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
    const url=new URL(input instanceof Request?input.url:input.toString());
    if(url.host==="accounts.feishu.cn" && url.pathname==="/oauth/v3/token") return Response.json({
      code:0,scope:"offline_access",access_token:"fixture",refresh_token:"fixture",refresh_token_expires_in:3600
    });
    if(url.host==="open.feishu.cn" && url.pathname.endsWith("/authen/v1/user_info")) return Response.json({
      code:0,data:{open_id:who.subject,tenant_key:who.org,name:"Test colleague"}
    });
    return original(input,init);
  });
  try {
    const callback=await exports.default.fetch(new Request(origin+"/v1/identity/feishu/oauth/callback?code=fixture&state="+state,{headers:{Cookie:cookie},redirect:"manual"}));
    expect(callback.status).toBe(303);
    const attempt=new URL(callback.headers.get("location")!).searchParams.get("identity_attempt");
    if (confirm) expect((await request(base+"/confirm",{attempt,...(typeof confirm === "object" ? confirm : {})},cookie)).status).toBe(200);
  } finally {
    provider.mockRestore();
  }
  return (at=Date.now(),type="refresh_token")=>event("auth.user_access_token.revoked_v4",{open_id:who.subject,revoke_token_type:type},at);
}
