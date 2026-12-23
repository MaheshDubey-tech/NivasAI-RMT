import { NextRequest, NextResponse } from "next/server";

async function proxy(request: NextRequest) {
  const segments = request.nextUrl.pathname.replace(/^\/api\/proxy\//, "");
  const target = `${process.env.API_URL ?? "http://localhost:4000"}/api/${segments}${request.nextUrl.search}`;
  const headers = new Headers();
  const role = request.headers.get("x-demo-role");
  if (role && ["RESIDENT", "ADMIN", "AUTHORITY"].includes(role)) headers.set("x-demo-role", role);
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
  const upstream = await fetch(target, { method: request.method, headers, body, cache: "no-store" });
  const responseHeaders = new Headers();
  responseHeaders.set("content-type", upstream.headers.get("content-type") ?? "application/json");
  return new NextResponse(upstream.body, { status: upstream.status, headers: responseHeaders });
}

export { proxy as GET, proxy as POST, proxy as PATCH, proxy as DELETE };
