// 游客会话（3.2.0）：POST /guest + /code/verify 带 Bearer。设计见 docs/guest-design.md
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import {
  createLogin,
  createSession,
  hashRefreshToken,
  readCode,
  signAccessToken,
  storeCode,
  verifyAccessToken,
} from "../src/index";
import type { LoginConfig, VerifiedIdentity } from "../src/index";
import { app as plainApp, initDb, wipeKv, mailer } from "./helpers";

type Event = Record<string, unknown>;

/** 游客 = users 表里没有的 userId；onVerified 复刻消费方的三分支裁决。 */
function makeLogin(overrides: Partial<LoginConfig> = {}) {
  const events: Event[] = [];
  const identities: VerifiedIdentity[] = [];
  const guests = new Set<string>();
  const accounts = new Map<string, string>(); // email → userId
  const login = createLogin<Cloudflare.Env>((e) => ({
    db: e.DB,
    kv: e.EMAIL_CODES,
    jwt: { secret: e.JWT_SECRET },
    email: { send: mailer, from: e.EMAIL_FROM_ADDRESS, brand: "Tono" },
    onEvent: (event) => events.push(event),
    onGuest: () => {
      const userId = `guest-${crypto.randomUUID()}`;
      guests.add(userId);
      return { userId };
    },
    onVerified: (identity) => {
      identities.push(identity);
      const existing = accounts.get(identity.email);
      if (existing) return { userId: existing, isNewUser: false };
      const current = identity.currentUserId;
      if (current && guests.has(current)) {
        guests.delete(current);
        accounts.set(identity.email, current);
        return { userId: current, isNewUser: true };
      }
      const userId = `user-${crypto.randomUUID()}`;
      accounts.set(identity.email, userId);
      return { userId, isNewUser: true };
    },
    ...overrides,
  }));
  return { app: login.app, events, identities, accounts };
}

type LoginApp = ReturnType<typeof makeLogin>["app"];

const guest = (app: LoginApp, ip = "7.7.7.7") =>
  app.request(
    "/auth/guest",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": ip,
        "User-Agent": "test-ua",
        "X-Client-Platform": "ios",
      },
    },
    env
  );

const verify = (app: LoginApp, email: string, code: string, authorization?: string) =>
  app.request(
    "/auth/code/verify",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authorization !== undefined ? { Authorization: authorization } : {}),
      },
      body: JSON.stringify({ email, code }),
    },
    env
  );

const refresh = (app: LoginApp, refreshToken: string) =>
  app.request(
    "/auth/refresh",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
    },
    env
  );

const sessionCount = async () =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first<{ n: number }>())!.n;

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

async function newGuest(app: LoginApp): Promise<Tokens & { userId: string }> {
  const res = await guest(app);
  expect(res.status).toBe(200);
  const tokens = await res.json<Tokens>();
  const { sub } = await verifyAccessToken(env.JWT_SECRET, tokens.accessToken);
  return { ...tokens, userId: sub };
}

beforeEach(async () => {
  await initDb();
  await wipeKv();
  await env.DB.prepare("DELETE FROM sessions").run();
});

