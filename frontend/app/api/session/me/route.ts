import { cookies } from "next/headers";
import { NextResponse } from "next/server";
export async function GET() {
  const token = (await cookies()).get("nivas_session")?.value;
  if (!token) return NextResponse.json({ error: "Signed out" }, { status: 401 });
  try {
    const upstream = await fetch(`${process.env.API_URL ?? "http://localhost:4000"}/api/v1/auth/me`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    return NextResponse.json(await upstream.json(), { status: upstream.status });
  } catch { return NextResponse.json({ error: "Could not reach the Nivas AI API" }, { status: 502 }); }
}
