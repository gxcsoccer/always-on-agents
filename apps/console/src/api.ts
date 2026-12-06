export class ApiError extends Error {
  readonly retryAt?: number;
  readonly retryAfterHeader?: string | null;
  readonly code?: string;
  constructor(
    readonly status: number,
    message: string,
    options: { retryAt?: number; retryAfterHeader?: string | null; code?: string } = {},
  ) {
    super(message);
    this.retryAt = options.retryAt;
    this.retryAfterHeader = options.retryAfterHeader;
    this.code = options.code;
  }
}
type Mutation = { method: "DELETE" | "POST"; headers: Record<string, string> };

export function retryDeadline(value: string | null | undefined): number | undefined {
  if (!value) return;
  if (/^\d+$/.test(value)) {
    const at = Date.now() + Number(value) * 1000;
    return Number.isFinite(new Date(at).getTime()) ? at : undefined;
  }
  // Date.parse also accepts bare decimals and local dates, which are invalid Retry-After values.
  const httpDate =
    /^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/;
  if (!httpDate.test(value)) return;
  const at = Date.parse(value.endsWith("GMT") ? value : value + " GMT");
  return Number.isFinite(at) ? at : undefined;
}

export async function apiResponse<T>(
  path: string,
  data?: object,
  signal?: AbortSignal,
  mutation?: Mutation,
): Promise<{ data: T; headers: Headers; status: number }> {
  const response = await fetch("/v1/web/" + path, {
    method: mutation?.method ?? (data ? "POST" : "GET"),
    credentials: "same-origin",
    cache: "no-store",
    signal,
    ...(data || mutation
      ? {
          headers: { "Content-Type": "application/json", "X-AOA-Web": "1", ...mutation?.headers },
          body: JSON.stringify(data),
        }
      : {}),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const bodyDeadline = Number.isSafeInteger(body?.retry_at) ? body.retry_at : undefined;
    const retryAfterHeader = response.headers.get("Retry-After");
    // Directory reads apply their own bounded retry policy to the original header.
    const headerDeadline = response.status === 429 && mutation ? retryDeadline(retryAfterHeader) : undefined;
    throw new ApiError(
      response.status,
      (typeof body?.error === "string" ? body.error : body?.error?.message) ||
        "暂时无法访问工作台，请重试。",
      {
        retryAt: headerDeadline === undefined ? bodyDeadline : Math.max(headerDeadline, bodyDeadline ?? headerDeadline),
        retryAfterHeader,
        code: typeof body?.error === "string" ? body.error : undefined,
      },
    );
  }
  return { data: body, headers: response.headers, status: response.status };
}

export async function api<T>(
  path: string,
  data?: object,
  signal?: AbortSignal,
  mutation?: Mutation,
): Promise<T> {
  return (await apiResponse<T>(path, data, signal, mutation)).data;
}
