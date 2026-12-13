// 母本为 Tono-Server src/auth/handler.ts（第 1 步平移）；第 2 步钩子化：
// 用户语义（users upsert / 试用 / /me）经 onVerified 移回 App 侧，
// 事件出口接 onEvent，refreshTtlMs / accessTtlSeconds 可配生效。
import { Hono } from "hono";
import {
  generateCode,
  storeCode,
  readCode,
  deleteCode,
  incrementAttempts,
  MAX_ATTEMPTS,
} from "./code.js";
import {
  sendCodeEmail,
  resolveEmailLocale,
  warnEmailConfigOnce,
} from "./email.js";
import {
  checkSendRateLimit,
  recordSend,
  checkGuestRateLimit,
  recordGuest,
} from "./rate_limit.js";
import {
  createSession,
  hashRefreshToken,
  findSession,
  rotateSession,
  revokeFamily,
  tryRescueSession,
  revokeSession,
  revokeAllForUser,
} from "./session.js";
import { signAccessToken, verifyAccessToken, ACCESS_TTL_SECONDS } from "./token.js";
import { createAuthMiddleware, type AuthVariables } from "./middleware.js";
import { logEvent } from "./log.js";
import { createTracker, clientOf, clientRequestMeta, type StatEvent } from "./stats.js";
import { trimmedField } from "./body.js";
import { matchDemoAccount } from "./demo_account.js";
import { registerGithubOauth } from "./plugins/github.js";
import { registerAccountDeletion } from "./account.js";
import type { GuestResult, LoginConfig, VerifiedResult } from "./config.js";

