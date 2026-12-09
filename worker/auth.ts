import { hmacSha256Hex } from "./crypto";
import type { Env } from "./types";

const TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

function base64UrlEncode(value: string): string {
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): string {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const suffix = padded.length % 4 ? "=".repeat(4 - (padded.length % 4)) : "";
  return atob(padded + suffix);
}

function secretOf(env: Env): string {
  return env.AUTH_SECRET || env.ENCRYPTION_KEY || "";
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return diff === 0;
}

export async function createToken(env: Env): Promise<{ token: string; expires_at: number }> {
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  const payload = base64UrlEncode(JSON.stringify({ sub: "admin", exp: expiresAt }));
  const signature = await hmacSha256Hex(secretOf(env), payload);
  return { token: `${payload}.${signature}`, expires_at: expiresAt };
}

export async function verifyToken(env: Env, token: string): Promise<boolean> {
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return false;
  const expected = await hmacSha256Hex(secretOf(env), payload);
  if (!timingSafeEqual(signature, expected)) return false;
  try {
    const data = JSON.parse(base64UrlDecode(payload)) as { exp?: number };
    return typeof data.exp === "number" && data.exp > Date.now();
  } catch {
    return false;
  }
}

export async function checkPassword(env: Env, password: string): Promise<boolean> {
  if (!env.AUTH_PASSWORD) return false;
  return timingSafeEqual(password, env.AUTH_PASSWORD);
}

export function bearerToken(request: Request): string {
  const header = request.headers?.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || "";
}

export async function isAuthorized(request: Request, env: Env): Promise<boolean> {
  const token = bearerToken(request);
  if (!token) return false;
  return verifyToken(env, token);
}
