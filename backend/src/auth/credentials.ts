import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const cookieName = "nivas_session";
const sessionSeconds = 60 * 60 * 12;
const secureAttribute = process.env.NODE_ENV === "production" ? "; Secure" : "";

function sessionSecret() {
  const value = process.env.SESSION_SECRET?.trim();
  if (!value || value.length < 32) throw new Error("SESSION_SECRET must be set to a random value of at least 32 characters");
  return value;
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64) as Buffer;
  return `scrypt$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(password: string, encoded: string | null) {
  if (!encoded) return false;
  const [scheme, saltText, hashText] = encoded.split("$");
  if (scheme !== "scrypt" || !saltText || !hashText) return false;
  try {
    const salt = Buffer.from(saltText, "base64url");
    const expected = Buffer.from(hashText, "base64url");
    const actual = await scrypt(password, salt, expected.length) as Buffer;
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch { return false; }
}

type SessionPayload = { sub: string; ver: number; exp: number };
function sign(value: string) { return createHmac("sha256", sessionSecret()).update(value).digest("base64url"); }

export function issueSession(user: { id: string; authVersion: number }) {
  const payload: SessionPayload = { sub: user.id, ver: user.authVersion, exp: Math.floor(Date.now() / 1000) + sessionSeconds };
  const value = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const token = `${value}.${sign(value)}`;
  return `${cookieName}=${token}; Path=/; HttpOnly${secureAttribute}; SameSite=Lax; Max-Age=${sessionSeconds}`;
}

export function clearSession() {
  return `${cookieName}=; Path=/; HttpOnly${secureAttribute}; SameSite=Lax; Max-Age=0`;
}

export function readSession(cookieHeader: string | undefined): SessionPayload | null {
  const token = cookieHeader?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  if (!token) return null;
  const [value, signature, extra] = token.split(".");
  if (!value || !signature || extra) return null;
  try {
    const expected = Buffer.from(sign(value));
    const received = Buffer.from(signature);
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;
    const payload = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<SessionPayload>;
    if (typeof payload.sub !== "string" || typeof payload.ver !== "number" || typeof payload.exp !== "number" || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload as SessionPayload;
  } catch { return null; }
}
