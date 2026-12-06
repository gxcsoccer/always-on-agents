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

export async function apiResponse<T>(
  path: string,
  data?: object,
  signal?: AbortSignal,
  mutation?: Mutation,
): Promise<{ data: T; headers: Headers }> {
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
  if (!response.ok)
    throw new ApiError(
      response.status,
      (typeof body.error === "string" ? body.error : body.error?.message) ||
        "暂时无法访问工作台，请重试。",
      {
        retryAt: Number.isSafeInteger(body.retry_at) ? body.retry_at : undefined,
        retryAfterHeader: response.headers.get("Retry-After"),
        code: typeof body.error === "string" ? body.error : undefined,
      },
    );
  return { data: body, headers: response.headers };
}

export async function api<T>(
  path: string,
  data?: object,
  signal?: AbortSignal,
  mutation?: Mutation,
): Promise<T> {
  return (await apiResponse<T>(path, data, signal, mutation)).data;
}
