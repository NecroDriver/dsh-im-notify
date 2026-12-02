// plugin-src/host/index.mjs
import { basename, join as join2 } from "node:path";
import { appendFileSync } from "node:fs";

// plugin-src/host/state.mjs
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
function resolveDshHome(cordisConfig) {
  return cordisConfig?.dshHome ?? process.env.DSH_HOME ?? join(homedir(), ".dsh");
}
function stateDirectory(cordisConfig) {
  return resolve(resolveDshHome(cordisConfig), "integrations", "dsh-im-notify");
}
var DEFAULTS = {
  domain: "feishu",
  maxWatchesPerChat: 8,
  mappingTtlMs: 24 * 60 * 60 * 1e3,
  // 决断通知：会话被 ask_user_question / 审批阻塞时立即推送（不等 turn/end）
  notifyQuestions: true,
  notifyApprovals: true
};
async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}
var StateStore = class {
  #dir;
  #configFile;
  #stateFile;
  #saveTimer = null;
  #persistedConfig = null;
  #persisted = "";
  log = () => {
  };
  /** @param {string} dir state directory */
  constructor(dir, log) {
    this.#dir = dir;
    this.#configFile = join(dir, "config.json");
    this.#stateFile = join(dir, "state.json");
    if (log) this.log = log;
    this.config = { ...DEFAULTS };
    this.watches = [];
    this.mappings = {};
    this.watchAll = null;
    this.activeSessions = {};
    this.workspaceChoices = {};
  }
  async load(cordisConfig = {}) {
    await mkdir(this.#dir, { recursive: true });
    const fileConfig = await readJson(this.#configFile) ?? {};
    this.config = {
      ...DEFAULTS,
      ...fileConfig,
      // cordis patch `config:` keys win (operator-declared), except dshHome routing
      ...cordisConfig.appId !== void 0 ? { appId: cordisConfig.appId } : {},
      ...cordisConfig.appSecret !== void 0 ? { appSecret: cordisConfig.appSecret } : {},
      ...Array.isArray(cordisConfig.ownerOpenIds) ? { ownerOpenIds: cordisConfig.ownerOpenIds } : {},
      ...cordisConfig.domain !== void 0 ? { domain: cordisConfig.domain } : {},
      ...cordisConfig.maxWatchesPerChat !== void 0 ? { maxWatchesPerChat: Number(cordisConfig.maxWatchesPerChat) || DEFAULTS.maxWatchesPerChat } : {},
      ...typeof cordisConfig.notifyQuestions === "boolean" ? { notifyQuestions: cordisConfig.notifyQuestions } : {},
      ...typeof cordisConfig.notifyApprovals === "boolean" ? { notifyApprovals: cordisConfig.notifyApprovals } : {}
    };
    const state = await readJson(this.#stateFile) ?? {};
    this.watches = Array.isArray(state.watches) ? state.watches : [];
    this.mappings = state.mappings && typeof state.mappings === "object" ? state.mappings : {};
    this.watchAll = state.watchAll && typeof state.watchAll === "object" && typeof state.watchAll.chatId === "string" ? state.watchAll : null;
    this.activeSessions = state.activeSessions && typeof state.activeSessions === "object" ? state.activeSessions : {};
    this.workspaceChoices = state.workspaceChoices && typeof state.workspaceChoices === "object" ? state.workspaceChoices : {};
    this.#persisted = JSON.stringify(this.#snapshot());
    this.#gcMappings();
    return this;
  }
  get configured() {
    return typeof this.config.appId === "string" && this.config.appId.trim() !== "" && typeof this.config.appSecret === "string" && this.config.appSecret.trim() !== "";
  }
  isOwner(senderOpenId) {
    const owners = this.config.ownerOpenIds;
    if (!Array.isArray(owners) || owners.length === 0) return true;
    return owners.includes(senderOpenId);
  }
  /**
   * Catch-all watch: when set, sessions with NO explicit watch push here.
   * Explicit watches always win over the catch-all.
   */
  setWatchAll(entry) {
    this.watchAll = entry;
    this.save();
  }
  /**
   * Update user-tunable notification options (notifyQuestions / notifyApprovals).
   * Only known boolean keys are accepted; persisted to config.json.
   * @returns {string[]} applied keys
   */
  setOptions(patch) {
    const allowed = ["notifyQuestions", "notifyApprovals"];
    const applied = [];
    for (const key of allowed) {
      if (patch && typeof patch[key] === "boolean" && this.config[key] !== patch[key]) {
        this.config[key] = patch[key];
        applied.push(key);
      }
    }
    if (applied.length > 0) this.save();
    return applied;
  }
  /** Bind a chat to a session: plain text messages are prompted there. */
  setActiveSession(chatId, entry) {
    if (entry === null) delete this.activeSessions[chatId];
    else this.activeSessions[chatId] = entry;
    this.save();
  }
  getActiveSession(chatId) {
    return this.activeSessions[chatId] ?? null;
  }
  /** Default workspace for /new, per chat. */
  setWorkspaceChoice(chatId, entry) {
    if (entry === null) delete this.workspaceChoices[chatId];
    else this.workspaceChoices[chatId] = entry;
    this.save();
  }
  getWorkspaceChoice(chatId) {
    return this.workspaceChoices[chatId] ?? null;
  }
  watchesFor(sessionId) {
    return this.watches.filter((watch) => watch.sessionId === sessionId);
  }
  watchesIn(chatId) {
    return this.watches.filter((watch) => watch.chatId === chatId);
  }
  addWatch(entry) {
    this.watches = this.watches.filter(
      (watch) => !(watch.chatId === entry.chatId && watch.sessionId === entry.sessionId)
    );
    const inChat = this.watchesIn(entry.chatId);
    const cap = this.config.maxWatchesPerChat;
    if (inChat.length >= cap) {
      const drop = [...inChat].sort((a, b) => a.watchStartedAt.localeCompare(b.watchStartedAt)).slice(0, Math.max(1, inChat.length - cap + 1));
      const dropSet = new Set(drop);
      this.watches = this.watches.filter((watch) => !dropSet.has(watch));
    }
    this.watches.push(entry);
    this.save();
  }
  removeWatch(chatId, sessionId) {
    const before = this.watches.length;
    this.watches = this.watches.filter(
      (watch) => !(watch.chatId === chatId && watch.sessionId === sessionId)
    );
    this.save();
    return this.watches.length < before;
  }
  /** Clear every watch bound to one chat. Returns how many were dropped. */
  clearWatchesIn(chatId) {
    const before = this.watches.length;
    this.watches = this.watches.filter((watch) => watch.chatId !== chatId);
    this.save();
    return before - this.watches.length;
  }
  updateWatch(sessionId, patch) {
    for (const watch of this.watches) {
      if (watch.sessionId === sessionId) Object.assign(watch, patch);
    }
    this.save();
  }
  addMapping(messageId, sessionId, title) {
    this.mappings[messageId] = { sessionId, title, at: Date.now() };
    this.#gcMappings();
    this.save();
  }
  getMapping(messageId) {
    const hit = this.mappings[messageId];
    if (!hit) return null;
    if (Date.now() - hit.at > this.config.mappingTtlMs) {
      delete this.mappings[messageId];
      this.save();
      return null;
    }
    return hit;
  }
  #gcMappings() {
    const ttl = this.config.mappingTtlMs;
    const now = Date.now();
    for (const [id, entry] of Object.entries(this.mappings)) {
      if (now - entry.at > ttl) delete this.mappings[id];
    }
  }
  #snapshot() {
    return {
      version: 1,
      watches: this.watches,
      mappings: this.mappings,
      watchAll: this.watchAll,
      activeSessions: this.activeSessions,
      workspaceChoices: this.workspaceChoices,
      savedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
  }
  /** Debounced atomic save (tmp + rename): state.json AND config.json (credentials). Never throws. */
  save() {
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      const json = JSON.stringify(this.#snapshot());
      if (json !== this.#persisted) {
        this.#persisted = json;
        const tmp = `${this.#stateFile}.tmp`;
        Promise.resolve().then(() => writeFile(tmp, json, "utf8")).then(() => rename(tmp, this.#stateFile)).catch((error) => this.log(`[dsh-im-notify] state save failed: ${error?.message ?? error}`, "warn"));
      }
      const cfgJson = JSON.stringify(this.config, null, 2);
      if (cfgJson !== this.#persistedConfig) {
        this.#persistedConfig = cfgJson;
        const ctmp = `${this.#configFile}.tmp`;
        Promise.resolve().then(() => writeFile(ctmp, cfgJson, "utf8")).then(() => rename(ctmp, this.#configFile)).catch((error) => this.log(`[dsh-im-notify] config save failed: ${error?.message ?? error}`, "warn"));
      }
    }, 400);
  }
};

// plugin-src/host/gateway.mjs
import { randomUUID } from "node:crypto";
function timeZoneName() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? void 0;
  } catch {
    return void 0;
  }
}
function createGateway(ctx, log) {
  const gateway = ctx?.typertGateway;
  if (!gateway || typeof gateway.invoke !== "function" || typeof gateway.stream !== "function") {
    throw new TypeError("dsh-im-notify requires ctx.typertGateway (inject list: typertGateway)");
  }
  const connection = ctx?.connection;
  let peer;
  if (typeof connection?.createPeer === "function") {
    peer = connection.createPeer({ principal: { kind: "owner" }, interactions: "none" });
  } else {
    log("[dsh-im-notify] ctx.connection.createPeer unavailable; invoking without an explicit peer", "warn");
  }
  async function invoke(namespace, method, args, signal) {
    return gateway.invoke({
      namespace,
      method,
      args,
      ...signal === void 0 ? {} : { signal },
      ...peer === void 0 ? {} : { peer }
    });
  }
  async function streamFirst(namespace, method, args, signal) {
    const controller = new AbortController();
    const streamSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let iterator;
    try {
      const source = await gateway.stream({
        namespace,
        method,
        args,
        signal: streamSignal,
        ...peer === void 0 ? {} : { peer }
      });
      iterator = source[Symbol.asyncIterator]();
      const first = await iterator.next();
      if (first.done) throw new Error(`${namespace}.${method} stream ended before its baseline`);
      return first.value;
    } finally {
      controller.abort(new DOMException("Baseline received", "AbortError"));
      await Promise.resolve(iterator?.return?.()).catch(() => void 0);
    }
  }
  return {
    async sessionSnapshot(sessionId, maxMessages = 20, signal) {
      const frame = await streamFirst("session", "follow", {
        request: { address: { kind: "session", sessionId }, maxMessages }
      }, signal);
      if (frame?.type !== "snapshot" || !Number.isSafeInteger(frame.cursor)) {
        throw new Error("session.follow returned no snapshot");
      }
      return frame;
    },
    async workspaceBaseline(signal) {
      const frame = await streamFirst("workspace", "follow", {}, signal);
      if (frame?.type !== "baseline" || !frame.value || typeof frame.value !== "object") {
        throw new Error("workspace.follow returned no baseline");
      }
      return frame.value;
    },
    /**
     * Submit user text into an existing session. `mode`:
     *   'queue' — idle session: resume its Agent with the persisted config
     *   'steer' — running session: inject as a steering instruction
     */
    async prompt(sessionId, text, { mode = "queue", signal } = {}) {
      const timeZone = timeZoneName();
      return invoke("session", "prompt", {
        request: {
          requestId: randomUUID(),
          sessionId,
          mode,
          content: [{ type: "text", text }],
          ...timeZone ? { clientTimeZone: timeZone } : {}
        }
      }, signal);
    },
    /**
     * Create a session in a workspace. Shape from dsh-im createSession()
     * (src/channels/shared/harness-client.mjs): session.create {workspaceId}
     * → {sessionId}. agentPreset is deliberately omitted so the Host resolves
     * its current default preset.
     */
    async createSession(workspaceId, signal) {
      const created = await invoke("session", "create", { workspaceId }, signal);
      if (typeof created?.sessionId !== "string" || !created.sessionId) {
        throw new Error("session.create returned no sessionId");
      }
      return created.sessionId;
    },
    /** session.rename {sessionId, title} (dsh-im renameSession). */
    async renameSession(sessionId, title, signal) {
      return invoke("session", "rename", { sessionId, title }, signal);
    }
  };
}

// plugin-src/host/feishu.mjs
import * as lark from "@larksuiteoapi/node-sdk";
var CONNECT_TIMEOUT_MS = 2e4;
function statusEmojiAndTemplate(kind) {
  switch (kind) {
    case "completed":
      return { emoji: "\u2705", template: "green", label: "\u4EFB\u52A1\u5B8C\u6210" };
    case "stopped":
      return { emoji: "\u23F9\uFE0F", template: "grey", label: "\u4EFB\u52A1\u5DF2\u505C\u6B62" };
    case "aborted":
      return { emoji: "\u26A0\uFE0F", template: "orange", label: "\u4EFB\u52A1\u5DF2\u4E2D\u6B62" };
    case "cancelled":
      return { emoji: "\u{1F6AB}", template: "grey", label: "\u4EFB\u52A1\u5DF2\u53D6\u6D88" };
    case "question":
      return { emoji: "\u2753", template: "orange", label: "\u5F85\u56DE\u7B54" };
    case "approval":
      return { emoji: "\u{1F510}", template: "red", label: "\u5F85\u6388\u6743" };
    case "question-answered":
      return { emoji: "\u2705", template: "green", label: "\u5DF2\u56DE\u7B54" };
    case "question-error":
      return { emoji: "\u26A0\uFE0F", template: "orange", label: "\u63D0\u95EE\u5DF2\u4E2D\u6B62" };
    case "question-closed":
      return { emoji: "\u23F9\uFE0F", template: "grey", label: "\u56DE\u5408\u5DF2\u7ED3\u675F" };
    case "approval-allowed-once":
      return { emoji: "\u2705", template: "green", label: "\u5DF2\u5141\u8BB8" };
    case "approval-rejected":
      return { emoji: "\u{1F6AB}", template: "grey", label: "\u5DF2\u62D2\u7EDD" };
    case "approval-cancelled":
      return { emoji: "\u23F9\uFE0F", template: "grey", label: "\u5DF2\u53D6\u6D88" };
    case "approval-unavailable":
      return { emoji: "\u26A0\uFE0F", template: "grey", label: "\u672A\u5904\u7406" };
    default:
      return { emoji: "\u{1F514}", template: "blue", label: `\u56DE\u5408\u7ED3\u675F\uFF08${kind}\uFF09` };
  }
}
function formatElapsed(startedAt) {
  if (!startedAt) return "";
  const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1e3));
  if (seconds < 60) return ` \xB7 \u8017\u65F6 ${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return ` \xB7 \u8017\u65F6 ${minutes}m${seconds % 60}s`;
  return ` \xB7 \u8017\u65F6 ${Math.floor(minutes / 60)}h${minutes % 60}m`;
}
function buildCompletionCard({ title, sessionId, kind, startedAt, note, summary }) {
  const { emoji, template, label } = statusEmojiAndTemplate(kind);
  const md = [
    `**${title ?? "\u672A\u547D\u540D\u4F1A\u8BDD"}**`,
    `\`${sessionId}\``,
    `${emoji} ${label}${formatElapsed(startedAt)}${note ? `\u3000${note}` : ""}`
  ].join("\n");
  const elements = [
    { tag: "div", text: { tag: "lark_md", content: md } }
  ];
  if (summary) {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: `**\u{1F4CB} \u7ED3\u679C\u6458\u8981**
${summary}` }
    });
  }
  elements.push({ tag: "hr" });
  elements.push({
    tag: "note",
    elements: [{
      tag: "plain_text",
      content: "\u5F15\u7528\u56DE\u590D\u8FD9\u6761\u6D88\u606F\uFF0C\u5185\u5BB9\u5C06\u76F4\u8FBE\u5BF9\u5E94\u4F1A\u8BDD"
    }]
  });
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: `${emoji} ${label}` },
      template
    },
    elements
  };
}
var MAX_QUESTION_CHARS = 400;
var MAX_OPTION_CHARS = 120;
var MAX_PENDING_BLOCK_CHARS = 3e3;
function clip(text, max) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max)}\u2026` : value;
}
function formatClock(ms) {
  if (!Number.isFinite(ms)) return "--:--";
  const date = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function questionText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const text = value.filter((block) => block && typeof block === "object" && block.type === "text" && typeof block.text === "string").map((block) => block.text).join("").trim();
    return text || null;
  }
  return null;
}
function normalizeQuestions(questions) {
  if (!Array.isArray(questions)) return [];
  return questions.map((item) => {
    if (!item || typeof item !== "object") return null;
    const question = questionText(item.question);
    if (question === null) return null;
    return {
      id: typeof item.id === "string" ? item.id : "",
      header: typeof item.header === "string" ? item.header : "",
      question,
      options: Array.isArray(item.options) ? item.options.filter((option) => option && typeof option === "object" && typeof option.label === "string").map((option) => ({ label: option.label, description: typeof option.description === "string" ? option.description : "" })) : [],
      multi: item.multi_select === true || item.multiSelect === true
    };
  }).filter(Boolean);
}
function formatQuestions(questions) {
  const items = normalizeQuestions(questions);
  if (items.length === 0) return "\uFF08\u95EE\u9898\u5185\u5BB9\u4E0D\u53EF\u89E3\u6790\uFF0C\u8BF7\u5728 DSH \u4E2D\u67E5\u770B\uFF09";
  return clip(items.map((item, index) => {
    const lines = [`${index + 1}. ${item.header ? `**${clip(item.header, 60)}**\u3000` : ""}${clip(item.question, MAX_QUESTION_CHARS)}`];
    if (item.options.length === 0) {
      lines.push("\u3000\u3000\uFF08\u81EA\u7531\u4F5C\u7B54\uFF09");
    } else {
      item.options.forEach((option, optionIndex) => {
        lines.push(`\u3000${optionIndex + 1}. **${clip(option.label, MAX_OPTION_CHARS)}**${option.description ? ` \u2014 ${clip(option.description, 200)}` : ""}`);
      });
      if (item.multi) lines.push("\u3000\u3000\uFF08\u53EF\u591A\u9009\uFF09");
    }
    return lines.join("\n");
  }).join("\n\n"), MAX_PENDING_BLOCK_CHARS);
}
function formatQuestionAnswers(answers, questions) {
  const items = normalizeQuestions(questions);
  const list = Array.isArray(answers) ? answers : [];
  const lines = list.map((answer) => {
    const index = answer && typeof answer.id === "string" ? items.findIndex((item) => item.id === answer.id) : -1;
    const picked = answer && Array.isArray(answer.selected) ? answer.selected.filter((s) => typeof s === "string") : [];
    const custom = answer && typeof answer.custom === "string" ? answer.custom.trim() : "";
    const parts = [];
    if (picked.length > 0) parts.push(picked.join("\u3001"));
    if (custom) parts.push(`\u81EA\u7531\u8F93\u5165\uFF1A${clip(custom, 500)}`);
    return `${index >= 0 ? `${index + 1}. ` : ""}${parts.length > 0 ? parts.join("\u3000") : "\uFF08\u8DF3\u8FC7\uFF09"}`;
  });
  if (lines.length === 0) return null;
  return clip(lines.join("\n"), MAX_PENDING_BLOCK_CHARS);
}
function buildPendingCard({ kind, title, sessionId, askedAt, questions, toolName, reason, resolution, note }) {
  const statusKind = resolution ? `${kind}-${resolution.outcome}` : kind;
  const { emoji, template, label } = statusEmojiAndTemplate(statusKind);
  const md = [
    `**${title ?? "\u672A\u547D\u540D\u4F1A\u8BDD"}**`,
    `\`${sessionId}\``
  ];
  if (resolution) {
    const verb = kind === "approval" ? "\u5904\u7406" : "\u56DE\u7B54";
    md.push(`${emoji} ${label} \xB7 ${verb}\u4E8E ${formatClock(resolution.at)}\uFF08${formatClock(askedAt)} \u63D0\u51FA\uFF09`);
  } else {
    md.push(`${emoji} \u4F1A\u8BDD\u6B63\u5728\u7B49\u5F85\u4F60\u7684${kind === "approval" ? "\u6388\u6743" : "\u56DE\u7B54"} \xB7 ${formatClock(askedAt)}${note ? `\u3000${note}` : ""}`);
  }
  const elements = [{ tag: "div", text: { tag: "lark_md", content: md.join("\n") } }];
  elements.push({ tag: "hr" });
  if (kind === "approval") {
    const lines = [`**\u{1F510} \u6388\u6743\u8BF7\u6C42**
\u5DE5\u5177\uFF1A\`${toolName ?? "unknown"}\``];
    if (reason) lines.push(clip(reason, MAX_PENDING_BLOCK_CHARS));
    elements.push({ tag: "div", text: { tag: "lark_md", content: lines.join("\n") } });
  } else {
    elements.push({ tag: "div", text: { tag: "lark_md", content: `**\u2753 \u95EE\u9898**
${formatQuestions(questions)}` } });
  }
  const detail = resolution?.detail;
  const detailText = Array.isArray(detail) ? detail.join("\n") : typeof detail === "string" ? detail : "";
  if (detailText) {
    elements.push({ tag: "hr" });
    elements.push({ tag: "div", text: { tag: "lark_md", content: `**\u2705 \u56DE\u7B54**
${clip(detailText, MAX_PENDING_BLOCK_CHARS)}` } });
  }
  elements.push({ tag: "hr" });
  elements.push({
    tag: "note",
    elements: [{
      tag: "plain_text",
      content: resolution ? "\u4F1A\u8BDD\u5DF2\u7EE7\u7EED\uFF1B\u5F15\u7528\u56DE\u590D\u8FD9\u6761\u6D88\u606F\u53EF\u76F4\u8FBE\u4F1A\u8BDD" : "\u8BF7\u5728 DSH \u4E2D\u5904\u7406\uFF1B\u5F15\u7528\u56DE\u590D\u8FD9\u6761\u6D88\u606F\u53EF\u76F4\u8FBE\u4F1A\u8BDD"
    }]
  });
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: `${emoji} ${label}` },
      template
    },
    elements
  };
}
function normalizeInbound(event) {
  const message = event?.message ?? {};
  const senderId = event?.sender?.sender_id ?? event?.sender ?? {};
  const senderOpenId = senderId.open_id ?? senderId.union_id ?? null;
  let text = "";
  if (message.message_type === "text" && typeof message.content === "string") {
    try {
      text = JSON.parse(message.content).text ?? "";
    } catch {
      text = "";
    }
  }
  return {
    senderOpenId,
    messageId: typeof message.message_id === "string" ? message.message_id : null,
    chatId: typeof message.chat_id === "string" ? message.chat_id : null,
    chatType: typeof message.chat_type === "string" ? message.chat_type : null,
    messageType: message.message_type ?? null,
    text,
    parentId: typeof message.parent_id === "string" && message.parent_id ? message.parent_id : null,
    rootId: typeof message.root_id === "string" && message.root_id ? message.root_id : null
  };
}
function stripMentions(text) {
  return text.replace(/<at[^>]*>\s*<\/at>/g, "").replace(/@_user_\d+/g, "").replace(/\u2006/g, " ").replace(/[ \t]{2,}/g, " ").trim();
}
var FeishuRuntime = class {
  #config;
  #log;
  #onEvent;
  #onReady;
  #client = null;
  #wsClient = null;
  #status = {
    ready: false,
    startedAt: null,
    connectedAt: null,
    lastError: null,
    messagesReceived: 0,
    cardsSent: 0,
    cardsPatched: 0
  };
  constructor({ config, log, onEvent, onReady }) {
    this.#config = config;
    this.#log = log;
    this.#onEvent = onEvent;
    this.#onReady = onReady;
  }
  get status() {
    return { ...this.#status };
  }
  async start(signal) {
    const { appId, appSecret } = this.#config;
    if (!appId || !appSecret) throw new Error("Feishu credentials are incomplete");
    const domain = this.#config.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
    const larkConfig = { appId, appSecret, domain };
    const client = new lark.Client(larkConfig);
    this.#client = client;
    this.#status.startedAt = (/* @__PURE__ */ new Date()).toISOString();
    const dispatcher = new lark.EventDispatcher({}).register({
      "im.message.receive_v1": (event) => {
        this.#status.messagesReceived += 1;
        try {
          this.#onEvent(normalizeInbound(event));
        } catch (error) {
          this.#log(`[dsh-im-notify] inbound handler error: ${error?.message ?? error}`, "warn");
        }
      }
    });
    await new Promise((resolve2, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Feishu WebSocket handshake timed out after ${CONNECT_TIMEOUT_MS}ms`)),
        CONNECT_TIMEOUT_MS
      );
      const onAbort = () => reject(signal?.reason ?? new Error("aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      const settle = (fn, value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn(value);
      };
      const sdkLogger = {
        debug: (...a) => this.#log(`sdk.debug ${a.map(String).join(" ")}`),
        info: (...a) => this.#log(`sdk.info ${a.map(String).join(" ")}`),
        warn: (...a) => this.#log(`sdk.warn ${a.map(String).join(" ")}`, "warn"),
        error: (...a) => this.#log(`sdk.error ${a.map(String).join(" ")}`, "error")
      };
      this.#wsClient = new lark.WSClient({
        ...larkConfig,
        loggerLevel: lark.LoggerLevel.debug,
        logger: sdkLogger,
        onReady: () => {
          this.#status.ready = true;
          this.#status.connectedAt = (/* @__PURE__ */ new Date()).toISOString();
          this.#status.lastError = null;
          settle(resolve2, void 0);
          try {
            this.#onReady?.();
          } catch (error) {
            this.#log(`[dsh-im-notify] onReady hook: ${error?.message ?? error}`, "warn");
          }
        },
        onError: (error) => {
          this.#status.lastError = error?.message ?? String(error);
          if (!this.#status.ready) settle(reject, error);
        }
      });
      Promise.resolve(this.#wsClient.start({ eventDispatcher: dispatcher })).catch((error) => settle(reject, error));
    });
  }
  stop() {
    this.#status.ready = false;
    try {
      this.#wsClient?.close?.();
    } catch {
    }
    this.#wsClient = null;
    this.#client = null;
  }
  async #send(data) {
    if (!this.#client) throw new Error("Feishu client not started");
    const response = await this.#client.im.message.create({
      params: { receive_id_type: "chat_id" },
      data
    });
    const messageId = response?.data?.message_id ?? null;
    this.#status.cardsSent += 1;
    return messageId;
  }
  async #reply(messageId, data) {
    if (!this.#client) throw new Error("Feishu client not started");
    const response = await this.#client.im.message.reply({ path: { message_id: messageId }, data });
    const sentId = response?.data?.message_id ?? null;
    this.#status.cardsSent += 1;
    return sentId;
  }
  /** Send a card; prefers a thread reply to the /watch message. */
  async sendCard({ chatId, replyToMessageId, card }) {
    const data = { msg_type: "interactive", content: JSON.stringify(card) };
    if (replyToMessageId) {
      try {
        return await this.#reply(replyToMessageId, data);
      } catch (error) {
        this.#log(`[dsh-im-notify] card reply fell back to direct send: ${error?.message ?? error}`, "warn");
      }
    }
    return this.#send({ receive_id: chatId, ...data });
  }
  /**
   * Update a card the bot already sent (used to flip a 待回答/待授权 card into
   * its resolved state instead of spamming a second message).
   * @returns {Promise<boolean>} true when the patch was accepted
   */
  async patchCard(messageId, card) {
    if (!this.#client) throw new Error("Feishu client not started");
    if (!messageId) return false;
    try {
      const response = await this.#client.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) }
      });
      const code = response?.code;
      if (typeof code === "number" && code !== 0) {
        this.#log(`[dsh-im-notify] card patch rejected: ${code} ${response?.msg ?? ""}`, "warn");
        return false;
      }
      this.#status.cardsPatched = (this.#status.cardsPatched ?? 0) + 1;
      return true;
    } catch (error) {
      this.#log(`[dsh-im-notify] card patch failed: ${error?.message ?? error}`, "warn");
      return false;
    }
  }
  async replyText(messageId, text) {
    return this.#reply(messageId, { msg_type: "text", content: JSON.stringify({ text }) });
  }
  async sendText(chatId, text) {
    return this.#send({ receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) });
  }
};

// plugin-src/host/watch-engine.mjs
var EXCLUDED_SESSION_PREFIXES = ["mnemon-", "dsh-automation-session-", "im:"];
var SYSTEM_TEXT_PREFIXES = [
  "Time sampled",
  "Elapsed since",
  "Browser time zone",
  "MNEMON ",
  "MNEMON	",
  "[MNEMON]",
  "<system-reminder",
  "MNEMON VIEW TOOLS"
];
var isSystemText = (text) => typeof text === "string" && SYSTEM_TEXT_PREFIXES.some((prefix) => text.startsWith(prefix));
var isExcludedSession = (session, sessionId) => {
  if (typeof sessionId === "string") {
    if (EXCLUDED_SESSION_PREFIXES.some((prefix) => sessionId.startsWith(prefix))) return true;
  }
  if (session?.origin === "subagent") return true;
  const header = session?.header;
  const parent = header?.parentSession ?? session?.parentSession;
  if (parent !== void 0 && parent !== null && parent !== "") return true;
  const depth = header?.delegationDepth;
  return typeof depth === "number" && depth > 0;
};
var ASK_TOOL_NAME = "ask_user_question";
var PENDING_TTL_MS = 24 * 60 * 60 * 1e3;
var PENDING_MAX_SESSIONS = 200;
var eventTime = (event) => typeof event?.time === "number" ? event.time : Date.now();
var questionKey = (callId, fallback) => `question:${typeof callId === "string" && callId ? callId : `seq-${fallback}`}`;
var approvalKey = (id, fallback) => `approval:${typeof id === "string" && id ? id : `seq-${fallback}`}`;
function parseToolResultValue(event) {
  const blocks = event?.data?.message?.content;
  if (!Array.isArray(blocks)) return null;
  const text = blocks.filter((block) => block && typeof block === "object" && block.type === "text" && typeof block.text === "string").map((block) => block.text).join("").trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}
function parseToolArguments(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
function extractQuestions(rawArguments) {
  const questions = parseToolArguments(rawArguments)?.questions;
  return Array.isArray(questions) ? questions : [];
}
function scanUnresolvedRequests(records) {
  const open = /* @__PURE__ */ new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const event = record?.event ?? record;
    if (!event || typeof event !== "object") continue;
    const time = eventTime(event);
    if (event.type === "tool/call" && event.data?.name === ASK_TOOL_NAME) {
      const key = questionKey(event.data.callId, event.seq);
      open.set(key, {
        kind: "question",
        key,
        askedAt: time,
        questions: extractQuestions(event.data.arguments),
        toolName: null,
        reason: null
      });
    } else if (event.type === "tool/result") {
      const callId = event.data?.callId;
      if (typeof callId === "string") open.delete(questionKey(callId, event.seq));
    } else if (event.type === "approval/asked") {
      const key = approvalKey(event.data?.id, event.seq);
      open.set(key, {
        kind: "approval",
        key,
        askedAt: time,
        questions: [],
        toolName: event.data?.toolName ?? null,
        reason: event.data?.reason ?? null
      });
    } else if (event.type === "approval/decided") {
      const id = event.data?.id;
      if (typeof id === "string") open.delete(approvalKey(id, event.seq));
    } else if (event.type === "turn/end") {
      open.clear();
    }
  }
  return [...open.values()];
}
var WatchEngine = class {
  #state;
  #gateway;
  #deliver;
  #log;
  #dispose = null;
  #runningStarts = /* @__PURE__ */ new Map();
  // sessionId → turn/start time (ms)
  /** @type {Set<string>} sessions with a turn in flight */
  #running = /* @__PURE__ */ new Set();
  // sessionId → { answer, label } — spoken text harvested live from the event
  // stream. turn/end reads it directly: no snapshot round-trip, no races.
  #spoken = /* @__PURE__ */ new Map();
  // sessionId → Map(key → pending entry). Entry:
  //   { key, kind:'question'|'approval', askedAt, questions, toolName, reason,
  //     timed:false, resolution:null, cards:[{messageId,chatId,title}] }
  #pending = /* @__PURE__ */ new Map();
  #started = false;
  #shapeLogged = false;
  #askDriftLogged = false;
  /**
   * @param {{
   *   state: import('./state.mjs').StateStore,
   *   gateway: Awaited<ReturnType<import('./gateway.mjs').createGateway>>,
   *   deliver: (arg: object) => Promise<any>,
   *   log: (msg:string, level?:string)=>void,
   * }} options
   *   deliver() payloads:
   *     completion — {sessionId,title,summary,fallbackTitle,chatId,replyToMessageId,kind,startedAt,note?}
   *     pending    — {sessionId,kind:'question'|'approval',title,fallbackTitle,chatId,replyToMessageId,
   *                   pending:{key,kind,askedAt,questions,toolName,reason,note}}
   *                   → resolves {messageId, title}|null|undefined
   *     resolved   — {sessionId,kind:'resolved',chatId,messageId,pending:{...},resolution:{outcome,detail,at}}
   */
  constructor({ state, gateway, deliver, log }) {
    this.#state = state;
    this.#gateway = gateway;
    this.#deliver = deliver;
    this.#log = log;
  }
  get started() {
    return this.#started;
  }
  isRunning(sessionId) {
    return this.#running.has(sessionId);
  }
  /** Sessions that currently have at least one request waiting on the human. */
  pendingSessions() {
    return [...this.#pending.keys()];
  }
  /** Open requests for a session (newest first) — surfaced via /status & settings. */
  pendingFor(sessionId) {
    const byKey = this.#pending.get(sessionId);
    if (!byKey) return [];
    return [...byKey.values()].map((entry) => ({
      kind: entry.kind,
      askedAt: entry.askedAt,
      question: entry.kind === "question" ? entry.questions?.[0]?.question ?? null : entry.toolName
    }));
  }
  #rememberSpoken(sessionId, key, value) {
    let entry = this.#spoken.get(sessionId);
    if (!entry) {
      entry = { answer: null, label: null };
      this.#spoken.set(sessionId, entry);
      if (this.#spoken.size > 400) {
        const drop = Math.floor(this.#spoken.size / 2);
        let i = 0;
        for (const k of this.#spoken.keys()) {
          if (i++ >= drop) break;
          this.#spoken.delete(k);
        }
      }
    }
    entry[key] = value;
  }
  #pendingMap(sessionId, create) {
    let byKey = this.#pending.get(sessionId);
    if (!byKey && !create) return null;
    if (!byKey) {
      if (this.#pending.size >= PENDING_MAX_SESSIONS) {
        const drop = Math.floor(this.#pending.size / 2);
        let i = 0;
        for (const k of this.#pending.keys()) {
          if (i++ >= drop) break;
          this.#pending.delete(k);
        }
      }
      byKey = /* @__PURE__ */ new Map();
      this.#pending.set(sessionId, byKey);
    }
    return byKey;
  }
  start(ctx) {
    if (this.#started || typeof ctx?.on !== "function") return;
    this.#dispose = ctx.on("session/event", (session, event) => {
      try {
        this.handle(session, event);
      } catch (error) {
        this.#log(`[dsh-im-notify] event handler error: ${error?.message ?? error}`, "warn");
      }
    }, { global: true });
    this.#started = true;
  }
  stop() {
    if (this.#dispose) {
      try {
        this.#dispose();
      } catch {
      }
      this.#dispose = null;
    }
    this.#started = false;
    this.#spoken.clear();
    this.#pending.clear();
  }
  handle(session, event) {
    const sessionId = session?.id;
    if (typeof sessionId !== "string" || !event || typeof event !== "object") return;
    const excluded = isExcludedSession(session, sessionId);
    if (event.type === "turn/end" && !this.#shapeLogged) {
      this.#shapeLogged = true;
      try {
        const header = session?.header ?? {};
        this.#log(`turn/end header shape \u2014 keys=[${Object.keys(header).join(",")}] origin=${JSON.stringify(header.origin)} parentSession=${JSON.stringify(header.parentSession)} delegationDepth=${JSON.stringify(header.delegationDepth)} excluded=${excluded}`, "info");
      } catch {
      }
    }
    if (!excluded && (event.type === "assistant/message" || event.type === "user/message")) {
      const blocks = event.data?.message?.content;
      if (Array.isArray(blocks)) {
        const spoken2 = blocks.filter((block) => block && typeof block === "object" && block.type === "text" && typeof block.text === "string").map((block) => block.text).join("").trim();
        if (spoken2) {
          if (event.type === "assistant/message") {
            this.#rememberSpoken(sessionId, "answer", spoken2);
          } else if (!isSystemText(spoken2)) {
            this.#rememberSpoken(sessionId, "label", spoken2.replace(/\s+/g, " ").slice(0, 60));
          }
        }
      }
    }
    if (this.#pending.size > 0) {
      if (event.type === "tool/result") {
        const byKey = this.#pending.get(sessionId);
        const callId = event.data?.callId;
        const entry = byKey && typeof callId === "string" ? byKey.get(questionKey(callId, event.seq)) : null;
        if (entry) {
          const value = parseToolResultValue(event);
          if (value?.pending === true) {
            entry.timed = true;
          } else {
            this.#resolvePending(sessionId, entry, {
              outcome: event.data?.message?.isError === true ? "error" : "answered",
              detail: value ? formatQuestionAnswers(value.answers, entry.questions) : null,
              at: eventTime(event)
            });
          }
        }
      } else if (event.type === "approval/decided") {
        const byKey = this.#pending.get(sessionId);
        const id = event.data?.id;
        const entry = byKey && typeof id === "string" ? byKey.get(approvalKey(id, event.seq)) : null;
        if (entry) {
          this.#resolvePending(sessionId, entry, {
            outcome: event.data?.outcome ?? "unavailable",
            detail: null,
            at: eventTime(event)
          });
        }
      }
    }
    const watches = this.#state.watchesFor(sessionId);
    const catchAll = watches.length === 0 && !excluded ? this.#state.watchAll : null;
    if (watches.length === 0 && !catchAll) return;
    const targets = watches.length > 0 ? watches.map((watch) => ({ chatId: watch.chatId, replyToMessageId: watch.replyToMessageId, title: watch.title ?? null })) : [{ chatId: catchAll.chatId, replyToMessageId: catchAll.replyToMessageId, title: null }];
    if (watches.length > 0) {
      const seq = Number.isSafeInteger(event.seq) ? event.seq : null;
      if (seq !== null) {
        const maxKnown = Math.max(...watches.map((watch) => Number.isSafeInteger(watch.lastSeq) ? watch.lastSeq : -1));
        if (seq <= maxKnown) return;
        if (seq > maxKnown + 1 && maxKnown >= 0) {
        }
      }
    }
    if (event.type === "turn/start") {
      const startedAt2 = eventTime(event);
      this.#runningStarts.set(sessionId, startedAt2);
      this.#running.add(sessionId);
      return;
    }
    if (event.type === "tool/call") {
      if (event.data?.name === ASK_TOOL_NAME && this.#state.config.notifyQuestions !== false) {
        const questions = extractQuestions(event.data.arguments);
        if (questions.length === 0) this.#logAskDrift(event);
        this.#pushPending(sessionId, targets, {
          kind: "question",
          key: questionKey(event.data.callId, event.seq),
          askedAt: eventTime(event),
          questions,
          toolName: null,
          reason: null,
          note: null
        });
      }
      return;
    }
    if (event.type === "approval/asked") {
      if (this.#state.config.notifyApprovals !== false) {
        this.#pushPending(sessionId, targets, {
          kind: "approval",
          key: approvalKey(event.data?.id, event.seq),
          askedAt: eventTime(event),
          questions: [],
          toolName: event.data?.toolName ?? null,
          reason: event.data?.reason ?? null,
          note: null
        });
      }
      return;
    }
    if (event.type !== "turn/end") return;
    this.#closePending(sessionId, eventTime(event));
    const startedAt = this.#runningStarts.get(sessionId) ?? null;
    this.#runningStarts.delete(sessionId);
    this.#running.delete(sessionId);
    const kind = event.data?.reason?.kind ?? "completed";
    const spoken = this.#spoken.get(sessionId) ?? {};
    for (const target of targets) {
      void Promise.resolve().then(() => this.#deliver({
        sessionId,
        title: target.title,
        summary: spoken.answer ?? null,
        fallbackTitle: spoken.label ?? null,
        chatId: target.chatId,
        replyToMessageId: target.replyToMessageId,
        kind,
        startedAt
      })).catch((error) => this.#log(`[dsh-im-notify] deliver failed: ${error?.message ?? error}`, "warn"));
    }
  }
  /**
   * An ask tool/call that produced zero displayable questions still gets a
   * card (the human must know the session is blocked), but the card can only
   * say "不可解析". Log the raw arguments ONCE per process so the next schema
   * drift is diagnosable from debug.log instead of from a screenshot.
   */
  #logAskDrift(event) {
    if (this.#askDriftLogged) return;
    this.#askDriftLogged = true;
    try {
      const raw = event.data?.arguments;
      const preview = typeof raw === "string" ? raw : JSON.stringify(raw);
      this.#log(`[dsh-im-notify] ask_user_question tool/call yielded no questions \u2014 arguments typeof=${typeof raw} keys=${raw && typeof raw === "object" ? Object.keys(raw).join(",") : "-"} preview=${String(preview).slice(0, 300)}`, "warn");
    } catch {
    }
  }
  #pushPending(sessionId, targets, request) {
    const byKey = this.#pendingMap(sessionId, true);
    let entry = byKey.get(request.key);
    if (entry && entry.cards.length > 0) return;
    if (!entry) {
      entry = {
        key: request.key,
        kind: request.kind,
        askedAt: request.askedAt,
        questions: request.questions,
        toolName: request.toolName,
        reason: request.reason,
        timed: false,
        resolution: null,
        cards: []
      };
      byKey.set(request.key, entry);
    }
    const spoken = this.#spoken.get(sessionId) ?? {};
    for (const target of targets) {
      void Promise.resolve().then(() => this.#deliver({
        sessionId,
        kind: request.kind,
        title: target.title,
        fallbackTitle: spoken.label ?? null,
        chatId: target.chatId,
        replyToMessageId: target.replyToMessageId,
        pending: {
          key: entry.key,
          kind: entry.kind,
          askedAt: entry.askedAt,
          questions: entry.questions,
          toolName: entry.toolName,
          reason: entry.reason,
          note: request.note ?? null
        }
      })).then((sent) => {
        if (!sent?.messageId) return;
        entry.cards.push({ messageId: sent.messageId, chatId: target.chatId, title: sent.title ?? target.title ?? null });
        if (entry.resolution) this.#deliverResolved(sessionId, entry, entry.cards.at(-1), entry.resolution);
      }).catch((error) => this.#log(`[dsh-im-notify] pending deliver failed: ${error?.message ?? error}`, "warn"));
    }
  }
  #resolvePending(sessionId, entry, resolution) {
    entry.resolution = resolution;
    const byKey = this.#pending.get(sessionId);
    if (byKey) {
      byKey.delete(entry.key);
      if (byKey.size === 0) this.#pending.delete(sessionId);
    }
    for (const card of entry.cards) this.#deliverResolved(sessionId, entry, card, resolution);
  }
  #deliverResolved(sessionId, entry, card, resolution) {
    void Promise.resolve().then(() => this.#deliver({
      sessionId,
      kind: "resolved",
      chatId: card.chatId,
      messageId: card.messageId,
      pending: {
        key: entry.key,
        kind: entry.kind,
        askedAt: entry.askedAt,
        questions: entry.questions,
        toolName: entry.toolName,
        reason: entry.reason,
        note: null,
        title: card.title
      },
      resolution
    })).catch((error) => this.#log(`[dsh-im-notify] resolve deliver failed: ${error?.message ?? error}`, "warn"));
  }
  #closePending(sessionId, at) {
    const byKey = this.#pending.get(sessionId);
    if (!byKey) return;
    for (const entry of [...byKey.values()]) {
      this.#resolvePending(sessionId, entry, { outcome: "closed", detail: null, at });
    }
  }
  /**
   * Restart compensation: for every watch, read the session.follow snapshot,
   * re-push missed turn/end events with seq > watch.lastSeq, then fast-forward
   * the cursor. Also refreshes titles from the snapshot header and re-pushes
   * cards for requests still waiting on the human.
   */
  async compensate(signal) {
    const watches = [...this.#state.watches];
    for (const watch of watches) {
      if (signal?.aborted) return;
      try {
        const snapshot = await this.#gateway.sessionSnapshot(watch.sessionId, 60, signal);
        const header = snapshot.header;
        if (header?.id !== watch.sessionId) {
          this.#log(`[dsh-im-notify] watch ${watch.sessionId} no longer resolvable; keeping but flagging`, "warn");
          this.#state.updateWatch(watch.sessionId, { title: "\u26A0\uFE0F \u4F1A\u8BDD\u4E0D\u53EF\u7528" });
          continue;
        }
        const records = Array.isArray(snapshot.records) ? snapshot.records : [];
        const missed = [];
        for (const record of records) {
          const event = record?.event ?? record;
          if (event?.type !== "turn/end") continue;
          if (Number.isSafeInteger(event.seq) && event.seq > watch.lastSeq) missed.push(event);
        }
        const title = typeof header.title === "string" && header.title ? header.title : watch.title;
        for (const event of missed.slice(-3)) {
          await this.#deliver({
            sessionId: watch.sessionId,
            title,
            chatId: watch.chatId,
            replyToMessageId: watch.replyToMessageId,
            kind: event.data?.reason?.kind ?? "completed",
            startedAt: null,
            note: missed.length > 3 ? `\uFF08\u91CD\u542F\u8865\u53D1\uFF0C\u5171 ${missed.length} \u6761\uFF0C\u4EC5\u663E\u793A\u6700\u8FD1 3 \u6761\uFF09` : "\uFF08\u91CD\u542F\u8865\u53D1\uFF09"
          });
        }
        this.#state.updateWatch(watch.sessionId, { lastSeq: snapshot.cursor, title });
        const targets = [{ chatId: watch.chatId, replyToMessageId: watch.replyToMessageId, title }];
        for (const request of scanUnresolvedRequests(records)) {
          if (Date.now() - request.askedAt > PENDING_TTL_MS) continue;
          this.#pushPending(watch.sessionId, targets, { ...request, note: "\uFF08\u91CD\u542F\u8865\u53D1\uFF09" });
        }
      } catch (error) {
        this.#log(`[dsh-im-notify] compensate failed for ${watch.sessionId}: ${error?.message ?? error}`, "warn");
      }
    }
  }
};

// plugin-src/host/route-back.mjs
var RouteBack = class {
  #state;
  #gateway;
  #engine;
  #getFeishu;
  #log;
  constructor({ state, gateway, engine, getFeishu, log }) {
    this.#state = state;
    this.#gateway = gateway;
    this.#engine = engine;
    this.#getFeishu = getFeishu;
    this.#log = log;
  }
  /** @returns {Promise<boolean>} true when the message was routed */
  async maybeRoute(inbound) {
    const parentId = inbound.parentId ?? inbound.rootId;
    if (!parentId || !inbound.messageId) return false;
    const mapping = this.#state.getMapping(parentId);
    if (!mapping) return false;
    const text = inbound.text.trim();
    if (!text) {
      await this.#getFeishu().replyText(
        inbound.messageId,
        "\u5F15\u7528\u4E86\u4EFB\u52A1\u901A\u77E5\uFF0C\u4F46\u6CA1\u6709\u6587\u5B57\u5185\u5BB9\u3002\u8BF7\u5F15\u7528\u901A\u77E5\u6D88\u606F\u5E76\u76F4\u63A5\u8F93\u5165\u8981\u53D1\u7ED9\u8BE5\u4F1A\u8BDD\u7684\u6307\u4EE4\u3002"
      );
      return true;
    }
    const mode = this.#engine.isRunning(mapping.sessionId) ? "steer" : "queue";
    try {
      await this.#gateway.prompt(mapping.sessionId, text, { mode });
    } catch (error) {
      this.#log(`[dsh-im-notify] route-back prompt failed: ${error?.message ?? error}`, "warn");
      await this.#getFeishu().replyText(
        inbound.messageId,
        `\u274C \u9001\u8FBE\u5931\u8D25\uFF08${error?.message ?? error}\uFF09\u3002\u4F1A\u8BDD\u53EF\u80FD\u5DF2\u88AB\u6E05\u7406\uFF0C\u8BF7\u7528 /watchlist \u68C0\u67E5\u3002`
      );
      return true;
    }
    const label = mapping.title ?? mapping.sessionId.slice(0, 8);
    await this.#getFeishu().replyText(
      inbound.messageId,
      mode === "steer" ? `\u2705 \u5DF2\u4F5C\u4E3A\u8865\u5145\u6307\u4EE4\u6CE8\u5165\u8FD0\u884C\u4E2D\u7684\u4F1A\u8BDD\u300C${label}\u300D` : `\u2705 \u5DF2\u9001\u8FBE\u4F1A\u8BDD\u300C${label}\u300D\u5E76\u5F00\u59CB\u5904\u7406\uFF0C\u5B8C\u6210\u540E\u4F1A\u518D\u63A8\u9001`
    );
    return true;
  }
};

// plugin-src/host/registration.mjs
import * as Lark from "@larksuiteoapi/node-sdk";
import QRCode from "qrcode";
var QR_TTL_MS = 10 * 60 * 1e3;
var ADDONS = {
  preset: false,
  scopes: {
    tenant: [
      "im:message.p2p_msg:readonly",
      "im:message.group_at_msg:readonly",
      "im:message:send_as_bot"
    ]
  },
  events: {
    items: {
      tenant: ["im.message.receive_v1"]
    }
  }
};
var APP_PRESET = {
  name: "DSH Notify",
  description: "DeepSeek Harness \u4EFB\u52A1\u5B8C\u6210\u901A\u77E5\uFF1A/watch \u5173\u6CE8\u4F1A\u8BDD\uFF0C\u5B8C\u6210\u540E\u63A8\u9001\u5230\u98DE\u4E66\uFF0C\u5F15\u7528\u63A8\u9001\u5373\u53EF\u5411\u4F1A\u8BDD\u4E0B\u8FBE\u6307\u4EE4\u3002"
};
async function encodeQr(url) {
  return QRCode.toDataURL(url, {
    errorCorrectionLevel: "M",
    margin: 1,
    width: 320,
    type: "image/png"
  });
}
function maskAppId(appId) {
  if (typeof appId !== "string" || appId.length < 8) return appId ?? null;
  return `${appId.slice(0, 6)}\u2026${appId.slice(-4)}`;
}
function createRegistrationManager({
  getConfig,
  saveCredentials,
  log = () => {
  },
  registerApp: registerAppOverride
}) {
  const callRegisterApp = typeof registerAppOverride === "function" ? registerAppOverride : (options) => Lark.registerApp(options);
  let attempt = 0;
  let current = null;
  const qrCache = /* @__PURE__ */ new Map();
  async function cachedQr(url) {
    if (!url) return void 0;
    let encoded = qrCache.get(url);
    if (!encoded) {
      encoded = encodeQr(url).catch((error) => {
        if (qrCache.get(url) === encoded) qrCache.delete(url);
        throw error;
      });
      qrCache.set(url, encoded);
      if (qrCache.size >= 16) qrCache.delete(qrCache.keys().next().value);
    }
    return encoded;
  }
  function snapshot() {
    if (!current) return { state: "idle", attemptId: null };
    const { id, state, qrCodeUrl, expiresAt, pollIntervalMs, error } = current;
    return {
      state,
      attemptId: String(id),
      ...qrCodeUrl ? { qrCodeUrl } : {},
      expiresAt,
      pollIntervalMs: pollIntervalMs ?? 1800,
      remainingSeconds: expiresAt ? Math.max(0, Math.round((expiresAt - Date.now()) / 1e3)) : void 0,
      ...error ? { error } : {}
    };
  }
  async function begin(options = {}) {
    log(`[registration] begin called${options?.appId ? ` (repair appId=${options.appId})` : " (create new)"}`);
    cancel(String(attempt));
    attempt += 1;
    const id = attempt;
    const controller = new AbortController();
    const config = getConfig() ?? {};
    const entry = {
      id,
      controller,
      state: "starting",
      qrCodeUrl: null,
      startedAt: Date.now(),
      expiresAt: Date.now() + QR_TTL_MS,
      pollIntervalMs: 5e3,
      error: null,
      domainSwitched: false
    };
    current = entry;
    const finish = (state, error = null) => {
      if (current !== entry) return;
      entry.state = state;
      if (error) entry.error = { code: state, message: String(error?.message ?? error) };
    };
    const expiry = setTimeout(() => {
      if (current === entry && !["succeeded", "error", "cancelled"].includes(entry.state)) {
        controller.abort(new DOMException("QR expired", "AbortError"));
        finish("expired");
      }
    }, QR_TTL_MS);
    const clearExpiry = () => clearTimeout(expiry);
    void (async () => {
      try {
        log("[registration] calling Lark.registerApp\u2026");
        const result = await callRegisterApp({
          ...config.domain === "lark" ? { domain: "accounts.larksuite.com" } : {},
          source: "dsh-im-notify",
          // repair mode passes the existing appId (SDK sends it as clientID);
          // create mode asks the landing page to create a fresh app.
          ...options?.appId ? { appId: String(options.appId) } : { createOnly: true },
          appPreset: APP_PRESET,
          addons: ADDONS,
          signal: controller.signal,
          onQRCodeReady: (qr) => {
            const url = typeof qr === "string" ? qr : qr?.url;
            log(`[registration] onQRCodeReady payload=${typeof qr}${qr && typeof qr === "object" ? ` keys={${Object.keys(qr).join(",")}}` : ""} url.length=${url ? String(url).length : "n/a"}`);
            if (current !== entry || typeof url !== "string" || url === "") return;
            entry.qrCodeUrl = url;
            const expireIn = typeof qr?.expireIn === "number" && qr.expireIn > 0 ? qr.expireIn : null;
            if (expireIn) entry.expiresAt = Date.now() + expireIn * 1e3;
            if (entry.state === "starting") entry.state = "qr_ready";
          },
          onStatusChange: (change) => {
            const status = typeof change === "string" ? change : change?.status;
            log(`[registration] onStatusChange status=${status}`);
            if (current !== entry) return;
            if (status === "domain_switched") entry.domainSwitched = true;
            if (status === "polling" && entry.state === "starting" && entry.qrCodeUrl) entry.state = "qr_ready";
          }
        });
        if (current !== entry) return;
        entry.state = "saving";
        await saveCredentials({
          appId: result?.client_id,
          appSecret: result?.client_secret,
          openId: result?.user_info?.open_id,
          domain: entry.domainSwitched || config.domain === "lark" ? "lark" : config.domain ?? "feishu"
        });
        entry.state = "succeeded";
        entry.qrCodeUrl = null;
        log("[dsh-im-notify] QR registration succeeded \u2014 credentials saved, Host restart required");
      } catch (error) {
        if (controller.signal.aborted) {
          if (current === entry && entry.state !== "expired") finish("cancelled");
        } else {
          const code = error?.failure?.code ?? error?.code;
          finish("error", code === "access_denied" ? new Error("\u7528\u6237\u5728\u98DE\u4E66\u4FA7\u62D2\u7EDD\u4E86\u6388\u6743") : code === "expired_token" ? new Error("\u4E8C\u7EF4\u7801\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u53D1\u8D77") : error);
          log(`[dsh-im-notify] QR registration failed: ${error?.message ?? error}`, "warn");
        }
      } finally {
        clearExpiry();
      }
    })();
    const deadline = Date.now() + 2e4;
    while (current === entry && !entry.qrCodeUrl && Date.now() < deadline) {
      await new Promise((resolve2) => setTimeout(resolve2, 200));
    }
    const snap = snapshot();
    const dataUrl = snap.qrCodeUrl ? await cachedQr(snap.qrCodeUrl) : void 0;
    log(`[registration] begin returning state=${snap.state} qrUrl=${snap.qrCodeUrl ? "yes" : "no"} dataUrl=${dataUrl ? dataUrl.length + "ch" : "none"} waitedMs=${Date.now() - entry.startedAt}`);
    return {
      ...snap,
      ...dataUrl ? { qrCodeDataUrl: dataUrl } : {}
    };
  }
  async function poll(attemptId) {
    if (!current || String(current.id) !== String(attemptId)) {
      log(`[registration] poll STALE attemptId=${attemptId} current=${current ? current.id : "null"}`);
      return { ok: false, error: { code: "stale-attempt", message: "\u8BE5\u626B\u7801\u4F1A\u8BDD\u5DF2\u7ED3\u675F\uFF0C\u8BF7\u91CD\u65B0\u53D1\u8D77\u3002" } };
    }
    const snap = snapshot();
    return {
      ok: true,
      ...snap,
      ...snap.state === "succeeded" ? { appIdMasked: maskAppId(getConfig()?.appId) } : {},
      ...snap.qrCodeUrl ? { qrCodeDataUrl: await cachedQr(snap.qrCodeUrl) } : {}
    };
  }
  function cancel(attemptId) {
    if (!current) return false;
    if (attemptId != null && String(current.id) !== String(attemptId)) return false;
    if (!["succeeded", "error", "cancelled", "expired"].includes(current.state)) {
      current.state = "cancelled";
      current.controller.abort(new DOMException("cancelled", "AbortError"));
    }
    current = null;
    return true;
  }
  return {
    begin,
    poll,
    cancel,
    snapshot,
    get activeAttemptId() {
      return current ? String(current.id) : null;
    }
  };
}

// plugin-src/host/settings-rpc.mjs
var RPC_KEY = "dsh-im-notify";
function isLoopbackAuthority(authority) {
  if (!authority) return false;
  try {
    const url = new URL(`http://${authority}`);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return false;
    const hostname = url.hostname.replace(/\.$/, "");
    return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  } catch {
    return false;
  }
}
function isLoopbackRequest(request) {
  if (!isLoopbackAuthority(request.headers.get("host"))) return false;
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    const url = new URL(origin);
    return ["http:", "https:"].includes(url.protocol) && isLoopbackAuthority(url.host);
  } catch {
    return false;
  }
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function reply(rpcId, result) {
  const value = result?.ok === false ? { ...result, error: { details: {}, ...result.error } } : result;
  return Response.json({ type: "server-response", rpcId, result: value });
}
function nodeReply(response, status, body, contentType = "application/json") {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  response.writeHead(status, { "content-type": `${contentType}; charset=utf-8`, "content-length": Buffer.byteLength(payload) });
  response.end(payload);
}
function isLoopbackNodeRequest(request) {
  if (!isLoopbackAuthority(request.headers?.host)) return false;
  const origin = request.headers?.origin;
  if (origin === void 0) return true;
  try {
    const url = new URL(origin);
    return ["http:", "https:"].includes(url.protocol) && isLoopbackAuthority(url.host);
  } catch {
    return false;
  }
}
async function handleNodeRequest(request, response, handler, log) {
  try {
    if (!isLoopbackNodeRequest(request)) return nodeReply(response, 403, "forbidden", "text/plain");
    if (request.method !== "POST") return nodeReply(response, 405, "method not allowed", "text/plain");
    const contentType = String(request.headers?.["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
    if (contentType !== "application/json") return nodeReply(response, 415, "content type must be application/json", "text/plain");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let message;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return nodeReply(response, 400, "body is not JSON", "text/plain");
    }
    const rpcId = typeof message?.rpcId === "string" ? message.rpcId : "invalid-request";
    const call = message?.payload;
    if (!isRecord(message) || message.type !== "client-request" || message.method !== RPC_KEY || !isRecord(call) || typeof call.method !== "string" || !Object.hasOwn(call, "payload")) {
      return nodeReply(response, 200, { type: "server-response", rpcId, result: { ok: false, error: { code: "bad-request", message: "Invalid settings request." } } });
    }
    try {
      log(`[settings-rpc] ${call.method} invoked`);
      const result = await handler(call.method, call.payload);
      log(`[settings-rpc] ${call.method} \u2192 ${result?.ok ? "ok" : `error:${result?.error?.code}`}`);
      return nodeReply(response, 200, { type: "server-response", rpcId, result: result ?? { ok: true, value: null } });
    } catch (error) {
      log(`[dsh-im-notify] settings rpc ${call.method} failed: ${error?.message ?? error}`, "warn");
      return nodeReply(response, 500, "settings handler failed", "text/plain");
    }
  } catch (error) {
    try {
      nodeReply(response, 500, "internal error", "text/plain");
    } catch {
    }
    log(`[dsh-im-notify] settings route error: ${error?.message ?? error}`, "warn");
  }
}
function installWebServerRoute(ctx, handler, { log = () => {
} } = {}) {
  if (typeof ctx?.inject !== "function") return () => {
  };
  let unregister = null;
  let cancelInject = null;
  try {
    cancelInject = ctx.inject(["webServer"], (wsCtx) => {
      wsCtx.effect(() => {
        if (typeof wsCtx?.webServer?.register !== "function") return () => {
        };
        log("[dsh-im-notify] settings route mounted on webServer (exact)");
        unregister = wsCtx.webServer.register({
          kind: "exact",
          path: `/api/${RPC_KEY}`,
          handler: (request, response) => handleNodeRequest(request, response, handler, log)
        });
        return () => {
          try {
            unregister?.();
          } catch {
          }
          unregister = null;
        };
      }, "dsh-im-notify: settings webServer route");
    });
  } catch (error) {
    log(`[dsh-im-notify] webServer route mount failed: ${error?.message ?? error}`, "warn");
  }
  return () => {
    try {
      cancelInject?.();
    } catch {
    }
    try {
      unregister?.();
    } catch {
    }
  };
}
function installSettingsRpc(ctx, handler, { log = () => {
} } = {}) {
  const stopRoute = installWebServerRoute(ctx, handler, { log });
  if (typeof ctx?.connection?.fetch?.register !== "function") {
    log("[dsh-im-notify] Host Connection Fetch registry unavailable \u2014 webServer route only", "warn");
    return stopRoute;
  }
  const unregister = ctx.connection.fetch.register({
    path: `/api/${RPC_KEY}`,
    methods: ["POST"],
    requestBody: "buffered",
    async fetch(request) {
      if (!isLoopbackRequest(request)) return new Response("forbidden", { status: 403 });
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
        return new Response("content type must be application/json", { status: 415 });
      }
      let message;
      try {
        message = await request.json();
      } catch {
        return new Response("body is not JSON", { status: 400 });
      }
      const rpcId = typeof message?.rpcId === "string" ? message.rpcId : "invalid-request";
      const call = message?.payload;
      if (!isRecord(message) || message.type !== "client-request" || message.method !== RPC_KEY || !isRecord(call) || typeof call.method !== "string" || !Object.hasOwn(call, "payload")) {
        return reply(rpcId, { ok: false, error: { code: "bad-request", message: "Invalid settings request." } });
      }
      try {
        log(`[settings-rpc] ${call.method} invoked`);
        const result = await handler(call.method, call.payload, request.signal);
        log(`[settings-rpc] ${call.method} \u2192 ${result?.ok ? "ok" : `error:${result?.error?.code}`}`);
        return reply(rpcId, result ?? { ok: true, value: null });
      } catch (error) {
        log(`[dsh-im-notify] settings rpc ${call.method} failed: ${error?.message ?? error}`, "warn");
        return new Response("settings handler failed", { status: 500 });
      }
    }
  });
  return () => {
    try {
      unregister?.();
    } catch {
    }
    stopRoute();
  };
}

// plugin-src/host/index.mjs
var name = "dsh-im-notify";
var inject = ["connection", "typertGateway"];
var PLUGIN_VERSION = "0.4.1";
var HELP = [
  "dsh-im-notify \xB7 \u4EFB\u52A1\u5B8C\u6210\u901A\u77E5 + \u51B3\u65AD\u901A\u77E5 + \u8F7B\u91CF\u9065\u63A7",
  "",
  "\u3010\u901A\u77E5\u3011",
  "/watch <\u4F1A\u8BDDID\u6216\u5E8F\u53F7> \u2014 \u5173\u6CE8\u4F1A\u8BDD\uFF0C\u5B8C\u6210\u540E\u63A8\u9001",
  "/watchall \u2014 \u6240\u6709\u672A\u5173\u6CE8\u4F1A\u8BDD\u5B8C\u6210\u540E\u90FD\u63A8\u9001\u5230\u672C\u804A\u5929\uFF08/watchall off \u5173\u95ED\uFF09",
  "/watchlist \u2014 \u67E5\u770B\u672C\u804A\u5929\u5173\u6CE8\u7684\u4F1A\u8BDD",
  "/unwatch <\u4F1A\u8BDDID\u6216\u5E8F\u53F7> \u2014 \u53D6\u6D88\u5173\u6CE8",
  "/unwatchall \u2014 \u4E00\u952E\u6E05\u7A7A\uFF1A\u53D6\u6D88\u672C\u804A\u5929\u5168\u90E8\u5173\u6CE8\u5E76\u5173\u95ED\u5168\u91CF\u63A8\u9001",
  "/sessions \u2014 \u5217\u51FA\u6700\u8FD1\u4F1A\u8BDD\uFF08\u914D\u5408 /watch\u3001/use \u5E8F\u53F7\uFF09",
  "",
  "\u3010\u51B3\u65AD\u901A\u77E5\u3011\u4F1A\u8BDD\u7B49\u5F85\u4F60\u56DE\u7B54/\u6388\u6743\u65F6\u7ACB\u5373\u63A8\u9001\uFF0C\u5904\u7406\u540E\u5361\u7247\u81EA\u52A8\u66F4\u65B0",
  "/pending \u2014 \u67E5\u770B\u51B3\u65AD\u901A\u77E5\u5F00\u5173",
  "/pending questions|approvals|all on|off \u2014 \u5F00\u5173\u5F85\u56DE\u7B54\u63D0\u95EE / \u5F85\u6388\u6743\u5BA1\u6279",
  "",
  "\u3010\u4F1A\u8BDD\u9065\u63A7\u3011",
  "/workspaces \u2014 \u5217\u51FA\u5DE5\u4F5C\u533A",
  "/ws <\u5E8F\u53F7> \u2014 \u9009\u62E9 /new \u7684\u9ED8\u8BA4\u5DE5\u4F5C\u533A",
  "/new [\u6807\u9898] \u2014 \u5728\u6240\u9009\u5DE5\u4F5C\u533A\u521B\u5EFA\u65B0\u4F1A\u8BDD\u5E76\u7ED1\u5B9A\u672C\u804A\u5929",
  "/use <\u4F1A\u8BDDID\u6216\u5E8F\u53F7> \u2014 \u628A\u672C\u804A\u5929\u7ED1\u5B9A\u5230\u5DF2\u6709\u4F1A\u8BDD",
  "/unbind \u2014 \u89E3\u9664\u7ED1\u5B9A",
  "/status \u2014 \u63D2\u4EF6\u72B6\u6001",
  "",
  "\u7ED1\u5B9A\u540E\uFF1A\u76F4\u63A5\u53D1\u6587\u5B57 = \u53D1\u9001\u5230\u8BE5\u4F1A\u8BDD\uFF08\u8FD0\u884C\u4E2D=\u8FFD\u52A0\u6307\u4EE4\uFF0C\u7A7A\u95F2=\u65B0\u4EFB\u52A1\uFF09\u3002",
  "\u63A8\u9001\u6765\u4E4B\u540E\uFF1A\u5F15\u7528\u90A3\u6761\u63A8\u9001\u6D88\u606F\u76F4\u63A5\u56DE\u590D\uFF0C\u5185\u5BB9\u76F4\u8FBE\u5BF9\u5E94\u4F1A\u8BDD\u3002"
].join("\n");
function apply(ctx, config = {}) {
  let debugFile = null;
  const log = (message, level = "info") => {
    const target = ctx?.logger ?? console;
    try {
      (target[level] ?? target.log).call(target, message);
    } catch {
      console.log(message);
    }
    if (debugFile) {
      try {
        appendFileSync(debugFile, `${(/* @__PURE__ */ new Date()).toISOString()} [${level}] ${message}
`);
      } catch {
      }
    }
  };
  const dir = stateDirectory(config);
  try {
    debugFile = join2(dir, "debug.log");
  } catch {
    debugFile = null;
  }
  log(`[dsh-im-notify] host module loaded (version ${PLUGIN_VERSION})`);
  const state = new StateStore(dir, log);
  let gateway = null;
  let engine = null;
  let feishu = null;
  const registration = createRegistrationManager({
    getConfig: () => state.config,
    saveCredentials: async ({ appId, appSecret, openId, domain }) => {
      const owners = Array.isArray(state.config.ownerOpenIds) && state.config.ownerOpenIds.length > 0 ? state.config.ownerOpenIds : openId ? [openId] : [];
      state.config = { ...state.config, appId, appSecret, domain, ownerOpenIds: owners };
      await state.save();
      if (typeof attemptStart === "function") {
        if (retryTimer) clearRetry();
        void attemptStart();
      }
    },
    log
  });
  const connection = { state: "offline", error: null, attempts: 0 };
  let retryTimer = null;
  let attemptStart = null;
  async function settingsStatus() {
    return {
      configured: state.configured,
      appIdMasked: state.configured ? maskAppId(state.config.appId) : null,
      domain: state.config.domain ?? "feishu",
      watchCount: state.watches.length,
      watchAll: state.watchAll ? { enabled: true, chatId: state.watchAll.chatId, startedAt: state.watchAll.startedAt } : { enabled: false },
      mappingCount: Object.keys(state.mappings).length,
      botReady: feishu?.status?.ready === true,
      botStartedAt: feishu?.status?.startedAt ?? null,
      connection: { ...connection },
      appId: state.configured ? state.config.appId : null,
      registration: registration.snapshot(),
      notifyQuestions: state.config.notifyQuestions !== false,
      notifyApprovals: state.config.notifyApprovals !== false,
      pendingCount: engine ? [...engine.pendingSessions()].reduce((sum, sessionId) => sum + engine.pendingFor(sessionId).length, 0) : 0,
      watches: state.watches.map((watch) => ({
        sessionId: watch.sessionId,
        title: watch.title,
        chatId: watch.chatId,
        addedAt: watch.watchStartedAt,
        running: engine?.isRunning(watch.sessionId) === true,
        waiting: engine?.pendingFor(watch.sessionId) ?? []
      }))
    };
  }
  const stopSettingsRpc = installSettingsRpc(ctx, async (method, payload) => {
    switch (method) {
      case "status":
        return { ok: true, value: await settingsStatus() };
      case "config.update": {
        const applied = state.setOptions({
          notifyQuestions: payload?.notifyQuestions,
          notifyApprovals: payload?.notifyApprovals
        });
        if (applied.length === 0) {
          return { ok: false, error: { code: "bad-request", message: "\u6CA1\u6709\u53EF\u66F4\u65B0\u7684\u9009\u9879\uFF08\u652F\u6301 notifyQuestions / notifyApprovals \u5E03\u5C14\u503C\uFF09\u3002" } };
        }
        log(`[dsh-im-notify] options updated: ${applied.join(", ")}`);
        return { ok: true, value: await settingsStatus() };
      }
      case "registration.begin": {
        const value = await registration.begin(payload ?? {});
        return { ok: true, value };
      }
      case "registration.poll": {
        const polled = await registration.poll(payload?.attemptId);
        if (polled?.ok === false) return polled;
        const { ok: _ignored, ...value } = polled ?? {};
        return { ok: true, value };
      }
      case "registration.cancel":
        registration.cancel(payload?.attemptId);
        return { ok: true, value: { cancelled: true } };
      case "connection.retry":
        if (typeof attemptStart !== "function") {
          return { ok: false, error: { code: "bad-request", message: "\u5C1A\u672A\u914D\u7F6E\uFF0C\u6CA1\u6709\u53EF\u91CD\u8BD5\u7684\u8FDE\u63A5\u3002" } };
        }
        if (retryTimer) clearRetry();
        void attemptStart();
        return { ok: true, value: await settingsStatus() };
      case "watch.remove":
        state.removeWatch(String(payload?.chatId ?? ""), String(payload?.sessionId ?? ""));
        return { ok: true, value: await settingsStatus() };
      case "watch.clear":
        for (const watch of [...state.watches]) state.removeWatch(watch.chatId, watch.sessionId);
        return { ok: true, value: await settingsStatus() };
      default:
        return { ok: false, error: { code: "bad-request", message: `Unknown method: ${method}` } };
    }
  }, { log });
  gateway = createGateway(ctx, log);
  const abort = new AbortController();
  const { signal } = abort;
  async function resolveCardTitle(sessionId, title, fallbackTitle) {
    let cardTitle = title ?? fallbackTitle ?? null;
    if (!cardTitle) {
      try {
        const snap = await gateway.sessionSnapshot(sessionId, 40, signal);
        cardTitle = typeof snap.header?.title === "string" && snap.header.title || pickSessionLabel(snap.records) || null;
      } catch {
      }
    }
    return cardTitle;
  }
  const createFeishu = () => new FeishuRuntime({
    config: state.config,
    log,
    // Inbound handling must NEVER leak a rejection to the Host process —
    // an unhandled rejection from the SDK event dispatcher is treated as a
    // FATAL load failure by dsh-desktop (host exits, crash dialog).
    onEvent: (inbound) => {
      Promise.resolve(handleInbound(inbound)).catch((error) => {
        log(`[dsh-im-notify] inbound handling error: ${error?.message ?? error}`, "error");
      });
    },
    onReady: () => {
      void engine.compensate(signal).catch(() => void 0);
    }
  });
  feishu = createFeishu();
  engine = new WatchEngine({
    state,
    gateway,
    // Three payload shapes (see watch-engine.mjs):
    //   completion: {kind: turn-end reason, summary, startedAt, …}
    //   pending:    {kind: 'question'|'approval', pending:{…}} → {messageId, title}
    //   resolved:   {kind: 'resolved', messageId, pending, resolution} → patches the card
    deliver: async (payload) => {
      const { sessionId, chatId, replyToMessageId } = payload;
      if (payload.kind === "question" || payload.kind === "approval") {
        const cardTitle2 = await resolveCardTitle(sessionId, payload.title, payload.fallbackTitle);
        const card2 = buildPendingCard({ ...payload.pending, title: cardTitle2, sessionId });
        const messageId2 = await feishu.sendCard({ chatId, replyToMessageId, card: card2 });
        if (messageId2) state.addMapping(messageId2, sessionId, cardTitle2);
        return messageId2 ? { messageId: messageId2, title: cardTitle2 } : null;
      }
      if (payload.kind === "resolved") {
        if (!payload.messageId) return;
        const card2 = buildPendingCard({ ...payload.pending, title: payload.pending.title, sessionId, resolution: payload.resolution });
        await feishu.patchCard(payload.messageId, card2);
        return;
      }
      const { title, summary, fallbackTitle, kind, startedAt, note } = payload;
      const cardTitle = await resolveCardTitle(sessionId, title, fallbackTitle);
      let summaryText = summary ?? null;
      if (!summaryText) {
        try {
          const snap = await gateway.sessionSnapshot(sessionId, 40, signal);
          summaryText = pickLastAssistantSummary(snap.records, 0);
        } catch {
        }
      }
      const card = buildCompletionCard({ title: cardTitle, summary: summaryText, sessionId, kind, startedAt, note });
      const messageId = await feishu.sendCard({ chatId, replyToMessageId, card });
      if (messageId) state.addMapping(messageId, sessionId, cardTitle);
    },
    log
  });
  const routeBack = new RouteBack({ state, gateway, engine, getFeishu: () => feishu, log });
  const lastListings = /* @__PURE__ */ new Map();
  const lastWorkspaces = /* @__PURE__ */ new Map();
  const extractSpokenText = (blocks) => {
    if (typeof blocks === "string") return blocks;
    if (!Array.isArray(blocks)) return "";
    return blocks.filter((block) => block && typeof block === "object" && block.type === "text" && typeof block.text === "string").map((block) => block.text).join("").trim();
  };
  const pickSessionLabel = (records) => {
    if (!Array.isArray(records)) return null;
    for (let i = records.length - 1; i >= 0; i--) {
      const record = records[i] ?? {};
      const event = record.event ?? record;
      const kind = event.type ?? record.type;
      const data = event.data ?? record.data ?? {};
      const message = data.message ?? {};
      const isUser = kind === "user/message" || kind === "user" || message.role === "user" || data.role === "user" || record.role === "user";
      if (!isUser) continue;
      const text = extractSpokenText(message.content ?? data.content ?? data.text ?? record.content).replace(/\s+/g, " ").trim();
      if (!text || isSystemText(text)) continue;
      return text.length > 36 ? `${text.slice(0, 36)}\u2026` : text;
    }
    return null;
  };
  const pickLastAssistantSummary = (records, maxChars = 0) => {
    if (!Array.isArray(records)) return null;
    for (let i = records.length - 1; i >= 0; i--) {
      const record = records[i] ?? {};
      const event = record.event ?? record;
      const kind = event.type ?? record.type;
      const data = event.data ?? record.data ?? {};
      const message = data.message ?? {};
      const isAssistant = kind === "assistant/message" || kind === "assistant" || message.role === "assistant" || data.role === "assistant" || record.role === "assistant";
      if (!isAssistant) continue;
      const text = extractSpokenText(message.content ?? data.content ?? data.text ?? record.content).trim();
      if (!text) continue;
      return maxChars > 0 && text.length > maxChars ? `${text.slice(0, maxChars)}\u2026` : text;
    }
    return null;
  };
  const relTime = (value) => {
    const ms = Date.now() - value;
    if (!Number.isFinite(ms) || ms < 0) return "";
    const minutes = Math.round(ms / 6e4);
    if (minutes < 1) return "\u521A\u521A";
    if (minutes < 60) return `${minutes}\u5206\u949F\u524D`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}\u5C0F\u65F6\u524D`;
    return `${Math.round(hours / 24)}\u5929\u524D`;
  };
  async function listSessions(limit = 15) {
    const baseline = await gateway.workspaceBaseline(signal);
    const workspaces = Array.isArray(baseline?.items) ? baseline.items : [];
    const flat = [];
    for (const workspace of workspaces) {
      for (const sessionId of Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []) {
        flat.push({ sessionId, workspace: basename(String(workspace?.path ?? workspace?.workspaceId ?? "")) });
      }
    }
    const tail = flat.slice(-limit);
    const items = [];
    for (const entry of tail) {
      let title = null;
      let createdAt = null;
      try {
        const snapshot = await gateway.sessionSnapshot(entry.sessionId, 6, signal);
        title = typeof snapshot.header?.title === "string" && snapshot.header.title || pickSessionLabel(snapshot.records) || null;
        const created = Date.parse(snapshot.header?.createdAt ?? "");
        if (Number.isFinite(created)) createdAt = created;
      } catch {
      }
      items.push({ ...entry, title, createdAt });
    }
    items.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    return items;
  }
  const shortId = (sessionId) => String(sessionId).replace(/^session-/, "").slice(0, 8);
  const onOff = (flag) => flag === false ? "\u26D4 \u5173" : "\u2705 \u5F00";
  function pendingSummary() {
    if (!engine) return "";
    let questions = 0;
    let approvals = 0;
    let sessions = 0;
    for (const sessionId of engine.pendingSessions()) {
      const items = engine.pendingFor(sessionId);
      if (items.length === 0) continue;
      sessions += 1;
      for (const item of items) {
        if (item.kind === "approval") approvals += 1;
        else questions += 1;
      }
    }
    if (sessions === 0) return "";
    return `${sessions} \u4E2A\u4F1A\u8BDD\uFF08\u2753${questions} \u{1F510}${approvals}\uFF09`;
  }
  async function resolveWatchTarget(chatId, arg) {
    const trimmed = arg.trim();
    if (/^\d+$/.test(trimmed)) {
      const listing2 = lastListings.get(chatId);
      const index = Number(trimmed) - 1;
      if (!listing2 || Date.now() - listing2.at > 10 * 60 * 1e3) {
        return { error: "\u5E8F\u53F7\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u5148\u6267\u884C /sessions" };
      }
      if (index < 0 || index >= listing2.items.length) return { error: "\u5E8F\u53F7\u8D85\u51FA\u8303\u56F4" };
      const item = listing2.items[index];
      return { sessionId: item.sessionId, title: item.title };
    }
    if (trimmed.length < 4) return { error: "\u8BF7\u63D0\u4F9B\u81F3\u5C11 4 \u4F4D\u4F1A\u8BDD ID \u524D\u7F00\uFF0C\u6216\u5148 /sessions \u518D\u7528\u5E8F\u53F7" };
    const listing = await listSessions(30);
    const hits = listing.filter((item) => item.sessionId.startsWith(trimmed.toLowerCase()));
    if (hits.length === 0) return { error: "\u6CA1\u6709\u5339\u914D\u7684\u4F1A\u8BDD\uFF0C\u8BD5\u8BD5 /sessions \u67E5\u770B\u5217\u8868" };
    if (hits.length > 1) return { error: `\u524D\u7F00\u5339\u914D\u5230 ${hits.length} \u4E2A\u4F1A\u8BDD\uFF0C\u8BF7\u63D0\u4F9B\u66F4\u957F\u524D\u7F00` };
    return { sessionId: hits[0].sessionId, title: hits[0].title };
  }
  const hintCooldown = /* @__PURE__ */ new Map();
  async function handleInbound(inbound) {
    if (!inbound.messageId || !inbound.chatId) return;
    try {
      if (await routeBack.maybeRoute(inbound)) return;
    } catch (error) {
      log(`[dsh-im-notify] route-back error: ${error?.message ?? error}`, "warn");
    }
    const text = stripMentions(inbound.text);
    if (!text.startsWith("/")) {
      const active = state.getActiveSession(inbound.chatId);
      if (active && state.isOwner(inbound.senderOpenId)) {
        try {
          const running = engine.isRunning(active.sessionId);
          await gateway.prompt(active.sessionId, text, { mode: running ? "steer" : "queue", signal });
          await feishu.replyText(
            inbound.messageId,
            running ? `\u2705 \u5DF2\u6CE8\u5165\u8FD0\u884C\u4E2D\u7684\u4F1A\u8BDD ${shortId(active.sessionId)}` : `\u2705 \u5DF2\u53D1\u9001\u7ED9\u4F1A\u8BDD ${shortId(active.sessionId)}`
          );
        } catch (error) {
          log(`prompt to active session failed: ${error?.message ?? error}`, "warn");
          await feishu.replyText(
            inbound.messageId,
            `\u26A0\uFE0F \u53D1\u9001\u5931\u8D25\uFF1A${error?.message ?? error}
\u4F1A\u8BDD\u53EF\u80FD\u5DF2\u4E0D\u53EF\u7528\uFF0C/unbind \u89E3\u7ED1\u6216 /use \u6362\u4E00\u4E2A\u3002`
          );
        }
        return;
      }
      const last = hintCooldown.get(inbound.chatId) ?? 0;
      if (Date.now() - last > 6 * 60 * 60 * 1e3 && text) {
        hintCooldown.set(inbound.chatId, Date.now());
        await feishu.replyText(
          inbound.messageId,
          "\u672C\u673A\u5668\u4EBA\u53EA\u505A\u4EFB\u52A1\u5B8C\u6210\u901A\u77E5\u4E0E\u4F1A\u8BDD\u9065\u63A7\u3002\u53D1\u9001 /help \u67E5\u770B\u7528\u6CD5\uFF1B/new \u53EF\u65B0\u5EFA\u4F1A\u8BDD\uFF0C/use \u53EF\u7ED1\u5B9A\u5DF2\u6709\u4F1A\u8BDD\u3002"
        );
      }
      return;
    }
    if (!state.isOwner(inbound.senderOpenId)) {
      log(`rejected non-owner: sender=${inbound.senderOpenId} configuredOwners=${(state.config.ownerOpenIds ?? []).join(",") || "(none)"}`, "warn");
      await feishu.replyText(inbound.messageId, "\u26D4 \u8BE5\u673A\u5668\u4EBA\u4EC5\u9650\u7BA1\u7406\u5458\u4F7F\u7528\u3002");
      return;
    }
    const [command, ...rest] = text.split(/\s+/);
    const arg = rest.join(" ");
    try {
      switch (command) {
        case "/help":
          await feishu.replyText(inbound.messageId, HELP);
          return;
        case "/sessions": {
          const items = await listSessions(15);
          lastListings.set(inbound.chatId, { at: Date.now(), items });
          if (items.length === 0) {
            await feishu.replyText(inbound.messageId, "\u5F53\u524D\u6CA1\u6709\u53EF\u5217\u51FA\u7684\u4F1A\u8BDD\u3002");
            return;
          }
          const lines = items.map((item, index) => `${index + 1}. ${item.title ?? "\uFF08\u65E0\u5185\u5BB9\uFF09"} \xB7 ${item.workspace}${item.createdAt ? ` \xB7 ${relTime(item.createdAt)}` : ""} \xB7 id:${shortId(item.sessionId)}`);
          await feishu.replyText(
            inbound.messageId,
            ["\u6700\u8FD1\u4F1A\u8BDD\uFF08/watch \u5E8F\u53F7 \u5373\u53EF\u5173\u6CE8\uFF09\uFF1A", ...lines].join("\n")
          );
          return;
        }
        case "/watch": {
          if (!arg) {
            await feishu.replyText(inbound.messageId, "\u7528\u6CD5\uFF1A/watch <\u4F1A\u8BDDID\u524D\u7F00 \u6216 /sessions \u5E8F\u53F7>");
            return;
          }
          const resolved = await resolveWatchTarget(inbound.chatId, arg);
          if (resolved.error) {
            await feishu.replyText(inbound.messageId, `\u274C ${resolved.error}`);
            return;
          }
          const snapshot = await gateway.sessionSnapshot(resolved.sessionId, 1, signal);
          state.addWatch({
            chatId: inbound.chatId,
            sessionId: resolved.sessionId,
            title: resolved.title,
            lastSeq: snapshot.cursor,
            replyToMessageId: inbound.messageId,
            watchStartedAt: (/* @__PURE__ */ new Date()).toISOString()
          });
          await feishu.replyText(
            inbound.messageId,
            `\u2B50 \u5DF2\u5173\u6CE8\u300C${resolved.title ?? resolved.sessionId.slice(0, 8)}\u300D\u3002\u4EFB\u52A1\u5B8C\u6210\u540E\u4F1A\u4EE5\u56DE\u590D\u672C\u6761\u6D88\u606F\u7684\u5F62\u5F0F\u63A8\u9001\uFF1B\u5F15\u7528\u63A8\u9001\u53EF\u76F4\u63A5\u5411\u8BE5\u4F1A\u8BDD\u4E0B\u8FBE\u6307\u4EE4\u3002`
          );
          return;
        }
        case "/watchall": {
          if (arg.trim().toLowerCase() === "off") {
            if (!state.watchAll) {
              await feishu.replyText(inbound.messageId, "\u5168\u91CF\u63A8\u9001\u672C\u6765\u5C31\u6CA1\u5F00\u542F\u3002");
              return;
            }
            state.setWatchAll(null);
            await feishu.replyText(inbound.messageId, "\u5DF2\u5173\u95ED\u5168\u91CF\u63A8\u9001\u3002\u4E4B\u540E\u53EA\u6709 /watch \u5173\u6CE8\u7684\u4F1A\u8BDD\u4F1A\u63A8\u9001\u3002");
            return;
          }
          state.setWatchAll({
            chatId: inbound.chatId,
            replyToMessageId: inbound.messageId,
            startedAt: (/* @__PURE__ */ new Date()).toISOString()
          });
          await feishu.replyText(
            inbound.messageId,
            "\u{1F514} \u5DF2\u5F00\u542F\u5168\u91CF\u63A8\u9001\uFF1A\u6240\u6709\u672A\u88AB /watch \u5173\u6CE8\u7684\u4F1A\u8BDD\u5B8C\u6210\u540E\u90FD\u4F1A\u63A8\u9001\u5230\u672C\u804A\u5929\u3002\u4E00\u65E6 /watch \u5173\u6CE8\u4E86\u67D0\u4E2A\u4F1A\u8BDD\uFF0C\u5B83\u53EA\u63A8\u7ED9\u5173\u6CE8\u76EE\u6807\u3002/watchall off \u5173\u95ED\u3002"
          );
          return;
        }
        case "/unwatch": {
          const watches = state.watchesIn(inbound.chatId);
          if (!arg) {
            await feishu.replyText(inbound.messageId, "\u7528\u6CD5\uFF1A/unwatch <\u4F1A\u8BDDID\u524D\u7F00 \u6216 watchlist \u5E8F\u53F7>");
            return;
          }
          const index = /^\d+$/.test(arg) ? Number(arg) - 1 : -1;
          const target = index >= 0 ? watches[index] : void 0;
          if (target) {
            state.removeWatch(inbound.chatId, target.sessionId);
            await feishu.replyText(inbound.messageId, `\u5DF2\u53D6\u6D88\u5173\u6CE8\u300C${target.title ?? target.sessionId.slice(0, 8)}\u300D\u3002`);
            return;
          }
          const hits = watches.filter((watch) => watch.sessionId.startsWith(arg.toLowerCase()));
          if (hits.length === 1) {
            state.removeWatch(inbound.chatId, hits[0].sessionId);
            await feishu.replyText(inbound.messageId, `\u5DF2\u53D6\u6D88\u5173\u6CE8\u300C${hits[0].title ?? hits[0].sessionId.slice(0, 8)}\u300D\u3002`);
          } else {
            await feishu.replyText(inbound.messageId, hits.length === 0 ? "\u6CA1\u6709\u5339\u914D\u7684\u5173\u6CE8\u9879\u3002" : `\u5339\u914D\u5230 ${hits.length} \u4E2A\uFF0C\u8BF7\u63D0\u4F9B\u66F4\u957F\u524D\u7F00\u3002`);
          }
          return;
        }
        case "/unwatchall": {
          const dropped = state.clearWatchesIn(inbound.chatId);
          const allHere = state.watchAll && state.watchAll.chatId === inbound.chatId;
          if (allHere) state.setWatchAll(null);
          const hadAny = dropped > 0 || allHere;
          await feishu.replyText(inbound.messageId, hadAny ? `\u2705 \u5DF2\u6E05\u7A7A\uFF1A\u53D6\u6D88 ${dropped} \u4E2A\u5173\u6CE8${allHere ? "\uFF0C\u5173\u95ED\u5168\u91CF\u63A8\u9001" : ""}\u3002\u672C\u804A\u5929\u4E0D\u518D\u6536\u5230\u4EFB\u4F55\u5B8C\u6210\u63A8\u9001\uFF08\u5F15\u7528\u56DE\u7A0B\u6620\u5C04\u4FDD\u7559\uFF09\u3002` : "\u672C\u804A\u5929\u5F53\u524D\u6CA1\u6709\u5F00\u542F\u4EFB\u4F55\u5173\u6CE8\u6216\u5168\u91CF\u63A8\u9001\u3002");
          return;
        }
        case "/watchlist": {
          const watches = state.watchesIn(inbound.chatId);
          const all = state.watchAll && state.watchAll.chatId === inbound.chatId ? state.watchAll : null;
          const lines = watches.map((watch, index) => `${index + 1}. ${watch.title ?? watch.sessionId.slice(0, 8)} \xB7 ${watch.sessionId.slice(0, 8)}\u2026${engine.isRunning(watch.sessionId) ? " \xB7 \u{1F3C3} \u8FD0\u884C\u4E2D" : ""}`);
          const head = [
            `\u5168\u91CF\u63A8\u9001\uFF1A${all ? `\u2705 \u5DF2\u5F00\u542F\uFF08\u672A\u5173\u6CE8\u7684\u4F1A\u8BDD\u5B8C\u6210\u540E\u4E5F\u63A8\u9001\u5230\u672C\u804A\u5929\uFF09${state.watches.length > 0 ? "\uFF0C\u53E6\u6709 " + state.watches.length + " \u4E2A\u663E\u5F0F\u5173\u6CE8" : ""}` : "\u672A\u5F00\u542F"}`,
            ...watches.length > 0 ? ["\u5173\u6CE8\u7684\u4F1A\u8BDD\uFF1A"] : ["\u672C\u804A\u5929\u6CA1\u6709\u663E\u5F0F\u5173\u6CE8\u7684\u4F1A\u8BDD\u3002"]
          ];
          await feishu.replyText(inbound.messageId, [...head, ...lines].join("\n"));
          return;
        }
        case "/status": {
          const status = feishu.status;
          const pending = pendingSummary();
          await feishu.replyText(inbound.messageId, [
            "dsh-im-notify \u72B6\u6001",
            `\u8FDE\u63A5\uFF1A${status.ready ? "\u2705 \u98DE\u4E66\u957F\u8FDE\u63A5\u6B63\u5E38" : `\u26A0\uFE0F ${status.lastError ?? "\u672A\u8FDE\u63A5"}`}`,
            `\u542F\u52A8\uFF1A${status.startedAt ?? "-"} \xB7 \u6536\u6D88\u606F ${status.messagesReceived} \xB7 \u53D1\u5361\u7247 ${status.cardsSent}`,
            `\u5173\u6CE8\uFF1A${state.watches.length} \u4E2A \xB7 \u5168\u91CF\u63A8\u9001\uFF1A${state.watchAll ? "\u2705 \u5F00" : "\u5173"} \xB7 \u56DE\u7A0B\u6620\u5C04\uFF1A${Object.keys(state.mappings).length} \u6761`,
            `\u51B3\u65AD\u901A\u77E5\uFF1A\u5F85\u56DE\u7B54\u63D0\u95EE ${onOff(state.config.notifyQuestions)} \xB7 \u5F85\u6388\u6743\u5BA1\u6279 ${onOff(state.config.notifyApprovals)}${pending ? ` \xB7 \u5F53\u524D\u7B49\u5F85\u4E2D\uFF1A${pending}` : ""}`,
            (() => {
              const active = state.getActiveSession(inbound.chatId);
              const ws = state.getWorkspaceChoice(inbound.chatId);
              return `\u5F53\u524D\u804A\u5929\u7ED1\u5B9A\uFF1A${active ? `${active.title ?? shortId(active.sessionId)} (${shortId(active.sessionId)})` : "\u672A\u7ED1\u5B9A\uFF08/new \u65B0\u5EFA\u3001/use \u7ED1\u5B9A\u5DF2\u6709\uFF09"}${ws ? ` \xB7 \u9ED8\u8BA4\u5DE5\u4F5C\u533A\uFF1A${basename(ws.path)}` : ""}`;
            })()
          ].join("\n"));
          return;
        }
        case "/pending": {
          const scope = (rest[0] ?? "").toLowerCase();
          const value = (rest[1] ?? "").toLowerCase();
          if (!scope) {
            const pending = pendingSummary();
            await feishu.replyText(inbound.messageId, [
              "\u51B3\u65AD\u901A\u77E5\u5F00\u5173\uFF08\u4F1A\u8BDD\u7B49\u5F85\u4F60\u56DE\u7B54/\u6388\u6743\u65F6\u7ACB\u5373\u63A8\u9001\uFF09",
              `\u5F85\u56DE\u7B54\u63D0\u95EE\uFF1A${onOff(state.config.notifyQuestions)}`,
              `\u5F85\u6388\u6743\u5BA1\u6279\uFF1A${onOff(state.config.notifyApprovals)}`,
              ...pending ? [`\u5F53\u524D\u7B49\u5F85\u4E2D\uFF1A${pending}`] : [],
              "\u7528\u6CD5\uFF1A/pending questions|approvals|all on|off"
            ].join("\n"));
            return;
          }
          if (!["questions", "approvals", "all"].includes(scope) || !["on", "off"].includes(value)) {
            await feishu.replyText(inbound.messageId, "\u7528\u6CD5\uFF1A/pending questions|approvals|all on|off");
            return;
          }
          const enabled = value === "on";
          const applied = state.setOptions({
            ...scope === "questions" || scope === "all" ? { notifyQuestions: enabled } : {},
            ...scope === "approvals" || scope === "all" ? { notifyApprovals: enabled } : {}
          });
          log(`[dsh-im-notify] /pending ${scope} ${value} by ${inbound.senderOpenId ?? "?"} \u2192 ${applied.join(", ") || "no change"}`);
          await feishu.replyText(inbound.messageId, scope === "all" ? `\u51B3\u65AD\u901A\u77E5\u5DF2${enabled ? "\u5F00\u542F" : "\u5173\u95ED"}\uFF1A\u5F85\u56DE\u7B54\u63D0\u95EE ${onOff(state.config.notifyQuestions)} \xB7 \u5F85\u6388\u6743\u5BA1\u6279 ${onOff(state.config.notifyApprovals)}\u3002` : `${scope === "questions" ? "\u5F85\u56DE\u7B54\u63D0\u95EE" : "\u5F85\u6388\u6743\u5BA1\u6279"}\u901A\u77E5\u5DF2${enabled ? "\u5F00\u542F" : "\u5173\u95ED"}\u3002`);
          return;
        }
        case "/workspaces": {
          const baseline = await gateway.workspaceBaseline(signal);
          const items = (Array.isArray(baseline?.items) ? baseline.items : []).map((item) => ({
            workspaceId: String(item?.workspaceId ?? ""),
            path: String(item?.path ?? ""),
            count: Array.isArray(item?.sessionIds) ? item.sessionIds.length : 0
          })).filter((item) => item.workspaceId);
          if (items.length === 0) {
            await feishu.replyText(inbound.messageId, "\u6CA1\u6709\u627E\u5230\u5DE5\u4F5C\u533A\u3002");
            return;
          }
          const chosen = state.getWorkspaceChoice(inbound.chatId);
          lastWorkspaces.set(inbound.chatId, { at: Date.now(), items });
          const lines = items.map((item, index) => `${index + 1}. ${basename(item.path) || item.path} \xB7 ${item.count} \u4E2A\u4F1A\u8BDD${chosen?.workspaceId === item.workspaceId ? " \xB7 \u2705 \u5F53\u524D\u9ED8\u8BA4" : ""}`);
          await feishu.replyText(
            inbound.messageId,
            ["\u5DE5\u4F5C\u533A\uFF08/ws \u5E8F\u53F7 \u9009\u62E9 /new \u7684\u9ED8\u8BA4\u5DE5\u4F5C\u533A\uFF09\uFF1A", ...lines].join("\n")
          );
          return;
        }
        case "/ws": {
          const listing = lastWorkspaces.get(inbound.chatId);
          if (!listing || Date.now() - listing.at > 10 * 60 * 1e3) {
            await feishu.replyText(inbound.messageId, "\u8BF7\u5148\u6267\u884C /workspaces \u518D\u7528\u5E8F\u53F7\u9009\u62E9\u3002");
            return;
          }
          if (!/^\d+$/.test(arg.trim())) {
            await feishu.replyText(inbound.messageId, "\u7528\u6CD5\uFF1A/ws <\u5E8F\u53F7>\uFF08\u6765\u81EA /workspaces \u5217\u8868\uFF09");
            return;
          }
          const item = listing.items[Number(arg.trim()) - 1];
          if (!item) {
            await feishu.replyText(inbound.messageId, "\u5E8F\u53F7\u8D85\u51FA\u8303\u56F4\u3002");
            return;
          }
          state.setWorkspaceChoice(inbound.chatId, { workspaceId: item.workspaceId, path: item.path });
          await feishu.replyText(
            inbound.messageId,
            `\u2705 \u9ED8\u8BA4\u5DE5\u4F5C\u533A\u5DF2\u8BBE\u4E3A ${basename(item.path) || item.path}\u3002/new [\u6807\u9898] \u5C06\u5728\u8FD9\u91CC\u521B\u5EFA\u4F1A\u8BDD\u3002`
          );
          return;
        }
        case "/new": {
          const choice = state.getWorkspaceChoice(inbound.chatId);
          if (!choice) {
            await feishu.replyText(inbound.messageId, "\u8BF7\u5148 /workspaces \u67E5\u770B\u5217\u8868\uFF0C\u518D /ws <\u5E8F\u53F7> \u9009\u62E9\u9ED8\u8BA4\u5DE5\u4F5C\u533A\u3002");
            return;
          }
          const sessionId = await gateway.createSession(choice.workspaceId, signal);
          const title = arg.trim() || null;
          if (title) {
            try {
              await gateway.renameSession(sessionId, title, signal);
            } catch {
            }
          }
          state.setActiveSession(inbound.chatId, {
            sessionId,
            title,
            boundAt: (/* @__PURE__ */ new Date()).toISOString()
          });
          await feishu.replyText(
            inbound.messageId,
            `\u2705 \u5DF2\u5728 ${basename(choice.path)} \u521B\u5EFA\u4F1A\u8BDD\u5E76\u7ED1\u5B9A\u672C\u804A\u5929\uFF08id:${shortId(sessionId)}${title ? ` \xB7 ${title}` : ""}\uFF09\u3002
\u73B0\u5728\u76F4\u63A5\u53D1\u6587\u5B57\u5373\u53EF\u5F00\u59CB\u4EFB\u52A1\uFF1B/unbind \u89E3\u9664\u7ED1\u5B9A\u3002`
          );
          return;
        }
        case "/use": {
          if (!arg) {
            await feishu.replyText(inbound.messageId, "\u7528\u6CD5\uFF1A/use <\u4F1A\u8BDDID\u524D\u7F00 \u6216 /sessions \u5E8F\u53F7>");
            return;
          }
          const target = await resolveWatchTarget(inbound.chatId, arg);
          if (target.error) {
            await feishu.replyText(inbound.messageId, target.error);
            return;
          }
          state.setActiveSession(inbound.chatId, {
            sessionId: target.sessionId,
            title: target.title ?? null,
            boundAt: (/* @__PURE__ */ new Date()).toISOString()
          });
          await feishu.replyText(
            inbound.messageId,
            `\u2705 \u672C\u804A\u5929\u5DF2\u7ED1\u5B9A\u4F1A\u8BDD ${target.title ?? shortId(target.sessionId)} (${shortId(target.sessionId)})\u3002
\u76F4\u63A5\u53D1\u6587\u5B57\u5373\u53EF\u5BF9\u8BDD\uFF1B/unbind \u89E3\u9664\u7ED1\u5B9A\u3002`
          );
          return;
        }
        case "/unbind": {
          const active = state.getActiveSession(inbound.chatId);
          if (!active) {
            await feishu.replyText(inbound.messageId, "\u672C\u804A\u5929\u5F53\u524D\u6CA1\u6709\u7ED1\u5B9A\u4F1A\u8BDD\u3002");
            return;
          }
          state.setActiveSession(inbound.chatId, null);
          await feishu.replyText(
            inbound.messageId,
            `\u5DF2\u89E3\u9664\u7ED1\u5B9A\uFF08\u539F\u4F1A\u8BDD ${shortId(active.sessionId)} \u4E0D\u53D7\u5F71\u54CD\uFF09\u3002/new \u65B0\u5EFA\u3001/use \u6362\u7ED1\u3002`
          );
          return;
        }
        default:
          await feishu.replyText(inbound.messageId, `\u672A\u77E5\u547D\u4EE4 ${command}\u3002/help \u67E5\u770B\u7528\u6CD5\u3002`);
      }
    } catch (error) {
      log(`[dsh-im-notify] command ${command} failed: ${error?.message ?? error}`, "warn");
      try {
        await feishu.replyText(inbound.messageId, `\u274C \u547D\u4EE4\u6267\u884C\u5931\u8D25\uFF1A${error?.message ?? error}`);
      } catch {
      }
    }
  }
  engine.start(ctx);
  const hostTimer = (() => {
    try {
      return ctx.get?.("timer");
    } catch {
      return void 0;
    }
  })();
  const scheduleRetry = (delay) => {
    if (retryTimer) {
      clearRetry();
    }
    try {
      if (typeof hostTimer?.timeout === "function") {
        log(`[dsh-im-notify] retry scheduled in ${delay}ms (host timer service)`);
        retryTimer = hostTimer.timeout(() => {
          retryTimer = null;
          void attemptStart();
        }, delay);
        return;
      }
    } catch {
    }
    log(`[dsh-im-notify] retry scheduled in ${delay}ms (global timer)`);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void attemptStart();
    }, delay);
  };
  const clearRetry = () => {
    try {
      if (retryTimer && typeof retryTimer === "object" && typeof retryTimer.dispose === "function") retryTimer.dispose();
      else clearTimeout(retryTimer);
    } catch {
    }
    retryTimer = null;
  };
  attemptStart = async () => {
    if (signal.aborted) {
      log("[dsh-im-notify] attemptStart skipped: aborted");
      return;
    }
    log(`[dsh-im-notify] attemptStart: configured=${state.configured} appId=${state.config.appId ? "present" : "missing"}`);
    if (!state.configured) {
      connection.state = "offline";
      return;
    }
    connection.state = connection.attempts === 0 ? "connecting" : "retrying";
    log(`[dsh-im-notify] dialing feishu (${connection.state}, attempt ${connection.attempts + 1})\u2026`);
    try {
      feishu.stop();
      feishu = createFeishu();
      await feishu.start(signal);
      connection.state = "online";
      connection.error = null;
      connection.attempts = 0;
      log("[dsh-im-notify] started \u2014 feishu long connection ready");
    } catch (error) {
      if (signal.aborted) return;
      connection.attempts += 1;
      connection.state = "failed";
      connection.error = error?.message ?? String(error);
      log(`[dsh-im-notify] feishu start failed (attempt ${connection.attempts}): ${connection.error}`, "error");
      scheduleRetry(Math.min(6e4, 5e3 * 2 ** (connection.attempts - 1)));
    }
  };
  void (async () => {
    try {
      await state.load(config);
      if (!state.configured) {
        log(`[dsh-im-notify] no credentials found at ${dir}/config.json \u2014 idle, settings panel offers QR onboarding`, "warn");
        return;
      }
      await attemptStart();
    } catch (error) {
      log(`[dsh-im-notify] bootstrap failed: ${error?.message ?? error}`, "error");
    }
  })();
  const dispose = () => {
    log("[dsh-im-notify] dispose invoked \u2014 stopping runtime", "warn");
    if (retryTimer) clearRetry();
    abort.abort(new DOMException("dsh-im-notify disposed", "AbortError"));
    registration.cancel();
    stopSettingsRpc();
    engine.stop();
    feishu.stop();
  };
  if (typeof ctx?.effect === "function") {
    ctx.effect(() => dispose, "dsh-im-notify: runtime");
  }
}
export {
  PLUGIN_VERSION,
  apply,
  inject,
  name
};
