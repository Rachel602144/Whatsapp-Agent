export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<ResponseType>(method: string, path: string, body?: unknown): Promise<ResponseType> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const parsed: unknown = text ? JSON.parse(text) : null;
  if (!response.ok) {
    const message = (parsed as { error?: string } | null)?.error ?? `Request failed (${response.status})`;
    if (response.status === 401) window.dispatchEvent(new Event("v2p:logged-out"));
    throw new ApiError(response.status, message);
  }
  return parsed as ResponseType;
}

export const api = {
  get: <ResponseType>(path: string) => request<ResponseType>("GET", path),
  post: <ResponseType>(path: string, body?: unknown) => request<ResponseType>("POST", path, body ?? {}),
  put: <ResponseType>(path: string, body: unknown) => request<ResponseType>("PUT", path, body),
  delete: <ResponseType>(path: string) => request<ResponseType>("DELETE", path),
};
