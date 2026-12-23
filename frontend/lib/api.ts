export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const role = typeof window === "undefined" ? null : window.localStorage.getItem("nivas_demo_role");
  const headers = new Headers(init?.headers);
  if (!(init?.body instanceof FormData) && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (role && !headers.has("x-demo-role")) headers.set("x-demo-role", role);
  const response = await fetch(`/api/proxy/v1/${path.replace(/^\//, "")}`, {
    ...init, headers,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error ?? payload.message ?? "Something went wrong. Please try again.");
  return payload as T;
}