describe("POST /auth/guest", () => {
  it("未提供 onGuest → 404 not_configured", async () => {
    const res = await plainApp.request("/auth/guest", { method: "POST" }, env);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_configured" });
  });

  it("成功 → 为钩子返回的 userId 建普通会话，响应与 verify 同构且无 isNewUser", async () => {
    const { app, events } = makeLogin();
    const res = await guest(app);
    expect(res.status).toBe(200);
    const data = await res.json<Tokens & Record<string, unknown>>();
    expect(Object.keys(data).sort()).toEqual(["accessToken", "refreshToken"]);

    const payload = await verifyAccessToken(env.JWT_SECRET, data.accessToken);
    expect(payload.sub).toMatch(/^guest-/);
    const sid = await hashRefreshToken(data.refreshToken);
    expect(payload.sid).toBe(sid);
    const row = await env.DB.prepare(
      "SELECT user_id, user_agent, ip, revoked_at FROM sessions WHERE id = ?"
    )
      .bind(sid)
      .first<{ user_id: string; user_agent: string; ip: string; revoked_at: number | null }>();
    expect(row).toEqual({
      user_id: payload.sub,
      user_agent: "test-ua",
      ip: "7.7.7.7",
      revoked_at: null,
    });

    // 游客会话与普通会话同逻辑：可刷新
    expect((await refresh(app, data.refreshToken)).status).toBe(200);

    expect(events.filter((e) => e.event === "guest_session")).toEqual([
      { event: "guest_session", outcome: "ok", userId: payload.sub, clientPlatform: "ios" },
    ]);
    // 游客建号不是登录
    expect(events.some((e) => e.event === "login")).toBe(false);
  });

  it("钩子返回的 user 原样透传，requestMeta 带 ip / UA / 客户端标识", async () => {
    let seen: unknown;
    const { app } = makeLogin({
      onGuest: (ctx) => {
        seen = ctx.requestMeta;
        return { userId: "g-1", user: { id: "g-1", email: null } };
      },
    });
    const data = await (await guest(app)).json<{ user: unknown }>();
    expect(data.user).toEqual({ id: "g-1", email: null });
    expect(seen).toEqual({ ip: "7.7.7.7", userAgent: "test-ua", clientPlatform: "ios" });
  });

  it("钩子抛错 → 500 internal，不留会话、不消耗限流额度", async () => {
    const { app, events } = makeLogin({
      onGuest: () => {
        throw new Error("db down");
      },
    });
    const res = await guest(app);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal" });
    expect(await sessionCount()).toBe(0);
    expect(await env.EMAIL_CODES.get("rl:guest:ip:7.7.7.7")).toBeNull();
    expect(events.filter((e) => e.event === "guest_session")).toEqual([
      { event: "guest_session", outcome: "internal", clientPlatform: "ios" },
    ]);
  });

  it("单 IP 10 次 / 3600s：第 11 次 429，且不调用钩子", async () => {
    let calls = 0;
    const { app, events } = makeLogin({
      onGuest: () => ({ userId: `g-${++calls}` }),
    });
    for (let i = 0; i < 10; i++) expect((await guest(app)).status).toBe(200);
    const res = await guest(app);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "too_many_requests", retryAfterSeconds: 3600 });
    expect(calls).toBe(10);
    expect(events.at(-1)).toMatchObject({
      event: "rate_limited",
      outcome: "ip",
      endpoint: "guest",
    });
    // 换个 IP 不受影响
    expect((await guest(app, "8.8.8.8")).status).toBe(200);
  });

  it("限流计数写失败 → 请求照常成功，不让客户端重试再建一个账号", async () => {
    const kv = new Proxy(env.EMAIL_CODES, {
      get(target, prop) {
        if (prop === "put") {
          return async (key: string, ...rest: unknown[]) => {
            if (key.startsWith("rl:guest:")) throw new Error("KV PUT failed: 429 Too Many Requests");
            return (target.put as (...a: unknown[]) => Promise<void>)(key, ...rest);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { app, events } = makeLogin({ kv });
    const res = await guest(app);
    expect(res.status).toBe(200);
    expect((await res.json<Tokens>()).accessToken).toBeTruthy();
    expect(await sessionCount()).toBe(1);
    expect(events.map((e) => [e.event, e.outcome])).toEqual([["guest_session", "ok"]]);
  });

  it("与发码的 IP 限流各自计数", async () => {
    const { app } = makeLogin();
    await env.EMAIL_CODES.put("rl:ip:7.7.7.7", "10", { expirationTtl: 3600 });
    expect((await guest(app)).status).toBe(200);
    expect(await env.EMAIL_CODES.get("rl:ip:7.7.7.7")).toBe("10");
  });
});

describe("POST /auth/code/verify 带 Bearer", () => {
  it("游客 + 没人用的邮箱 → currentUserId 传到钩子，原地绑定，userId 不变", async () => {
    const { app, events, identities } = makeLogin();
    const g = await newGuest(app);
    await storeCode(env.EMAIL_CODES, "new@example.com", "111111");

    const res = await verify(app, "new@example.com", "111111", `Bearer ${g.accessToken}`);
    expect(res.status).toBe(200);
    const data = await res.json<Tokens & { isNewUser: boolean }>();
    expect(identities.at(-1)).toMatchObject({
      email: "new@example.com",
      provider: "email",
      currentUserId: g.userId,
    });
    const payload = await verifyAccessToken(env.JWT_SECRET, data.accessToken);
    expect(payload.sub).toBe(g.userId);
    expect(data.isNewUser).toBe(true);

    // 签发的是一条新会话；旧会话不动，丢回执时客户端还能用旧令牌自愈
    expect(data.refreshToken).not.toBe(g.refreshToken);
    expect(await sessionCount()).toBe(2);
    expect((await refresh(app, g.refreshToken)).status).toBe(200);
    expect((await refresh(app, data.refreshToken)).status).toBe(200);

    expect(events.find((e) => e.event === "login")).toMatchObject({
      provider: "email",
      userId: g.userId,
      isNewUser: true,
      continued: "same",
    });
  });

  it("游客 + 已有账号的邮箱 → 切到已有账号，同一个码一次完成", async () => {
    const { app, events, accounts } = makeLogin();
    accounts.set("old@example.com", "user-old");
    const g = await newGuest(app);
    await storeCode(env.EMAIL_CODES, "old@example.com", "222222");

    const res = await verify(app, "old@example.com", "222222", `Bearer ${g.accessToken}`);
    expect(res.status).toBe(200);
    const data = await res.json<Tokens & { isNewUser: boolean }>();
    const payload = await verifyAccessToken(env.JWT_SECRET, data.accessToken);
    expect(payload.sub).toBe("user-old");
    expect(data.isNewUser).toBe(false);
    expect(await readCode(env.EMAIL_CODES, "old@example.com")).toBeNull();
    // 库不裁决：原游客的会话仍在，清理归 App
    expect((await refresh(app, g.refreshToken)).status).toBe(200);
    expect(events.find((e) => e.event === "login")).toMatchObject({
      userId: "user-old",
      continued: "switched",
    });
  });

  it("不带 Bearer → identity 没有 currentUserId，login 事件没有 continued", async () => {
    const { app, events, identities } = makeLogin();
    await storeCode(env.EMAIL_CODES, "plain@example.com", "333333");
    const res = await verify(app, "plain@example.com", "333333");
    expect(res.status).toBe(200);
    expect("currentUserId" in identities[0]).toBe(false);
    expect("continued" in events.find((e) => e.event === "login")!).toBe(false);
  });

  it("非 Bearer 的 Authorization 头视同未带", async () => {
    const { app, identities } = makeLogin();
    await storeCode(env.EMAIL_CODES, "basic@example.com", "444444");
    const res = await verify(app, "basic@example.com", "444444", "Basic dXNlcjpwYXNz");
    expect(res.status).toBe(200);
    expect("currentUserId" in identities[0]).toBe(false);
  });

  it.each([
    ["伪造的 token", async () => "not-a-jwt"],
    ["空 token", async () => ""],
    [
      "别的密钥签的 token",
      async () => signAccessToken("another-secret-another-secret-123", "u-x", "s-x"),
    ],
    [
      "已过期的 token",
      async () => {
        const { sessionId } = await createSession(env.DB, { userId: "u-exp" });
        return signAccessToken(env.JWT_SECRET, "u-exp", sessionId, -10);
      },
    ],
    // 以下 token 本身签名有效、未过期，受保护端点会放行；验码要多查一次会话
    [
      "会话已吊销（登出或已被轮换）的 token",
      async () => {
        const { sessionId } = await createSession(env.DB, { userId: "u-revoked" });
        await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?")
          .bind(Date.now(), sessionId)
          .run();
        return signAccessToken(env.JWT_SECRET, "u-revoked", sessionId);
      },
    ],
    [
      "会话已过期的 token",
      async () => {
        const { sessionId } = await createSession(env.DB, {
          userId: "u-old",
          expiresAt: Date.now() - 1000,
        });
        return signAccessToken(env.JWT_SECRET, "u-old", sessionId);
      },
    ],
    ["会话不存在的 token", async () => signAccessToken(env.JWT_SECRET, "u-x", "no-such-session")],
    [
      "sub 与会话归属不符的 token",
      async () => {
        const { sessionId } = await createSession(env.DB, { userId: "u-owner" });
        return signAccessToken(env.JWT_SECRET, "u-other", sessionId);
      },
    ],
  ])("%s → 401，码不焚、不计错误次数、不调钩子", async (_name, makeToken) => {
    const { app, events, identities } = makeLogin();
    await storeCode(env.EMAIL_CODES, "keep@example.com", "555555");
    const token = await makeToken();
    const before = await sessionCount();

    const res = await verify(app, "keep@example.com", "555555", `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Invalid token" });
    expect(await readCode(env.EMAIL_CODES, "keep@example.com")).toMatchObject({
      code: "555555",
      attempts: 0,
    });
    expect(identities).toHaveLength(0);
    expect(await sessionCount()).toBe(before);
    expect(events.map((e) => e.event)).toEqual(["code_verify_rejected"]);

    // 刷新令牌后用同一个码重试即可
    const g = await newGuest(app);
    const retry = await verify(app, "keep@example.com", "555555", `Bearer ${g.accessToken}`);
    expect(retry.status).toBe(200);
  });

  it("查会话时数据库出错 → 500 而不是 401，码不焚", async () => {
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("FROM sessions WHERE id")) throw new Error("D1_ERROR: timeout");
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { app, identities, events } = makeLogin({ db });
    const { sessionId } = await createSession(env.DB, { userId: "u-db" });
    const token = await signAccessToken(env.JWT_SECRET, "u-db", sessionId);
    await storeCode(env.EMAIL_CODES, "db@example.com", "777777");

    const res = await verify(app, "db@example.com", "777777", `Bearer ${token}`);
    expect(res.status).toBe(500);
    expect(await readCode(env.EMAIL_CODES, "db@example.com")).toMatchObject({ code: "777777", attempts: 0 });
    expect(identities).toHaveLength(0);
    expect(events.map((e) => e.event)).not.toContain("code_verify_rejected");
  });

  it.each(["bearer", "BEARER", "BeArEr"])("方案名 %s 不分大小写，照样绑定", async (scheme) => {
    const { app, identities } = makeLogin();
    const g = await newGuest(app);
    await storeCode(env.EMAIL_CODES, "case@example.com", "666666");
    const res = await verify(app, "case@example.com", "666666", `${scheme} ${g.accessToken}`);
    expect(res.status).toBe(200);
    expect(identities[0].currentUserId).toBe(g.userId);
  });

  it("Bearer 有效但验证码错 → 走原有的错误分支", async () => {
    const { app } = makeLogin();
    const g = await newGuest(app);
    await storeCode(env.EMAIL_CODES, "wrong@example.com", "666666");
    const res = await verify(app, "wrong@example.com", "000000", `Bearer ${g.accessToken}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_code" });
    expect(await readCode(env.EMAIL_CODES, "wrong@example.com")).toMatchObject({ attempts: 1 });
  });

  it("不读 currentUserId 的消费方：带 Bearer 也只是普通登录", async () => {
    const { app } = makeLogin({ onVerified: () => ({ userId: "u-fixed" }) });
    const g = await newGuest(app);
    await storeCode(env.EMAIL_CODES, "legacy@example.com", "777777");
    const res = await verify(app, "legacy@example.com", "777777", `Bearer ${g.accessToken}`);
    expect(res.status).toBe(200);
    const { accessToken } = await res.json<Tokens>();
    expect((await verifyAccessToken(env.JWT_SECRET, accessToken)).sub).toBe("u-fixed");
  });
});
