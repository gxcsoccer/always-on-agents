export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function api<T>(
  path: string,
  data?: object,
  signal?: AbortSignal,
  mutation?: { method: "DELETE" | "POST"; headers: Record<string, string> },
): Promise<T> {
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
    );
  return body;
}