export function createAuthApp<TEnv>(
  getConfig: (env: TEnv) => LoginConfig,
  basePath: string
) {
  const authMiddleware = createAuthMiddleware(getConfig);
  const auth = new Hono<{ Variables: AuthVariables }>().basePath(basePath);
  const cfg = (c: { env: unknown }) => getConfig(c.env as TEnv);
  const emit = (c: { env: unknown }) => cfg(c).onEvent ?? logEvent;
  // 统计事件统一出口：内部先喂 onEvent（形态与 1.3.0 一致），再异步写埋点库
  const track = createTracker(getConfig);
  const accessTtl = (c: { env: unknown }) =>
    cfg(c).jwt.accessTtlSeconds ?? ACCESS_TTL_SECONDS;
  const sessionExpiry = (c: { env: unknown }) => {
    const ttl = cfg(c).session?.refreshTtlMs ?? null;
    // == null 而非 truthiness：0 是数值语义的「立即过期」，不是「不过期」
    return ttl == null ? null : Date.now() + ttl;
  };

  auth.post("/code/send", async (c) => {
    const body = await c.req
      .json<{ email?: string; locale?: unknown }>()
      .catch(() => ({} as { email?: string; locale?: unknown }));
    const raw = trimmedField(body.email).toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(raw)) {
      return c.json({ error: "invalid_email" }, 400);
    }

    // 演示账号（见 demo_account.ts）：码为固定值且不真实发信，其余与常规一致。
    // 解析放在限流之前，撞限流的演示流量才带得上 demo 标
    const demo = matchDemoAccount(cfg(c), raw);

    const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
    const rl = await checkSendRateLimit(cfg(c).kv, raw, ip);
    if (!rl.allowed) {
      // 命中限流不只是滥用信号，更是「用户发不出码」的体验问题——分层记录才知道
      // 是自己手快（cooldown）还是真被挡住（email / ip 窗口）
      track(c, {
        event: "rate_limited",
        outcome: rl.layer,
        meta: { endpoint: "code_send", ...(demo ? { demo: true } : {}) },
      });
      return c.json(
        { error: "too_many_requests", retryAfterSeconds: rl.retryAfterSeconds },
        429
      );
    }

    const code = demo?.code ?? generateCode();
    const emitEvent = emit(c);
    warnEmailConfigOnce(cfg(c).email, emitEvent);
    const locale = resolveEmailLocale(cfg(c).email, body.locale);
    if (demo === null) {
      try {
        await sendCodeEmail(cfg(c).email, raw, code, locale.locale);
      } catch (err) {
        // 错误形态由消费方的 send 决定，原样存串，不在库里解析
        track(c, { event: "code_send_failed", meta: { message: String(err) } });
        return c.json({ error: "internal" }, 500);
      }
    }
    // 静默回落意味着「为什么收到英文邮件」在别处查不出来，故选中语言必须留痕
    track(c, {
      event: "code_sent",
      meta: {
        ...(demo ? { demo: true } : {}),
        locale: {
          resolved: locale.locale,
          ...(locale.requested ? { requested: locale.requested } : {}),
          ...(locale.fallback ? { fallback: true } : {}),
        },
      },
    });

    await storeCode(cfg(c).kv, raw, code);
    await recordSend(cfg(c).kv, raw, ip);
    return c.json({ cooldownSeconds: 60 }, 200);
  });

  auth.post("/code/verify", async (c) => {
    const body = await c.req
      .json<{ email?: string; code?: string }>()
      .catch(() => ({} as { email?: string; code?: string }));
    const email = trimmedField(body.email).toLowerCase();
    const code = trimmedField(body.code);

    // 带着已有会话验码（3.2.0，docs/guest-design.md）：把会话的 userId 交给 onVerified 裁决
    // 「绑到当前账号」还是「切到已有账号」。带了 Bearer 就必须有效，且**在读码之前判**——
    // 静默忽略坏 token 会把「想绑定」悄悄变成「另建新号」，旧账号上的权益就此成孤儿；
    // 先判则码不焚、不计错误次数，客户端刷新令牌后可用同一个码重试。
    // 非 Bearer 的 Authorization 头视同未带：3.1.0 不读这个头，行为保持一致。
    // 方案名不分大小写（RFC 9110）：这里认不出来不是报错而是静默按未带处理，代价是绑定悄悄丢失。
    // 裸 "Bearer"（token 为空，头值尾部空白会被运行时裁掉）按坏 token 处理，不当作未带。
    let currentUserId: string | undefined;
    const authorization = c.req.header("Authorization");
    if (authorization !== undefined && /^bearer(\s|$)/i.test(authorization)) {
      const reject = () => {
        // 不记成 code_verify 的失败：码没被验，客户端会刷新令牌后自动重试
        track(c, { event: "code_verify_rejected", outcome: "invalid_session" });
        return c.json({ error: "Invalid token" }, 401);
      };
      let sub: string;
      let sid: unknown;
      try {
        const payload = await verifyAccessToken(
          cfg(c).jwt.secret,
          authorization.slice(6).trim()
        );
        if (typeof payload.sub !== "string" || !payload.sub) throw new Error("no sub");
        ({ sub, sid } = payload);
      } catch {
        return reject();
      }
      // 比受保护端点多查一次会话：那边 access token 只在有效期内放行读写，泄露的后果随过期而止；
      // 这里它决定邮箱绑到哪个账号，是永久性的。已登出、已轮换或已过期的会话不能再充当「当前账号」。
      // 查询放在 try 外：D1 出错是服务端故障，照常抛成 500，不能说成令牌无效引客户端去刷新。
      const session = typeof sid === "string" ? await findSession(cfg(c).db, sid) : null;
      if (
        !session ||
        session.user_id !== sub ||
        session.revoked_at !== null ||
        (session.expires_at !== null && session.expires_at <= Date.now())
      ) {
        return reject();
      }
      currentUserId = sub;
    }

    // 演示账号在 verify 无任何行为分叉；仅给事件补 meta.demo，
    // 否则审核员的登录会混进真实登录漏斗（code_verify 不带 userId，事后剔不掉）
    const isDemo = matchDemoAccount(cfg(c), email) !== null;
    const t = (e: StatEvent) =>
      track(c, isDemo ? { ...e, meta: { ...e.meta, demo: true } } : e);

    const stored = await readCode(cfg(c).kv, email);
    if (!stored) {
      // 过期、已焚、从未发过、已用过——在 KV 层都表现为读不到，无法再分（C3 口径）
      t({ event: "code_verify", outcome: "code_not_found" });
      return c.json({ error: "code_expired" }, 400);
    }

    if (stored.code !== code) {
      const attempts = await incrementAttempts(cfg(c).kv, email, stored);
      if (attempts >= MAX_ATTEMPTS) {
        await deleteCode(cfg(c).kv, email);
        t({ event: "code_verify", outcome: "too_many_attempts" });
        return c.json({ error: "too_many_attempts" }, 429);
      }
      t({ event: "code_verify", outcome: "invalid_code" });
      return c.json({ error: "invalid_code" }, 400);
    }

    await deleteCode(cfg(c).kv, email);

    const userAgent = c.req.header("User-Agent") ?? undefined;
    const ip = c.req.header("CF-Connecting-IP") ?? undefined;

    // 用户语义（建号/试用/档案）全部在 App 侧钩子内完成；
    // 钩子失败 → 500（码已焚，重新发码），会话在钩子成功后才创建。
    let verified: VerifiedResult;
    try {
      verified = await cfg(c).onVerified({
        email,
        provider: "email",
        ...(currentUserId !== undefined ? { currentUserId } : {}),
        requestMeta: { ip, userAgent, ...clientRequestMeta(clientOf(c)) },
      });
    } catch {
      t({ event: "code_verify", outcome: "internal" });
      return c.json({ error: "internal" }, 500);
    }

    // 带 Bearer 时旧会话不动：响应丢了客户端还握着旧令牌，吊销它只会把人被动登出
    const { sessionId, refreshToken } = await createSession(cfg(c).db, {
      userId: verified.userId,
      userAgent,
      ip,
      expiresAt: sessionExpiry(c),
    });

    const accessToken = await signAccessToken(
      cfg(c).jwt.secret,
      verified.userId,
      sessionId,
      accessTtl(c)
    );

    t({ event: "code_verify", outcome: "ok" });
    // 「登录成功」的唯一口径落点：客户端拿到 token 对。GitHub 轨的同名事件在
    // /oauth/exchange 发（那里才是客户端真正拿到 token 的时刻）。
    t({
      event: "login",
      provider: "email",
      userId: verified.userId,
      ...(verified.isNewUser !== undefined ? { isNewUser: verified.isNewUser } : {}),
      // 库不裁决绑定还是切换，只如实记下钩子返回的是不是同一个人
      ...(currentUserId !== undefined
        ? { meta: { continued: verified.userId === currentUserId ? "same" : "switched" } }
        : {}),
    });

    return c.json({
      accessToken,
      refreshToken,
      ...(verified.user !== undefined ? { user: verified.user } : {}),
      ...(verified.isNewUser !== undefined ? { isNewUser: verified.isNewUser } : {}),
    });
  });

  // 无凭证建会话（3.2.0，docs/guest-design.md）。提供 onGuest 后才启用。
  // 不幂等：丢回执后重试会多建一个账号，它没有凭证指向、也没有权益，由 App 清理。
  auth.post("/guest", async (c) => {
    const onGuest = cfg(c).onGuest;
    if (!onGuest) return c.json({ error: "not_configured" }, 404);

    const ip = c.req.header("CF-Connecting-IP") ?? undefined;
    const rl = await checkGuestRateLimit(cfg(c).kv, ip ?? "unknown");
    if (!rl.allowed) {
      track(c, { event: "rate_limited", outcome: rl.layer, meta: { endpoint: "guest" } });
      return c.json(
        { error: "too_many_requests", retryAfterSeconds: rl.retryAfterSeconds },
        429
      );
    }

    const userAgent = c.req.header("User-Agent") ?? undefined;
    let guest: GuestResult;
    try {
      guest = await onGuest({
        requestMeta: { ip, userAgent, ...clientRequestMeta(clientOf(c)) },
      });
    } catch {
      track(c, { event: "guest_session", outcome: "internal" });
      return c.json({ error: "internal" }, 500);
    }

    const { sessionId, refreshToken } = await createSession(cfg(c).db, {
      userId: guest.userId,
      userAgent,
      ip,
      expiresAt: sessionExpiry(c),
    });
    const accessToken = await signAccessToken(
      cfg(c).jwt.secret,
      guest.userId,
      sessionId,
      accessTtl(c)
    );
    // 成功才计数：钩子失败不该消耗用户的额度。计数失败不连累请求——账号与会话已经建好，
    // 这时报错只会让客户端重试、再多建一个账号（KV 同一个键每秒只许写一次，同 IP 并发时会撞上）
    await recordGuest(cfg(c).kv, ip ?? "unknown").catch(() => {});

    // 不发 login：游客建号不是登录，混进去会抬高登录漏斗与新增用户数
    track(c, { event: "guest_session", outcome: "ok", userId: guest.userId });

    return c.json({
      accessToken,
      refreshToken,
      ...(guest.user !== undefined ? { user: guest.user } : {}),
    });
  });

  auth.post("/refresh", async (c) => {
    const body = await c.req
      .json<{ refreshToken?: string }>()
      .catch(() => ({} as { refreshToken?: string }));
    const token = trimmedField(body.refreshToken);
    if (!token) {
      track(c, { event: "refresh", outcome: "invalid", meta: { reason: "missing_token" } });
      return c.json(
        { error: "invalid_refresh_token", reason: "missing_token" },
        401
      );
    }

    const sessionId = await hashRefreshToken(token);
    const row = await findSession(cfg(c).db, sessionId);
    if (!row) {
      track(c, {
        event: "refresh",
        outcome: "invalid",
        meta: { reason: "session_not_found" },
      });
      return c.json(
        { error: "invalid_refresh_token", reason: "session_not_found" },
        401
      );
    }

    if (row.revoked_at !== null) {
      // 已轮换的 token 被再次提交：可能是"丢回执的诚实重试"，先尝试救活。
      const userAgent = c.req.header("User-Agent") ?? undefined;
      const ip = c.req.header("CF-Connecting-IP") ?? undefined;
      const rescue = await tryRescueSession(
        cfg(c).db,
        row,
        { userAgent, ip },
        sessionExpiry(c)
      );
      if (rescue.status === "rescued") {
        track(c, {
          event: "refresh",
          outcome: "rescued",
          userId: row.user_id,
          meta: { familyId: row.family_id },
          hookOnly: { ip: ip ?? null },
        });
        const accessToken = await signAccessToken(
          cfg(c).jwt.secret,
          row.user_id,
          rescue.session.sessionId,
          accessTtl(c)
        );
        return c.json({ accessToken, refreshToken: rescue.session.refreshToken });
      }
      // 救活不成立 → 判定真重用，撤销整条会话链。guardrail 与 not_eligible 分开记录。
      await revokeFamily(cfg(c).db, row.family_id);
      track(c, {
        event: "refresh",
        outcome:
          rescue.status === "guardrail" ? "guardrail_revoked" : "reuse_revoked",
        userId: row.user_id,
        meta: { familyId: row.family_id },
        hookOnly: { ip: ip ?? null },
      });
      return c.json(
        { error: "invalid_refresh_token", reason: "session_revoked" },
        401
      );
    }

    if (row.expires_at !== null && row.expires_at <= Date.now()) {
      track(c, {
        event: "refresh",
        outcome: "invalid",
        userId: row.user_id,
        meta: { reason: "session_expired" },
      });
      return c.json(
        { error: "invalid_refresh_token", reason: "session_expired" },
        401
      );
    }

    const userAgent = c.req.header("User-Agent") ?? undefined;
    const ip = c.req.header("CF-Connecting-IP") ?? undefined;
    const next = await rotateSession(
      cfg(c).db,
      sessionId,
      { userAgent, ip },
      sessionExpiry(c)
    );
    if (!next) {
      track(c, {
        event: "refresh",
        outcome: "invalid",
        userId: row.user_id,
        meta: { reason: "rotate_failed" },
      });
      return c.json(
        { error: "invalid_refresh_token", reason: "rotate_failed" },
        401
      );
    }

    const accessToken = await signAccessToken(
      cfg(c).jwt.secret,
      row.user_id,
      next.sessionId,
      accessTtl(c)
    );

    // 成功续期此前不发事件，救活率（F2）因此一直没有分母
    track(c, {
      event: "refresh",
      outcome: "ok",
      userId: row.user_id,
      meta: { familyId: row.family_id },
    });

    return c.json({ accessToken, refreshToken: next.refreshToken });
  });

  auth.delete("/sessions", authMiddleware, async (c) => {
    const sessionId = c.get("sessionId");
    if (!sessionId) return c.json({ error: "unauthorized" }, 401);
    await revokeSession(cfg(c).db, sessionId);
    // 主动登出与「被轮换而作废」在 sessions 表里长得很像，只有事件能干净区分
    track(c, { event: "session_revoked", outcome: "current", userId: c.get("userId") });
    return c.body(null, 204);
  });

  auth.delete("/sessions/all", authMiddleware, async (c) => {
    const userId = c.get("userId");
    await revokeAllForUser(cfg(c).db, userId);
    track(c, { event: "session_revoked", outcome: "all", userId });
    return c.body(null, 204);
  });

  registerGithubOauth(auth, getConfig, basePath);
  registerAccountDeletion(auth, getConfig, authMiddleware);

  return auth;
}
