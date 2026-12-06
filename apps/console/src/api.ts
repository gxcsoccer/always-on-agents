export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAt?: number,
  ) {
    super(message);
  }
}
type Mutation = { method: "DELETE" | "POST"; headers: Record<string, string> };

function retryAfter(value: string | null): number | undefined {
  if (!value?.trim()) return;
  const end = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
  if (Number.isSafeInteger(end)) return end;
}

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
      Number.isSafeInteger(body.retry_at) ? body.retry_at : retryAfter(response.headers.get("Retry-After")),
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
