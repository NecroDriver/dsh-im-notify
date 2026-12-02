// dsh-im-notify watch engine — the completion pump + 决断通知 (pending-request pump).
//
// Subscribes to the Host-wide session event stream
//   ctx.on('session/event', (session, event) => ..., { global: true })
// (verified in dsh-im plugin-src/host/modern-harness-api.mjs:279) and pushes a
// card for every watched session's `turn/end` event. seq cursors dedupe pushes
// and drive the restart compensation pass (session.follow snapshot scan).
//
// 决断通知: a session blocked on the human (ask_user_question dialog, tool
// approval) emits no turn/end — sometimes for hours — so the completion pump
// stays silent exactly when the user must act. We observe the SAME stream:
//   tool/call   name === 'ask_user_question'  → ❓ 待回答 card (questions from
//               data.arguments — a JSON STRING in the persisted/broadcast event,
//               see parseToolArguments)
//   approval/asked                             → 🔐 待授权 card (toolName + reason)
//   tool/result   (same callId)                → card PATCHED to 已回答 / 提问已中止
//   approval/decided (same approval id)        → card PATCHED to the outcome
//   turn/end with the request still open       → card PATCHED to 回合已结束
// Pure observation: we never touch the 'user-questions/request' /
// 'approval/request' waterfalls, so the answer chain is untouched.

import { formatQuestionAnswers } from './feishu.mjs';

// Non-user sessions never enter catch-all (/watchall) pushes:
//  - plugin-internal sessions (mnemon memory agents, automation, IM channels)
//  - subagent sessions (origin === 'subagent' or a parentSession reference —
//    same rule dsh-codex-ui uses to hide them from session lists).
// An explicit /watch still wins: deliberate is deliberate.
const EXCLUDED_SESSION_PREFIXES = ['mnemon-', 'dsh-automation-session-', 'im:'];

// Harness-injected context lines are user-role records but never what the
// human actually typed — skip them when picking display labels.
const SYSTEM_TEXT_PREFIXES = [
  'Time sampled', 'Elapsed since', 'Browser time zone',
  'MNEMON ', 'MNEMON\t', '[MNEMON]', '<system-reminder', 'MNEMON VIEW TOOLS',
];
export const isSystemText = (text) => typeof text === 'string'
  && SYSTEM_TEXT_PREFIXES.some((prefix) => text.startsWith(prefix));
const isExcludedSession = (session, sessionId) => {
  if (typeof sessionId === 'string') {
    if (EXCLUDED_SESSION_PREFIXES.some((prefix) => sessionId.startsWith(prefix))) return true;
  }
  if (session?.origin === 'subagent') return true;
  const header = session?.header;
  const parent = header?.parentSession ?? session?.parentSession;
  if (parent !== undefined && parent !== null && parent !== '') return true;
  const depth = header?.delegationDepth;
  return typeof depth === 'number' && depth > 0;
};

/** Legacy and timed ask tools both register under this name. */
export const ASK_TOOL_NAME = 'ask_user_question';
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const PENDING_MAX_SESSIONS = 200;

const eventTime = (event) => (typeof event?.time === 'number' ? event.time : Date.now());
const questionKey = (callId, fallback) => `question:${typeof callId === 'string' && callId ? callId : `seq-${fallback}`}`;
const approvalKey = (id, fallback) => `approval:${typeof id === 'string' && id ? id : `seq-${fallback}`}`;

/**
 * Parse the JSON the ask tool renders (`render: JSON.stringify(value)`) out of
 * a tool/result message's text blocks. null when it is not a JSON object.
 */
