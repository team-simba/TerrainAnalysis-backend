/**
 * Instructor password (instructor mode).
 *
 * This keeps trainees out of the authoring / answers screens; it is not a network security boundary. Only a salted
 * PBKDF2 hash is stored (`app_settings`, same format as before); session tokens live in memory and expire, so a
 * restart logs the instructor out.
 */
import { pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import { get, ins, upd } from "../db/mongo.js";

export const KEY = "admin_password";
export const ITERATIONS = 240_000;
export const TOKEN_TTL_MS = 8 * 3600 * 1000;
export const MIN_LENGTH = 4;

const tokens = new Map<string, number>();

export class AuthError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 401,
  ) {
    super(message);
  }
}

export interface StoredSecret {
  algo: string;
  iterations: number;
  salt: string;
  hash: string;
  [k: string]: unknown;
}

function hashWith(password: string, salt: Buffer, iterations = ITERATIONS): string {
  return pbkdf2Sync(Buffer.from(password, "utf-8"), salt, iterations, 32, "sha256").toString("hex");
}

/** A salted PBKDF2 hash of a password (exam passwords use it too). */
export function hashSecret(password: string): StoredSecret {
  const salt = randomBytes(16);
  return { algo: "pbkdf2_sha256", iterations: ITERATIONS, salt: salt.toString("hex"), hash: hashWith(password, salt) };
}

export function verifySecret(stored: Record<string, any> | null | undefined, password: string): boolean {
  if (!stored) return false;
  const got = Buffer.from(hashWith(password, Buffer.from(stored.salt, "hex"), Number(stored.iterations)), "hex");
  const want = Buffer.from(String(stored.hash), "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

export async function isConfigured(): Promise<boolean> {
  return (await get("app_settings", KEY)) !== null;
}

function checkStrength(password: string): void {
  if (password.length < MIN_LENGTH) throw new AuthError("weak_password", `הסיסמה חייבת לכלול לפחות ${MIN_LENGTH} תווים`, 422);
}

async function store(password: string): Promise<void> {
  const value = hashSecret(password);
  const row = await get("app_settings", KEY);
  if (row === null) await ins("app_settings", { _id: KEY, value });
  else await upd("app_settings", KEY, { value });
}

async function verify(password: string): Promise<boolean> {
  const row = await get("app_settings", KEY);
  return row !== null && verifySecret(row.value, password);
}

function issue(): string {
  const token = randomBytes(24).toString("hex");
  tokens.set(token, Date.now() + TOKEN_TTL_MS);
  return token;
}

export async function setup(password: string): Promise<string> {
  if (await isConfigured()) throw new AuthError("already_configured", "כבר הוגדרה סיסמת מדריך", 409);
  checkStrength(password);
  await store(password);
  return issue();
}

export async function login(password: string): Promise<string> {
  if (!(await isConfigured())) throw new AuthError("not_configured", "טרם הוגדרה סיסמת מדריך", 409);
  if (!(await verify(password))) throw new AuthError("wrong_password", "סיסמה שגויה");
  return issue();
}

export async function change(current: string, next: string): Promise<void> {
  if (!(await verify(current))) throw new AuthError("wrong_password", "הסיסמה הנוכחית שגויה");
  checkStrength(next);
  await store(next);
  tokens.clear();
}

export function logout(token: string | null | undefined): void {
  if (token) tokens.delete(token);
}

export function valid(token: string | null | undefined): boolean {
  if (!token) return false;
  const exp = tokens.get(token);
  if (exp === undefined) return false;
  if (exp < Date.now()) {
    tokens.delete(token);
    return false;
  }
  return true;
}

/** Tests: forget every issued token. */
export function clearTokens(): void {
  tokens.clear();
}
