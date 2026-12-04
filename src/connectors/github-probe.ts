import type { Connector, TimerProbe } from "./types";
import type { ReadAnswer } from "./github-grant";
import { hex } from "./github-grant";
import { apiAsked, probeRead } from "./github-read";

type Projection = { values: unknown[]; page?: number };
const fieldName = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*){0,4}$/;
function valid(p: TimerProbe) {
  return Array.isArray(p.resources) && p.resources.length > 0 && p.resources.length <= 3 && p.resources.every(r =>
    r && typeof r.path === "string" && !r.path.includes("?") && typeof apiAsked(p.repository, r.path) !== "string" &&
    typeof r.last === "boolean" && Array.isArray(r.fields) && r.fields.length > 0 && r.fields.length <= 8 &&
    r.fields.every(f => typeof f === "string" && f.length <= 80 && fieldName.test(f)));
}

function project(answer: ReadAnswer, resource: TimerProbe["resources"][number], lastPage: boolean): Projection | undefined {
  if (answer?.status !== 200 || answer.limited) return;
  let value = answer.body;
  if (resource.last) {
    if (!Array.isArray(value) || value.length > 1) return;
    if (answer.pagination?.more)
      return !lastPage && answer.pagination.last ? { page: answer.pagination.last, values: [] } : undefined;
    if (!value.length) return lastPage ? undefined : { values: [] };
    value = value[0];
  }
  if (Array.isArray(value)) return;
  const values: unknown[] = [];
  for (const field of resource.fields) {
    let leaf = value;
    for (const key of field.split(".")) {
      if (!leaf || typeof leaf !== "object" || !Object.hasOwn(leaf, key)) return;
      leaf = (leaf as Record<string, unknown>)[key];
    }
    if (leaf !== null && !["string", "boolean", "number"].includes(typeof leaf)) return;
    if (typeof leaf === "string" && leaf.length > 4096) return;
    values.push(leaf);
  }
  return { values };
}

export const githubProbe: NonNullable<Connector["timerProbe"]> = {
  readTool: "github_api",
  validate: valid,
  async fingerprint(context, probe) {
    if (!valid(probe) || !context.delegated?.stands()) return;
    const parts: unknown[] = [];
    for (const r of probe.resources) {
      const path = r.path + (r.last ? "?per_page=1" : "");
      const read = async (url: string, last: boolean) => {
        const got = await probeRead(context, probe.repository, url, a => project(a, r, last));
        return got && typeof got === "object" && "values" in got && Array.isArray(got.values) ? got as Projection : undefined;
      };
      let result = await read(path, false);
      if (result?.page) result = await read(path + "&page=" + result.page, true);
      if (!result || !context.delegated.stands()) return;
      parts.push(result.values);
    }
    return hex(JSON.stringify(parts));
  },
};
