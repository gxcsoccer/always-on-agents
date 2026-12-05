import type { GitHubOperations, OperationAnswer } from "../brain/github-operations";
import type { CiComment } from "./github-ci-approval";
import type { Env } from "../env";
import { operationKey, operationPolicy } from "./github-authority-shadow";
import { freezeWrite, operationReadback, targetStands } from "./github-approved-write";
import { freezeSigned } from "./github-signed-commit";
import { githubWriteDispatch, type GithubCatalogue } from "./github-dispatch";
import type { OperationRequest, OperationDecision } from "./github-operation";

function high(c: GithubCatalogue, key: string) {
  const tool = c.write(key);
  if (tool.tier !== "proposeHighWrite") throw Error("expected a proposed write declaration");
  return tool;
}
export async function freezeOperation(env: Env, ...args: Parameters<typeof freezeWrite>) {
  const fn = await githubWriteDispatch(env, "freeze", () => freezeWrite, c =>
    c.pins.freezeOperation.nativeForOwner(c.binding(high(c, operationKey(args[4])).freeze, "freeze")));
  return fn(...args);
}
export async function freezeCommit(env: Env, ...args: Parameters<typeof freezeSigned>) {
  const fn = await githubWriteDispatch(env, "freeze", () => freezeSigned, c =>
    c.pins.freezeCommit.nativeForOwner(c.binding(high(c, "commit.signed").freeze, "freeze")));
  return fn(...args);
}
export async function recheckOperation(env: Env, ...args: Parameters<typeof targetStands>) {
  const fn = await githubWriteDispatch(env, "recheck", () => targetStands, c =>
    c.pins.operationStands.nativeForOwner(c.binding(high(c, operationKey(args[1].op)).recheck, "recheck")));
  return fn(...args);
}
export async function readOperation(env: Env, ...args: Parameters<typeof operationReadback>) {
  const fn = await githubWriteDispatch(env, "readback", () => operationReadback, c =>
    c.pins.operationReceipt.nativeForOwner(c.binding(high(c, operationKey(args[1].op)).readback, "readback")));
  return fn(...args);
}
export function highPolicy(env: Env, r: OperationRequest, winner?: OperationDecision) {
  return githubWriteDispatch(env, winner ? "claim" : "offer", () => winner ? "allow" as const : "wait" as const,
    c => operationPolicy(high(c, operationKey(r.op)), r, winner).decision);
}
export async function sendBinding(env: Env, r: OperationRequest) {
  type Send = Extract<import("./declarations").Binding, {slot: "send"}>;
  const plan = await githubWriteDispatch<{ name: string; binding?: Send }>(env, "send", () => ({ name: "claimedOperation" }), c => {
    const binding = c.binding(high(c, operationKey(r.op)).send, "send");
    return { name: binding.name, binding };
  }, (a, b) => a.name === b.name);
  return plan.binding;
}

export const callerDecision = (owner: GitHubOperations, input: OperationAnswer) => owner.verifyChat(input);
export const repositoryDecision = (owner: GitHubOperations, r: OperationRequest, question: CiComment) => owner.verifyDiscussion(r, question);

export function callerVerifier(env: Env, r: OperationRequest, card: boolean) {
  return githubWriteDispatch<typeof callerDecision | undefined>(env, "route.verify", () => callerDecision, c => {
    const route = high(c, operationKey(r.op)).routes.find(item => item.as === "personalOAuth" && item.via === (card ? "callerCard" : "callerReply"));
    return route && c.pins.callerDecision.nativeForOwner(c.binding(route.verify, "route.verify"));
  });
}
export function repositoryVerifier(env: Env, r: OperationRequest) {
  return githubWriteDispatch<typeof repositoryDecision | undefined>(env, "route.verify", () => repositoryDecision, c => {
    const route = high(c, operationKey(r.op)).routes.find(item => item.as === "installation" && item.via === "providerReply");
    return route && c.pins.repositoryDecision.nativeForOwner(c.binding(route.verify, "route.verify"));
  });
}
