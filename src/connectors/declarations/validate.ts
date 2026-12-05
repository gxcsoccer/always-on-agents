import { isConnectorName } from "../connector-name";
import type { Bundle } from "./types";

type Check = (value: unknown, path: string) => void;
type Fields = Record<string, Check>;
function fail(path: string, reason: string): never {
  throw new TypeError(`${path}: ${reason}`);
}
function object(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(path, "expected an object");
  return value as Record<string, unknown>;
}
function shape(required: Fields, optional: Fields = {}): Check {
  return (value, path) => {
    const record = object(value, path);
    for (const key of Object.keys(record)) {
      if (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key)) fail(path + "." + key, "unknown field");
    }
    for (const [key, check] of Object.entries(required)) {
      if (!Object.hasOwn(record, key)) fail(path + "." + key, "missing field");
      check(record[key], path + "." + key);
    }
    for (const [key, check] of Object.entries(optional)) {
      if (Object.hasOwn(record, key)) check(record[key], path + "." + key);
    }
  };
}
function list(item: Check): Check {
  return (value, path) => {
    if (!Array.isArray(value)) fail(path, "expected an array");
    value.forEach((entry, i) => item(entry, path + "[" + i + "]"));
  };
}
const string: Check = (value, path) => {
  if (typeof value !== "string" || !value.trim()) fail(path, "expected a nonempty string");
};
const integer: Check = (value, path) => {
  if (!Number.isSafeInteger(value)) fail(path, "expected a safe integer");
};
function minimum(min: number): Check {
  return (value, path) => {
    integer(value, path);
    if ((value as number) < min) fail(path, "value below minimum");
  };
}
function choices(...allowed: (string | number | boolean)[]): Check {
  return (value, path) => {
    if (!allowed.some(v => v === value)) fail(path, "unsupported value");
  };
}
function uniqueList(item: Check): Check {
  return (value, path) => {
    list(item)(value, path);
    const entries = value as unknown[];
    if (new Set(entries).size !== entries.length) fail(path, "duplicate entry");
  };
}
function dictionary(item: Check): Check {
  return (value, path) => {
    for (const [key, entry] of Object.entries(object(value, path))) {
      string(key, path);
      item(entry, path + "." + key);
    }
  };
}
const text = shape({ en: string, "zh-CN": string });
const refs = uniqueList(string);
const grantKinds = ["installation", "personalOAuth", "localLogin"];
const vias = choices("callerCard", "callerReply", "providerReply");
const gate = shape({ mode: choices("never", "once", "always", "auto", "steered"), via: uniqueList(vias) });
const connectorName: Check = (value, path) => {
  if (!isConnectorName(value)) fail(path, "invalid connector name");
};
const declarationKey: Check = (value, path) => {
  if (typeof value !== "string" || !/^[a-z][a-zA-Z0-9._-]{0,63}$/.test(value)) fail(path, "invalid declaration key");
};
const header = { key: declarationKey, revision: minimum(1), label: text };
const reserved = new Set([
  "caller", "callerid", "calleridentity", "principal", "entryidentity", "personid", "executor", "identity", "accountid",
  "apikey", "bearer", "secret", "password",
  "credential", "credentials", "credentialid", "token", "accesstoken", "refreshtoken", "authorization",
  "grant", "grants", "grantid", "grantgeneration", "installation", "installationid", "destination", "destinationid", "destinationoverride",
  "approval", "approvals", "approvalmethod", "approver", "approverid", "claim", "claimticket",
]);
function schema(modelInput: boolean): Check {
  const check: Check = (value, path) => {
    const r = object(value, path);
    switch (r.type) {
      case "string":
        shape({ type: choices("string") }, { enum: uniqueList(string), maxLength: minimum(0) })(r, path);
        if (Array.isArray(r.enum) && (!r.enum.length || r.enum.some(v => typeof r.maxLength === "number" && v.length > r.maxLength)))
          fail(path, "invalid enum bounds");
        break;
      case "integer":
        shape({ type: choices("integer") }, { minimum: integer, maximum: integer })(r, path);
        if (typeof r.minimum === "number" && typeof r.maximum === "number" && r.minimum > r.maximum)
          fail(path, "reversed bounds");
        break;
      case "boolean":
        shape({ type: choices("boolean") })(r, path);
        break;
      case "array":
        shape({ type: choices("array"), items: check, maxItems: minimum(0) })(r, path);
        break;
      case "object": {
        shape({ type: choices("object"), properties: dictionary(check), required: refs, additionalProperties: choices(false) })(r, path);
        const properties = r.properties as Record<string, unknown>;
        for (const key of r.required as string[]) {
          if (!Object.hasOwn(properties, key)) fail(path, "undeclared required property " + key);
        }
        for (const key of Object.keys(properties)) {
          if (modelInput && !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key)) fail(path, "invalid input property " + key);
          if (modelInput && reserved.has(key.replace(/[^a-z0-9]/gi, "").toLowerCase()))
            fail(path, "host-owned input " + key);
        }
        break;
      }
      default: fail(path, "unsupported schema type");
    }
  };
  return check;
}
const identity = shape({
  kind: choices(...grantKinds), location: choices("provider", "device"), auth: string, revoke: string, scope: string,
});
const need = shape({ key: string, label: text, reason: text, events: refs, permissions: dictionary(choices("read", "write")) }, { when: string });
const tool = { ...header, kind: choices("tool"), description: text, input: schema(true), output: schema(false),
  connection: string, needs: refs, approval: gate, source: string, audience: string };
const trigger = { ...header, kind: choices("trigger"), connection: string, needs: refs, input: schema(true), resource: string };
const probe = shape({ readTool: string, input: schema(true), validate: string, fingerprint: string });
const declarations: Check = (value, path) => {
  const r = object(value, path);
  switch (r.kind) {
    case "connection":
      return shape({ ...header, kind: choices("connection"), identities: list(identity), requirements: list(need),
        observe: string, fixLink: string }, { anonymousPublicRead: choices(true) })(r, path);
    case "tool": {
      const identities = uniqueList(choices(...grantKinds, ...(r.tier === "read" ? ["anonymous"] : [])));
      if (r.tier === "proposeHighWrite")
        return shape({ ...tool, identities, tier: choices("proposeHighWrite"), freeze: string, recheck: string,
          send: string, readback: string, routes: list(shape({ via: vias, as: choices(...grantKinds), verify: string })) })(r, path);
      return shape({ ...tool, identities, tier: choices("read", "lowWrite"), execute: string })(r, path);
    }
    case "channel": {
      const common = { ...header, kind: choices("channel"), connection: string, places: uniqueList(choices("direct","group","resourceThread")),
        verify: string, dedupe: string, normalize: string };
      return r.delivery === "none" ? shape({ ...common, delivery: choices("none") })(r, path) :
        shape({ ...common, routeReply: string, standing: string, deliver: string })(r, path);
    }
    case "skill":
      return shape({ ...header, kind: choices("skill"), description: text, files: text, suggestedTools: refs, load: choices("onDemand") })(r, path);
    case "trigger":
      if (r.source === "event")
        return shape({ ...trigger, source: choices("event"), channel: string, event: string, match: string })(r, path);
      return shape({ ...trigger, source: choices("schedule"), cadence: choices("once","recurring") }, { changeProbe: probe })(r, path);
    default: fail(path, "unsupported declaration kind");
  }
};

export function validateBundle(data: unknown): asserts data is Bundle {
  shape({ schemaVersion: choices(1), connector: connectorName, declarations: list(declarations) })(data, "bundle");
}
