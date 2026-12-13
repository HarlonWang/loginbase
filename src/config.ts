import type { EmailConfig } from "./email.js";

// onVerified：库与 App 的唯一用户语义边界。身份确认成功后调用；
// 返回的 isNewUser / user 原样透传进 verify / oauth exchange 响应。
// 抛错 → 500 internal（验证码已焚；会话在钩子成功后才创建，不留孤儿 session）。
export interface VerifiedIdentity {
  email: string;
  provider: "email" | "github";
  providerUserId?: string;
  /**
   * OAuth provider 的公开档案（GitHub = /user 响应裁剪到建档白名单：
   * id/login/name/email/avatar_url/bio/html_url/company/location/blog/
   * twitter_username/created_at），供 App 建档取资料；email provider 恒缺省。
   * 认证视图的敏感字段（私有统计、2FA 状态等）在库边界内剔除。
   */
  providerProfile?: unknown;
  /**
   * OAuth provider 的 access token（1.2.0 起）。库**只透传、不存储、不再分发**——
   * 第三方 API 凭据是各 App 的产品决策，不属登录底座（见 docs/design.md 定位边界）。
   * GitHub OAuth App 的 token 不过期，用户撤销授权才失效。email provider 恒缺省。
   */
  providerAccessToken?: string;
  /**
   * provider 返回的全部**已验证**邮箱，归一化小写（1.2.0 起）。`email` 是其中
   * 选定的主锚点（primary+verified 优先）；App 可用整个列表做账号对账——GitHub 上
   * 挂了多个验证邮箱、其中之一才是 App 账号邮箱的用户，只比对 `email` 会被误判为新人。
   */
  verifiedEmails?: string[];
  /**
   * 验码请求带了有效会话时，该会话的 userId（3.2.0 起，仅 email provider）。
   * 这只是「调用方此刻以谁的身份在线」的事实，采不采纳由 App 决定——典型用法是
   * 该用户还没有邮箱时把 `email` 绑到它身上并原样返回它，否则忽略。
   * 出现的前提是调用方同时证明了两件事：持有该会话的令牌、能收到该邮箱的验证码。
   * **不要用它覆盖已有邮箱。**
   */
  currentUserId?: string;
  requestMeta: RequestMeta;
}

/**
 * 请求侧元数据。`clientVersion` / `clientPlatform` 是客户端结构化上报的标识
 * （docs/protocol.md「客户端标识」节，1.9.0 起），不是从 userAgent 解析的；不带即缺席。
 */
export interface RequestMeta {
  ip?: string;
  userAgent?: string;
  clientVersion?: string;
  clientPlatform?: string;
}

export interface VerifiedResult {
  userId: string;
  isNewUser?: boolean;
  user?: unknown;
}

export type OnVerified = (
  identity: VerifiedIdentity
) => Promise<VerifiedResult> | VerifiedResult;

/**
 * onLinked：**已登录用户绑定第二身份**的语义出口（1.2.0 起）。
 * 与 onVerified 方向相反——onVerified **返回** userId（用外部身份换会话），
 * onLinked **接收** userId（用已有会话认领外部身份）；不建会话、不发 token。
 */
export interface LinkedIdentity {
  /** 当前登录用户，来自 link/start 的 Bearer 校验并存于 state；绝不接受客户端传入 */
  userId: string;
  provider: "github";
  providerUserId: string;
  /**
   * link 时 userId 已确定，email 只是附加信息——provider 未给也**不构成失败**
   * （与 onVerified 不同：那里 email 是账号锚点，缺了就无法找号建号）。
   */
  email?: string;
  verifiedEmails?: string[];
  providerProfile?: unknown;
  providerAccessToken?: string;
  requestMeta: RequestMeta;
}

/**
 * 冲突用返回值而非抛错表达：「该外部身份已属他人」是预期业务结果，不是异常
 * （抛错留给真异常 → `internal`）。库不裁决冲突——拒绝/换绑/重复绑定是否幂等
 * 全由 App 决定，库只把 `reason` 映射成回跳参数。
 * `reason` 须为 `[A-Za-z0-9_]{1,64}`，否则回落为 `internal`（回跳 URL 卫生）。
 */
export type LinkResult = { ok: true } | { ok: false; reason: string };

export type OnLinked = (
  identity: LinkedIdentity
) => Promise<LinkResult> | LinkResult;

/**
 * onGuest：**无凭证建号**的语义出口（3.2.0 起）。提供后才启用 `POST /guest`
 * （未提供 → 404 not_configured，与 onLinked 同为默认关闭、显式启用）。
 *
 * 库不知道什么是「游客」：它只是给钩子返回的 userId 建一条普通会话。账号有没有邮箱、
 * 未付费的游客给什么权益、何时清理，全由 App 裁决（docs/guest-design.md）。
 * 抛错 → 500 internal；会话在钩子成功后才创建，不留孤儿 session。
 */
export interface GuestContext {
  requestMeta: RequestMeta;
}

export interface GuestResult {
  userId: string;
  /** 原样透传进响应，形状归 App 所有（同 VerifiedResult.user） */
  user?: unknown;
}

export type OnGuest = (ctx: GuestContext) => Promise<GuestResult> | GuestResult;

/**
 * 账号删除（3.1.0 起）。提供后才启用 `/account/delete/code` 与 `/account/delete`
 * （未提供 → 404 not_configured，与 onLinked 同为默认关闭、显式启用）。
 *
 * 库只管两件事：用发往账号邮箱的删号验证码确认本人，以及删掉自己的 `sessions` 行。
 * 账号存不存在、能不能删、删哪些数据，全由 App 裁决——与 onVerified 同一条边界。
 */
