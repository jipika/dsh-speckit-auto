/**
 * dsh-speckit-auto — Host half.
 *
 * 一个布尔开关控制一段条件系统提示：
 *   auto = false（默认）→ section 求值为空串，dsh-system-prompt 渲染时过滤，
 *                          提示词零痕迹，speckit 维持显式 /speckit* 触发。
 *   auto = true         → 注入「Speckit 自动模式」策略段：模型自己判定请求
 *                          规模，够格的自动加载 speckit skill 走全流程，
 *                          按需创建/修订规格工件，免逐步确认。
 *
 * 本插件不注册任何 skill/命令 —— 流程本体全部来自 dsh-specify-lite 的
 * 8 个 speckit skill；这里只管「什么时候想起用它」。停用 specify-lite
 * 而开着本开关时，策略段仍在但模型找不到 skill，会按普通方式干活（降级无害）。
 *
 * 读写通道与 dsh-reply-style 同构：
 *   - Config.auto 带 .volatile()，客户端 ctx.configForms 按 entry id
 *     （= dsh-speckit-auto）读写，落 profile patch 层；
 *   - section.text 每次组装实时 read(config.auto)，改开关下一条消息即生效，
 *     不用重启、不重建 fiber；
 *   - settings.configure({ auto:false }) 关掉插件页自动表单，避免同一个
 *     开关出现两遍（设置→通用那行是唯一入口）。
 *
 * 回滚：删 profile patch 里 dsh-speckit-auto 的 insert 块 + 依赖行，重启。
 */

import Schema from "@deepseek-ai/schemastery";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readSpecState, readState } from "./state.js";
import { ACTIVATION_KEY, applyActivation, initialActivation } from "./activation.js";
import {
  buildContextReminder,
  createNoticeMessage,
  evaluateStopGuard,
  recordTurnEvent,
} from "./reminder.js";

export const name = "dsh-speckit-auto";
export const inject = ["systemPrompt", "sessionProjections"];

const STATE_CHANNEL = "/dsh-speckit-auto";
const STATE_METHOD = "state";
/** specify-lite 的包名；workflow.js 从它解析，绝不复制其代码。 */
const WORKFLOW_PKG = "@marcsierszen/dsh-specify-lite/workflow";

const SECTION_NAME = "speckit-auto:policy";
const PROGRESS_CONTEXT_NAME = "speckit-auto:progress";
const PROGRESS_CONTEXT_ORDER = 122;

// 尾区段：10420 与 dsh-reply-style 的 reply-style:voice 同号。宿主同 order
// 按 name 码位排序（system-prompt/src/index.ts:69-70 "Equal orders use
// code-unit name order"），'s' > 'r'，本段排在回复风格之后 —— 流程策略
// 贴生成端，风格段在前不冲突。
const SECTION_ORDER = 10420;

export const Config = Schema.object({
  auto: Schema.boolean()
    .default(false)
    .volatile()
    .description("Speckit 自动模式：开启后够规模的开发请求自动走规格流程；关闭时不注入任何内容"),
});

/** volatile 字段求值后是带 get() 的包装对象；解包即读到当前值。 */
const read = (value) =>
  value && typeof value === "object" && typeof value.get === "function" ? value.get() : value;

