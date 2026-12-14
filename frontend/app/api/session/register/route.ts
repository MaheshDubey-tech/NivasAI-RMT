import { NextRequest, NextResponse } from "next/server";
export async function POST(request: NextRequest) {
  try {
    const upstream = await fetch(`${process.env.API_URL ?? "http://localhost:4000"}/api/v1/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(await request.json()), cache: "no-store" });
    return NextResponse.json(await upstream.json(), { status: upstream.status });
  } catch { return NextResponse.json({ error: "Could not reach the Nivas AI API" }, { status: 502 }); }
}