export interface AccountDeletionConfig {
  /**
   * userId → 账号邮箱，删号验证码发往这里（库没有用户表，只能问 App）。
   * 返回 null = 账号已不存在 → 404 account_not_found。
   */
  emailOf: (userId: string) => Promise<string | null> | string | null;
  /**
   * 可选前置检查（如「有生效中的订阅，先去取消」），发码与删除前各跑一次：
   * 发码前跑是为了不让用户收了码才被拒。拒绝原因经 `reason` 原样回给客户端，
   * 须为 `[A-Za-z0-9_]{1,64}`，否则回落为 `blocked`。
   */
  check?: (userId: string) => Promise<DeletionCheck> | DeletionCheck;
  /**
   * 删除 App 侧数据。验证码通过后、库删会话前调用；抛错 → 500 internal，
   * 会话不动（码已焚，重新发码即可重试），故实现须可重入。
   */
  onDelete: (ctx: DeletionContext) => Promise<void> | void;
}

export type DeletionCheck = { ok: true } | { ok: false; reason: string };

export interface DeletionContext {
  userId: string;
  /** emailOf 返回、验证码所发往的邮箱（已归一化小写） */
  email: string;
  requestMeta: RequestMeta;
}

// onEvent：结构化事件出口（refresh 的 rescued / reuse_revoked / guardrail_revoked 等），
// 默认实现为单行 JSON console.log（配合 Workers Logs）。字段永不含 token/code 明文。
export type OnEvent = (event: Record<string, unknown>) => void;

export interface GithubSocialConfig {
  clientId: string;
  clientSecret: string;
  /**
   * OAuth 回跳 deepLink 白名单，如 ["trendingai://auth"]。
   * 结构化匹配：scheme + host 精确一致，path 允许前缀扩展（防开放重定向）。
   */
  allowedRedirects: string[];
  /** GitHub OAuth App 注册的回调地址；缺省由请求 origin + basePath 推导 */
  callbackUrl?: string;
  /**
   * authorize 的 scope，默认 `user:email`——取 primary+verified 邮箱的最小集。
   * 需要额外能力的消费方自配，如 TrendingAI 的 `"user:email public_repo"`
   * （star 写操作要求 public_repo）。scope 越大授权页越吓人，按需给。
   */
  scope?: string;
}

export interface LoginConfig {
  db: D1Database;
  kv: KVNamespace;
  jwt: {
    secret: string;
    /** access token TTL，默认 3600s */
    accessTtlSeconds?: number;
  };
  email: EmailConfig;
  session?: {
    /** refresh 会话滑动过期（每次轮换重新起算）；null/缺省 = 不过期 */
    refreshTtlMs?: number | null;
  };
  /**
   * 登录统计（方案见 docs/stats-design.md）。事件写进 eventbase 的 `events` 表，
   * 与客户端埋点合表——漏斗的服务端段与客户端段因此才拼得起来。
   *
   * 不配 `stats` 即完全不写统计。代价（忘配、或未对埋点库执行迁移）由 stats.ts
   * 的三条 fail-safe 兜住：异常吞掉、异步写、首次失败告警一次。
   */
  stats?: {
    /** 埋点库 binding（eventbase 的 `events` 表所在的 D1） */
    db: D1Database;
    /** 默认 true；置 false 则一条统计都不写 */
    enabled?: boolean;
  };
  /**
   * 应用商店审核用的演示账号（Play 与 App Store 共用一个）：命中该邮箱时
   * `/code/send` 不真实发信、验证码恒为该固定值；其余一切（限流、存码、
   * verify、建会话）与常规账号完全一致。动因：无密码登录交不出商店要的
   * 静态凭据，TrendingAI 1.4.1 因此被 Play 拒过。**未配置即完全不存在这条路径。**
   *
   * 该码等同这个账号的永久密码：**必须走 secret、不得入库**，且**不能用真实
   * 用户的邮箱**（否则谁拿到码就能登进那个真人的账号）。
   */
  demoAccount?: {
    /** 比对时 trim + 转小写 */
    email: string;
    /** 与真码同形（6 位数字），客户端才无需特判；trim 后非 6 位数字视同未配置 */
    code: string;
  };
  onVerified: OnVerified;
  /** 提供后才启用 link 端点（未提供 → 404 not_configured，默认关闭、显式启用） */
  onLinked?: OnLinked;
  /** 提供后才启用 `POST /guest`（未提供 → 404 not_configured） */
  onGuest?: OnGuest;
  accountDeletion?: AccountDeletionConfig;
  onEvent?: OnEvent;
  socials?: { github?: GithubSocialConfig };
}

export interface CreateLoginOptions {
  /** 路由前缀，默认 "/auth"。静态选项（Hono app 构建期即需要），不进 env-依赖的 config。 */
  basePath?: string;
}

// Workers 的 binding 只在请求期以 env 出现，模块顶层拿不到；resolver 让库在
// 请求时取配置，并按 env 对象记忆化（同一 isolate 内 env 恒定，WeakMap 即缓存）。
export function memoizeResolver<TEnv>(
  resolve: (env: TEnv) => LoginConfig
): (env: TEnv) => LoginConfig {
  const cache = new WeakMap<object, LoginConfig>();
  return (env: TEnv): LoginConfig => {
    if (typeof env !== "object" || env === null) return resolve(env);
    const cached = cache.get(env);
    if (cached) return cached;
    const cfg = resolve(env);
    cache.set(env, cfg);
    return cfg;
  };
}