export function parseToolResultValue(event) {
  const blocks = event?.data?.message?.content;
  if (!Array.isArray(blocks)) return null;
  const text = blocks
    .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * tool/call `data.arguments` of the ask tool reaches us either as a parsed
 * object or — what the Host actually persists and broadcasts — as the raw JSON
 * string the model emitted (session.v4.jsonl.zstd, verified 2026-12-02:
 * `arguments: typeof=string`, 432/432 tool/call records). Reading `.questions`
 * off that string silently yielded undefined, so EVERY 待回答 card rendered
 * "问题内容不可解析" while the GUI dialog showed the question fine. Accept both
 * encodings; anything that is not a JSON object yields null.
 * @returns {object|null}
 */
export function parseToolArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * `questions` of an ask tool call regardless of how `arguments` was encoded.
 * Always an array, so callers can hand it straight to the card builder.
 * @returns {object[]}
 */
export function extractQuestions(rawArguments) {
  const questions = parseToolArguments(rawArguments)?.questions;
  return Array.isArray(questions) ? questions : [];
}

/**
 * Find requests that are still open at the END of a snapshot's record window:
 * an ask tool/call without a tool/result, an approval/asked without decided.
 * Used by restart compensation to re-push cards for sessions stuck waiting
 * while the plugin was down.
 */
export function scanUnresolvedRequests(records) {
  const open = new Map(); // key → request
  for (const record of Array.isArray(records) ? records : []) {
    const event = record?.event ?? record;
    if (!event || typeof event !== 'object') continue;
    const time = eventTime(event);
    if (event.type === 'tool/call' && event.data?.name === ASK_TOOL_NAME) {
      const key = questionKey(event.data.callId, event.seq);
      open.set(key, {
        kind: 'question', key, askedAt: time,
        questions: extractQuestions(event.data.arguments),
        toolName: null, reason: null,
      });
    } else if (event.type === 'tool/result') {
      const callId = event.data?.callId;
      if (typeof callId === 'string') open.delete(questionKey(callId, event.seq));
    } else if (event.type === 'approval/asked') {
      const key = approvalKey(event.data?.id, event.seq);
      open.set(key, {
        kind: 'approval', key, askedAt: time,
        questions: [], toolName: event.data?.toolName ?? null, reason: event.data?.reason ?? null,
      });
    } else if (event.type === 'approval/decided') {
      const id = event.data?.id;
      if (typeof id === 'string') open.delete(approvalKey(id, event.seq));
    } else if (event.type === 'turn/end') {
      // Everything asked during a turn dies with it (abort/error) — only a
      // request from the CURRENT, still-open turn can be what blocks a session.
      open.clear();
    }
  }
  return [...open.values()];
}

export class WatchEngine {
  #state;
  #gateway;
  #deliver;
  #log;
  #dispose = null;
  #runningStarts = new Map(); // sessionId → turn/start time (ms)
  /** @type {Set<string>} sessions with a turn in flight */
  #running = new Set();
  // sessionId → { answer, label } — spoken text harvested live from the event
  // stream. turn/end reads it directly: no snapshot round-trip, no races.
  #spoken = new Map();
  // sessionId → Map(key → pending entry). Entry:
  //   { key, kind:'question'|'approval', askedAt, questions, toolName, reason,
  //     timed:false, resolution:null, cards:[{messageId,chatId,title}] }
  #pending = new Map();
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
      question: entry.kind === 'question'
        ? (entry.questions?.[0]?.question ?? null)
        : entry.toolName,
    }));
  }

  #rememberSpoken(sessionId, key, value) {
    let entry = this.#spoken.get(sessionId);
    if (!entry) {
      entry = { answer: null, label: null };
      this.#spoken.set(sessionId, entry);
      // cheap cap: drop the oldest half when the map grows unbounded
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
        // cheap cap: drop the oldest half (Map preserves insertion order)
        const drop = Math.floor(this.#pending.size / 2);
        let i = 0;
        for (const k of this.#pending.keys()) {
          if (i++ >= drop) break;
          this.#pending.delete(k);
        }
      }
      byKey = new Map();
      this.#pending.set(sessionId, byKey);
    }
    return byKey;
  }

  start(ctx) {
    if (this.#started || typeof ctx?.on !== 'function') return;
    this.#dispose = ctx.on('session/event', (session, event) => {
      try {
        this.handle(session, event);
      } catch (error) {
        this.#log(`[dsh-im-notify] event handler error: ${error?.message ?? error}`, 'warn');
      }
    }, { global: true });
    this.#started = true;
  }

  stop() {
    if (this.#dispose) {
      try { this.#dispose(); } catch { /* best effort */ }
      this.#dispose = null;
    }
    this.#started = false;
    this.#spoken.clear();
    this.#pending.clear();
  }

  handle(session, event) {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || !event || typeof event !== 'object') return;

    // Harvest spoken text from the live stream BEFORE any early return so every
    // session's final answer is available the moment its turn ends. Records:
    // {type:'assistant/message'|'user/message', data:{message:{content:[blocks]}}};
    // only {type:'text'} blocks are spoken — tool-call/reasoning are skipped.
    // Excluded sessions (subagents, plugin internals) skip harvest AND catch-all
    // push; an explicit /watch on them still delivers.
    const excluded = isExcludedSession(session, sessionId);
    if (event.type === 'turn/end' && !this.#shapeLogged) {
      this.#shapeLogged = true;
      try {
        const header = session?.header ?? {};
        this.#log(`turn/end header shape — keys=[${Object.keys(header).join(',')}] origin=${JSON.stringify(header.origin)} parentSession=${JSON.stringify(header.parentSession)} delegationDepth=${JSON.stringify(header.delegationDepth)} excluded=${excluded}`, 'info');
      } catch { /* diagnostic only */ }
    }
    if (!excluded && (event.type === 'assistant/message' || event.type === 'user/message')) {
      const blocks = event.data?.message?.content;
      if (Array.isArray(blocks)) {
        const spoken = blocks
          .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('')
          .trim();
        if (spoken) {
          if (event.type === 'assistant/message') {
            this.#rememberSpoken(sessionId, 'answer', spoken);
          } else if (!isSystemText(spoken)) {
            this.#rememberSpoken(sessionId, 'label', spoken.replace(/\s+/g, ' ').slice(0, 60));
          }
        }
      }
    }

    // Resolution first, matched by identity (callId / approval id) rather than
    // by watch target: the cards already exist wherever they were sent.
    if (this.#pending.size > 0) {
      if (event.type === 'tool/result') {
        const byKey = this.#pending.get(sessionId);
        const callId = event.data?.callId;
        const entry = byKey && typeof callId === 'string' ? byKey.get(questionKey(callId, event.seq)) : null;
        if (entry) {
          const value = parseToolResultValue(event);
          if (value?.pending === true) {
            // Timed ask tool returned "pending": the turn moves on, the dialog
            // is no longer what blocks the session. Close it on turn/end.
            entry.timed = true;
          } else {
            this.#resolvePending(sessionId, entry, {
              outcome: event.data?.message?.isError === true ? 'error' : 'answered',
              detail: value ? formatQuestionAnswers(value.answers, entry.questions) : null,
              at: eventTime(event),
            });
          }
        }
      } else if (event.type === 'approval/decided') {
        const byKey = this.#pending.get(sessionId);
        const id = event.data?.id;
        const entry = byKey && typeof id === 'string' ? byKey.get(approvalKey(id, event.seq)) : null;
        if (entry) {
          this.#resolvePending(sessionId, entry, {
            outcome: event.data?.outcome ?? 'unavailable',
            detail: null,
            at: eventTime(event),
          });
        }
      }
    }

    const watches = this.#state.watchesFor(sessionId);
    // Explicit watches always win; only main-agent sessions with none fall
    // through to the catch-all (/watchall) target.
    const catchAll = watches.length === 0 && !excluded ? this.#state.watchAll : null;
    if (watches.length === 0 && !catchAll) return;
    const targets = watches.length > 0
      ? watches.map((watch) => ({ chatId: watch.chatId, replyToMessageId: watch.replyToMessageId, title: watch.title ?? null }))
      : [{ chatId: catchAll.chatId, replyToMessageId: catchAll.replyToMessageId, title: null }];

    if (watches.length > 0) {
      const seq = Number.isSafeInteger(event.seq) ? event.seq : null;
      if (seq !== null) {
        const maxKnown = Math.max(...watches.map((watch) => Number.isSafeInteger(watch.lastSeq) ? watch.lastSeq : -1));
        if (seq <= maxKnown) return; // duplicate / already compensated
        if (seq > maxKnown + 1 && maxKnown >= 0) {
          // Gap: we missed events (host restart while plugin down). Pushing from
          // here is still correct for turn/end; compensation covers the rest.
        }
      }
    }

    if (event.type === 'turn/start') {
      const startedAt = eventTime(event);
      this.#runningStarts.set(sessionId, startedAt);
      this.#running.add(sessionId);
      return;
    }

    if (event.type === 'tool/call') {
      if (event.data?.name === ASK_TOOL_NAME && this.#state.config.notifyQuestions !== false) {
        const questions = extractQuestions(event.data.arguments);
        if (questions.length === 0) this.#logAskDrift(event);
        this.#pushPending(sessionId, targets, {
          kind: 'question',
          key: questionKey(event.data.callId, event.seq),
          askedAt: eventTime(event),
          questions,
          toolName: null,
          reason: null,
          note: null,
        });
      }
      return;
    }
    if (event.type === 'approval/asked') {
      if (this.#state.config.notifyApprovals !== false) {
        this.#pushPending(sessionId, targets, {
          kind: 'approval',
          key: approvalKey(event.data?.id, event.seq),
          askedAt: eventTime(event),
          questions: [],
          toolName: event.data?.toolName ?? null,
          reason: event.data?.reason ?? null,
          note: null,
        });
      }
      return;
    }
    if (event.type !== 'turn/end') return;

    // Whatever is still open died with the turn (abort, error, policy skip):
    // flip its card to 回合已结束 instead of leaving a stale "waiting" card.
    this.#closePending(sessionId, eventTime(event));

    const startedAt = this.#runningStarts.get(sessionId) ?? null;
    this.#runningStarts.delete(sessionId);
    this.#running.delete(sessionId);
    const kind = event.data?.reason?.kind ?? 'completed';
    const spoken = this.#spoken.get(sessionId) ?? {};
    for (const target of targets) {
      void Promise.resolve()
        .then(() => this.#deliver({
          sessionId,
          title: target.title,
          summary: spoken.answer ?? null,
          fallbackTitle: spoken.label ?? null,
          chatId: target.chatId,
          replyToMessageId: target.replyToMessageId,
          kind,
          startedAt,
        }))
        .catch((error) => this.#log(`[dsh-im-notify] deliver failed: ${error?.message ?? error}`, 'warn'));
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
      const preview = typeof raw === 'string' ? raw : JSON.stringify(raw);
      this.#log(`[dsh-im-notify] ask_user_question tool/call yielded no questions — arguments typeof=${typeof raw} keys=${raw && typeof raw === 'object' ? Object.keys(raw).join(',') : '-'} preview=${String(preview).slice(0, 300)}`, 'warn');
    } catch { /* diagnostic only */ }
  }

  #pushPending(sessionId, targets, request) {
    const byKey = this.#pendingMap(sessionId, true);
    let entry = byKey.get(request.key);
    if (entry && entry.cards.length > 0) return; // already pushed (replayed event)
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
        cards: [],
      };
      byKey.set(request.key, entry);
    }
    const spoken = this.#spoken.get(sessionId) ?? {};
    for (const target of targets) {
      void Promise.resolve()
        .then(() => this.#deliver({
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
            note: request.note ?? null,
          },
        }))
        .then((sent) => {
          if (!sent?.messageId) return;
          entry.cards.push({ messageId: sent.messageId, chatId: target.chatId, title: sent.title ?? target.title ?? null });
          // Answered while the card was in flight: patch it right away.
          if (entry.resolution) this.#deliverResolved(sessionId, entry, entry.cards.at(-1), entry.resolution);
        })
        .catch((error) => this.#log(`[dsh-im-notify] pending deliver failed: ${error?.message ?? error}`, 'warn'));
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
    void Promise.resolve()
      .then(() => this.#deliver({
        sessionId,
        kind: 'resolved',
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
          title: card.title,
        },
        resolution,
      }))
      .catch((error) => this.#log(`[dsh-im-notify] resolve deliver failed: ${error?.message ?? error}`, 'warn'));
  }

  #closePending(sessionId, at) {
    const byKey = this.#pending.get(sessionId);
    if (!byKey) return;
    for (const entry of [...byKey.values()]) {
      this.#resolvePending(sessionId, entry, { outcome: 'closed', detail: null, at });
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
          this.#log(`[dsh-im-notify] watch ${watch.sessionId} no longer resolvable; keeping but flagging`, 'warn');
          this.#state.updateWatch(watch.sessionId, { title: '⚠️ 会话不可用' });
          continue;
        }
        const records = Array.isArray(snapshot.records) ? snapshot.records : [];
        const missed = [];
        for (const record of records) {
          const event = record?.event ?? record;
          if (event?.type !== 'turn/end') continue;
          if (Number.isSafeInteger(event.seq) && event.seq > watch.lastSeq) missed.push(event);
        }
        const title = typeof header.title === 'string' && header.title ? header.title : watch.title;
        for (const event of missed.slice(-3)) {
          await this.#deliver({
            sessionId: watch.sessionId,
            title,
            chatId: watch.chatId,
            replyToMessageId: watch.replyToMessageId,
            kind: event.data?.reason?.kind ?? 'completed',
            startedAt: null,
            note: missed.length > 3 ? `（重启补发，共 ${missed.length} 条，仅显示最近 3 条）` : '（重启补发）',
          });
        }
        this.#state.updateWatch(watch.sessionId, { lastSeq: snapshot.cursor, title });
        // Session stuck on a question/approval while we were down → re-push.
        const targets = [{ chatId: watch.chatId, replyToMessageId: watch.replyToMessageId, title }];
        for (const request of scanUnresolvedRequests(records)) {
          if (Date.now() - request.askedAt > PENDING_TTL_MS) continue;
          this.#pushPending(watch.sessionId, targets, { ...request, note: '（重启补发）' });
        }
      } catch (error) {
        this.#log(`[dsh-im-notify] compensate failed for ${watch.sessionId}: ${error?.message ?? error}`, 'warn');
      }
    }
  }
}
