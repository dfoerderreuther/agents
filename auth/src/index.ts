import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, appendFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { betterAuth } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { admin, username } from "better-auth/plugins";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const envFile = resolve(root, ".env");

// --- minimal .env loader (shared with the FastAPI backend) -----------------
function loadEnv() {
  if (!existsSync(envFile)) return;
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && m[2] !== "" && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
loadEnv();

if (!process.env.BETTER_AUTH_SECRET) {
  const secret = randomBytes(32).toString("hex");
  appendFileSync(envFile, `\nBETTER_AUTH_SECRET=${secret}\n`);
  process.env.BETTER_AUTH_SECRET = secret;
  console.log("[auth] generated BETTER_AUTH_SECRET into .env");
}

const HTTPS = Boolean(process.env.HTTPS_CERT && process.env.HTTPS_KEY);
const PUBLIC_URL =
  process.env.PUBLIC_URL ||
  `${HTTPS ? "https" : "http"}://${process.env.PUBLIC_HOST || "localhost"}:${process.env.WEB_PORT || 8700}`;
const PORT = Number(process.env.AUTH_PORT || 8711);

const db = new Database(resolve(root, "auth/auth.db"));
db.pragma("journal_mode = WAL");

export const COOKIE_PREFIX = "agents"; // backend/app/auth.py checks for <prefix>.session_token

export const auth = betterAuth({
  database: db,
  baseURL: PUBLIC_URL,
  secret: process.env.BETTER_AUTH_SECRET,
  trustedOrigins: [PUBLIC_URL],
  // No public sign-up: accounts are created by an admin (admin plugin).
  emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 8 },
  user: {
    additionalFields: {
      // Set for the seeded admin/admin account and after an admin resets a password.
      mustChangePassword: { type: "boolean", defaultValue: false, input: false },
    },
  },
  plugins: [username(), admin({ defaultRole: "user", adminRoles: ["admin"] })],
  session: { expiresIn: 60 * 60 * 24 * 7 },
  rateLimit: {
    enabled: true,
    window: 60,
    max: 30,
    // The API backend validates every request here (cached). Throttling it would sign users out.
    customRules: { "/get-session": false },
  },
  advanced: {
    ipAddress: { ipAddressHeaders: ["x-forwarded-for"] },
    // Cookies are per host, not per port: an own prefix keeps this session apart from other
    // better-auth apps on the same host (default prefix "better-auth").
    cookiePrefix: COOKIE_PREFIX,
  },
  hooks: {
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/change-password" && ctx.context.returned && !(ctx.context.returned instanceof Error)) {
        const userId = ctx.context.session?.user.id;
        if (userId) db.prepare(`UPDATE "user" SET mustChangePassword = 0 WHERE id = ?`).run(userId);
      }
      if (ctx.path === "/admin/set-user-password" && ctx.body?.userId && !(ctx.context.returned instanceof Error)) {
        db.prepare(`UPDATE "user" SET mustChangePassword = 1 WHERE id = ?`).run(ctx.body.userId);
      }
      // Accounts created by an admin start with a temporary password.
      const created = (ctx.context.returned as { user?: { id?: string } } | undefined)?.user?.id;
      if (ctx.path === "/admin/create-user" && created) {
        db.prepare(`UPDATE "user" SET mustChangePassword = 1 WHERE id = ?`).run(created);
      }
    }),
  },
});

const { runMigrations } = await getMigrations(auth.options);
await runMigrations();

// Default account: admin / admin (must be changed at first sign-in), created when no admin exists.
const admins = db.prepare(`SELECT COUNT(*) AS n FROM "user" WHERE role = 'admin'`).get() as { n: number };
if (admins.n === 0) {
  const taken = db.prepare(`SELECT id FROM "user" WHERE username = 'admin'`).get() as { id: string } | undefined;
  if (taken) {
    db.prepare(`UPDATE "user" SET role = 'admin' WHERE id = ?`).run(taken.id);
    console.log("[auth] made existing user 'admin' an admin");
  } else {
    const { user } = await auth.api.createUser({
      body: { email: "admin@agents.local", password: "admin", name: "Admin", role: "admin", data: { username: "admin" } },
    });
    db.prepare(`UPDATE "user" SET mustChangePassword = 1 WHERE id = ?`).run(user.id);
    console.log("[auth] created default admin account: admin / admin (change it at first sign-in)");
  }
}

const app = new Hono();
app.get("/health", (c) => c.json({ ok: true }));
app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" }, () => {
  console.log(`[auth] listening on http://127.0.0.1:${PORT} (public ${PUBLIC_URL}, no public sign-up)`);
});