// 策略正文。边界刻意写死：
//   - 只对「开发实现类」请求生效，闲聊/问答/纯分析不碰（对齐全局规则的
//     「描述问题给评估就停」）；
//   - 规模阈值给正反例，堵住「一切改动都出文书」的过度触发；
//   - 全自动 = 免流程内逐步确认，但不豁免全局规则的破坏性动作红线；
//   - 强制状态闭环：做了规划/实现后必须勾选 tasks.md 并写 Verification；
//   - 用户显式说不要流程时立即让路（用户指令 > 本段）。
const POLICY = `Speckit 自动模式（已开启）：门槛看改动规模，不看"是不是新功能"。
- 先估规模，再决定走不走流程。默认不走：小功能不要走完整流程。
- 不走流程（直接做，最多回一句话说明）：单文件或少量文件内的增删改；参数、阈值、文案、样式、颜色、间距、开关默认值的调整；修单个明显的 bug；加一个小按钮/小字段/小接口；改配置、改注释、重命名；纯问答、分析、解释、闲聊。判据是"一次改动能说清、不需要留下设计决策记录"。
- 走流程（不点名也主动加载 speckit 系列 skill，顺序 specify → plan → tasks → implement，analyze 在实现前自查一遍；项目没有 .speckit/ 或 specs/ 目录就按需创建，不用先问）：跨多个模块/文件且互相牵连的改动；有真实取舍需要留档（接口形状、数据模型、迁移、权限边界、协议/契约变更）；改动会影响已上线的行为或多人协作的约定；需求本身还模糊、需要先澄清清楚再动手。
- 拿不准时默认走轻路线：直接做，并在回复末尾用一行说明"这次没走规格流程，理由是<一两句>"。宁可少出文书，也不要把小改动拖成流程。
- 已经存在对应 feature 规格、且本次请求落在该规格范围内的：读盘后在原规格上改，按需修订 spec/plan/tasks 再实现，别另起炉灶；存在规格但本次是小改动时，直接改并在回复里说明"未更新规格，因为<理由>"。
- 强制状态闭环（做了规划就必须标记完成，禁止只写代码不更新 tasks.md）：进入 Speckit 流程后，每实现并验证通过一项任务，立即将 specs/<feature>/tasks.md 对应 \`- [ ] Txxx\` 改为 \`- [x] Txxx\`；全部任务完成且验证通过后，必须在 \`## Verification\` 下写入完整通过的 JSON 验证记录（\`"scope": {"kind": "full", "tasks": []}\`、\`"overallResult": "pass"\`，记录真实跑过的命令与 exitCode 0），并用 \`derive-stage\` 确认为 \`complete\`。若有任务因阻塞或待用户验收暂未完成，保留 \`- [ ]\`、按需写 \`partial\` 验证并在回复中明确列出未完成项及原因。
- 流程内工件的创建与修订视为已授权，不逐次征求确认；但破坏性动作（删文件、重写他人内容、外部发布）仍守全局规则。用户在当前请求里明确说"直接改/别走流程"时立即照办，本段让路。
- 汇报保持简短：说清改了什么、有没有走规格流程即可，别把工件全文贴进回复。`;

// Load the installed workflow; a missing optional UI dependency must not affect the policy.
let workflow;
let unavailableUntil = 0;
async function loadWorkflow() {
  if (workflow || Date.now() < unavailableUntil) return workflow;
  const bases = [import.meta.url];
  if (process.env.DSH_PROFILE_DIR) bases.push(join(process.env.DSH_PROFILE_DIR, "package.json"));
  for (const base of bases) {
    try {
      const path = createRequire(base).resolve(WORKFLOW_PKG);
      workflow = await import(pathToFileURL(path).href);
      return workflow;
    } catch { /* UI remains unavailable; try the other resolution base. */ }
  }
  unavailableUntil = Date.now() + 30000;
  return undefined;
}

const MAX_RPC_BODY_BYTES = 64 * 1024;
const ENDPOINT_SEGMENT_RE = /^[A-Za-z0-9_$.-]+$/;

function endpointFromPath(channel, rawUrl) {
  let pathname;
  try {
    pathname = new URL(rawUrl ?? "/", "http://127.0.0.1").pathname;
  } catch {
    return undefined;
  }
  if (!pathname.startsWith(`${channel}/`)) return undefined;
  const endpoint = pathname.slice(channel.length + 1);
  const segments = endpoint.split("/");
  if (segments.some((s) => s === "" || s === "." || s === ".." || !ENDPOINT_SEGMENT_RE.test(s))) {
    return undefined;
  }
  return endpoint;
}

function writeRpcJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function readRpcJsonBody(req, limitBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > limitBytes) {
        req.resume?.();
        finish({ kind: "too-large" });
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      try {
        finish({ kind: "ok", value: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        finish({ kind: "invalid" });
      }
    });
    req.on("error", () => finish({ kind: "invalid" }));
    req.on("aborted", () => finish({ kind: "aborted" }));
  });
}

/**
 * Mount the state RPC channel on the native Connection RPC registry when
 * supported, falling back to a direct authenticated `webServer` prefix route
 * for DSH 0.2.2-rc.5 hosts where `connection.rpc.handle()` reads
 * `owner.webServer` through a Cordis shadow context and throws
 * `cannot get property "webServer" without inject`.
 */
function mountRpcChannel(host, channel, handler) {
  try {
    const rpc = host.connection?.rpc;
    if (rpc && typeof rpc.handle === "function") {
      const release = rpc.handle(channel, handler);
      if (typeof release === "function") return release;
    }
  } catch { /* Fall through to direct authenticated webServer mount. */ }

  const webServer = host.webServer ?? host.get?.("webServer");
  const connection = host.connection ?? host.get?.("connection");
  if (!webServer || typeof webServer.register !== "function") {
    throw new Error(`dsh-speckit-auto: webServer is unavailable to mount ${channel}`);
  }
  return host.effect(() => webServer.register({
    kind: "prefix",
    path: channel,
    handler: async (req, res, passedPeer) => {
      let peer = passedPeer;
      if (!peer) {
        if (typeof connection?.admit === "function") {
          const admission = connection.admit(req);
          if (!admission || "rejection" in admission) {
            const status = admission?.rejection ?? 403;
            res.writeHead(status, { "cache-control": "no-store" });
            res.end(status === 401 ? "unauthorized" : "forbidden");
            return;
          }
          peer = admission.peer;
        } else if (typeof connection?.requestRejection === "function") {
          const rejection = connection.requestRejection(req);
          if (rejection !== undefined) {
            res.writeHead(rejection, { "cache-control": "no-store" });
            res.end(rejection === 401 ? "unauthorized" : "forbidden");
            return;
          }
          peer = { principal: { kind: "owner" } };
        } else {
          res.writeHead(403, { "cache-control": "no-store" });
          res.end("forbidden");
          return;
        }
      }

      const endpoint = endpointFromPath(channel, req.url);
      if (req.method !== "POST" || endpoint === undefined) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const mediaType = String(req.headers?.["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
      if (mediaType !== "application/json") {
        res.writeHead(415);
        res.end("content type must be application/json");
        return;
      }

      const parsed = await readRpcJsonBody(req, MAX_RPC_BODY_BYTES);
      if (parsed.kind === "aborted" || res.destroyed) return;
      if (parsed.kind === "too-large") {
        res.writeHead(413);
        res.end("request body too large");
        return;
      }
      if (parsed.kind !== "ok") {
        res.writeHead(400);
        res.end("body is not JSON");
        return;
      }
      const msg = parsed.value;
      if (!msg || typeof msg !== "object" || msg.type !== "client-request"
        || typeof msg.rpcId !== "string" || typeof msg.method !== "string") {
        const rpcId = msg && typeof msg === "object" && typeof msg.rpcId === "string" ? msg.rpcId : "invalid-request";
        writeRpcJson(res, 200, {
          type: "server-response",
          rpcId,
          result: { ok: false, error: { code: "gateway/bad-request", message: "invalid client-request message", details: { issues: [] } } },
        });
        return;
      }
      if (msg.method !== endpoint) {
        writeRpcJson(res, 200, {
          type: "server-response",
          rpcId: msg.rpcId,
          result: {
            ok: false,
            error: {
              code: "gateway/bad-request",
              message: `method ${JSON.stringify(msg.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
              details: { issues: [] },
            },
          },
        });
        return;
      }

      const abort = new AbortController();
      const onClose = () => abort.abort();
      res.once?.("close", onClose);
      try {
        const result = await handler(endpoint, msg.payload, abort.signal, peer);
        writeRpcJson(res, 200, { type: "server-response", rpcId: msg.rpcId, result });
      } catch (error) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(500);
          res.end(`handler failure: ${String(error)}`);
        }
      } finally {
        res.off?.("close", onClose);
      }
    },
  }), `dsh-speckit-auto: ${channel} rpc fallback`);
}

export async function apply(ctx, config) {
  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      interpolate: false,
      text: () => (read(config?.auto) === true ? POLICY : ""),
    }),
  );

  // settings 软取：headless 等没有设置服务的环境跳过，不影响注入本体。
  const settings = typeof ctx.get === "function" ? ctx.get("settings") : undefined;
  if (settings && typeof settings.configure === "function") {
    ctx.effect(() => settings.configure({ auto: false }));
  }

  // The projection seam only calls `parse`, so plain validators keep the package
  // dependency-free and let `dsh plugin add` finish without a registry fetch.
  const viewSchema = { parse(value) { if (typeof value !== "boolean") throw new TypeError("Speckit activation view must be a boolean"); return value; } };
  const stateSchema = {
    parse(value) {
      const isString = (v) => typeof v === "string";
      const valid = value !== null && typeof value === "object"
        && typeof value.triggered === "boolean"
        && (value.cwd === null || isString(value.cwd))
        && Number.isInteger(value.inheritedEventCount) && value.inheritedEventCount >= 0
        && Array.isArray(value.pending) && value.pending.length <= 32 && value.pending.every(isString);
      if (!valid) throw new TypeError("Speckit activation state is malformed");
      return { triggered: value.triggered, cwd: value.cwd, inheritedEventCount: value.inheritedEventCount, pending: [...value.pending] };
    },
  };
  const activation = await ctx.sessionProjections.register({
    key: ACTIVATION_KEY,
    stateVersion: 1,
    stateSchema,
    init: initialActivation,
    apply: applyActivation,
    wire: { summary: false, viewSchema, view: state => state.triggered },
  });

  // Preload workflow best-effort so synchronous systemPrompt.context reminders can
  // read live spec state immediately on the first activated step.
  void loadWorkflow();

  const cache = new Map();
  const turnActivities = new Map();
  const steeredTurns = new Map();

  const resolveActivatedContext = (session, wdService) => {
    if (!session || session.header?.origin === "subagent") return null;
    let state;
    try {
      state = activation.stateOf(session);
    } catch {
      return null;
    }
    if (state?.triggered !== true) return null;
    let cwd = null;
    const wd = wdService ?? (typeof ctx.get === "function" ? ctx.get("workingDirectory") : undefined);
    if (wd && typeof wd.get === "function") {
      try { cwd = wd.get(session); } catch { cwd = null; }
    }
    if (!cwd && typeof state.cwd === "string") cwd = state.cwd;
    if (typeof cwd !== "string" || !isAbsolute(cwd)) return null;
    if (state.cwd !== null && state.cwd !== cwd) return null;
    return { cwd, triggered: true };
  };

  // Layer 2: dynamic per-step progress reminder injected only for activated sessions
  // with unfinished tasks or missing full Verification. Zero tokens for normal chats.
  if (typeof ctx.systemPrompt?.context === "function") {
    ctx.effect(() =>
      ctx.systemPrompt.context({
        name: PROGRESS_CONTEXT_NAME,
        order: PROGRESS_CONTEXT_ORDER,
        required: true,
        interpolate: false,
        text: (assemble) => {
          const targetSession = assemble?.session ?? assemble?.agent?.session;
          const activeCtx = resolveActivatedContext(targetSession);
          if (!activeCtx) return "";
          if (!workflow) {
            void loadWorkflow();
            return "";
          }
          try {
            return buildContextReminder(readState(workflow, activeCtx.cwd));
          } catch {
            return "";
          }
        },
      }),
    );
  }

  // Layer 3: track implementation writes per turn and steer ONCE at `agent/turn-stopping`
  // if code was modified (or tasks.md edited) while tasks remain unchecked or Verification is missing.
  if (typeof ctx.on === "function") {
    ctx.on("session/event", (session, event) => {
      if (!session || session.header?.origin === "subagent") return;
      const next = recordTurnEvent(turnActivities.get(session.id), event);
      turnActivities.set(session.id, next);
      if (event?.type === "tool/result") {
        const wd = typeof ctx.get === "function" ? ctx.get("workingDirectory") : undefined;
        try {
          const cwd = wd?.get?.(session);
          if (cwd) cache.delete(cwd);
        } catch { /* ignore */ }
      }
    }, { global: true });

    ctx.on("agent/disposed", ({ agent }) => {
      const id = agent?.session?.id;
      if (id) {
        turnActivities.delete(id);
        steeredTurns.delete(id);
      }
    }, { global: true });

    ctx.on("agent/turn-stopping", async ({ agent, turn, signal }) => {
      if (signal?.aborted || !agent?.session || typeof agent.steer !== "function") return;
      const session = agent.session;
      if (session.header?.origin === "subagent") return;
      if (steeredTurns.get(session.id) === turn) return;
      const activeCtx = resolveActivatedContext(session);
      if (!activeCtx) return;
      const wf = await loadWorkflow();
      if (!wf || signal?.aborted) return;
      cache.delete(activeCtx.cwd);
      let data;
      try {
        data = readState(wf, activeCtx.cwd);
      } catch {
        return;
      }
      const decision = evaluateStopGuard({
        data,
        turnActivity: turnActivities.get(session.id),
      });
      if (!decision) return;
      steeredTurns.set(session.id, turn);
      agent.steer(createNoticeMessage(decision.text, decision.summary));
    }, { global: true });
  }

  ctx.effect(() => () => {
    cache.clear();
    turnActivities.clear();
    steeredTurns.clear();
  }, "dsh-speckit-auto: cleanup");

  // The state read rides the authenticated Connection RPC channel, not a raw HTTP
  // route: a plain fetch from the renderer carries no owner credential in the Desktop
  // shell, so an exact webServer route always answered 403.
  // IMPORTANT: `connection.rpc.handle()` synchronously requires `webServer` to be
  // ready on the owning Context (rpc-host.ts: "connection: RPC channels require a
  // WebServer"). Listing `webServer` in `ctx.inject` prevents the startup race that
  // previously left `/dsh-speckit-auto` unregistered and caused HTTP 405 responses.
  ctx.inject(["connection", "webServer", "sessions", "workingDirectory"], (host) => {
    const contextOfSession = (id) => {
      const session = host.sessions.get(id);
      if (!session) return undefined;
      let cwd;
      try {
        cwd = host.workingDirectory.get(session);
      } catch {
        return undefined;
      }
      let triggered = false;
      try {
        const state = activation.stateOf(session);
        triggered = state?.triggered === true && (state.cwd === null || state.cwd === cwd);
      } catch { /* projection unavailable; treat as not activated */ }
      return { cwd, triggered };
    };
    mountRpcChannel(host, STATE_CHANNEL, async (method, payload, signal, peer) => {
      if (peer?.principal?.kind !== "owner") {
        return { ok: false, error: { code: "speckit/forbidden", message: "无权读取规格", details: {} } };
      }
      if (method !== STATE_METHOD) {
        return { ok: false, error: { code: "speckit/unknown-method", message: "不支持此请求", details: {} } };
      }
      try {
        signal?.throwIfAborted();
        const sessionId = payload && typeof payload === "object" ? payload.sessionId : undefined;
        const data = await readSpecState({ contextOfSession, loadWorkflow, sessionId, cache });
        return data.ok ? { ok: true, value: data } : { ok: false, error: { code: "speckit/read-failed", message: data.error, details: {} } };
      } catch (error) {
        return { ok: false, error: { code: "speckit/read-failed", message: String(error?.message ?? error), details: {} } };
      }
    });
  });
}
