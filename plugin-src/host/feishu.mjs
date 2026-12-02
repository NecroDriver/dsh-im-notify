// dsh-im-notify feishu runtime — @larksuiteoapi/node-sdk wiring.
//
// SDK usage mirrors dsh-im src/channels/feishu/feishu-runtime.mjs:
//   new lark.Client({ appId, appSecret, domain })
//   new lark.EventDispatcher({}).register({ 'im.message.receive_v1': fn, ... })
//   new lark.WSClient({ appId, appSecret, domain, loggerLevel, onReady, onError })
//   wsClient.start(dispatcher)
// Sending (src/channels/feishu/feishu-channel.mjs:598-605):
//   client.im.message.create({ params:{receive_id_type:'chat_id'},
//     data:{ receive_id, msg_type:'interactive'|'text', content: JSON.stringify(...) } })
//   client.im.message.reply({ params:{message_id}, data:{ msg_type, content } })

import * as lark from '@larksuiteoapi/node-sdk';

const CONNECT_TIMEOUT_MS = 20_000;

// Card status vocabulary. `kind` is either a turn/end reason kind
// ('completed' | 'stopped' | ...) or a pending-request kind:
//   'question' | 'approval'                 — the session is blocked on the human
//   'question-answered'|'question-error'|'question-closed' — resolution patches
//   'approval-<outcome>'                    — approval-allowed-once/-rejected/-cancelled/-unavailable
export function statusEmojiAndTemplate(kind) {
  switch (kind) {
    case 'completed': return { emoji: '✅', template: 'green', label: '任务完成' };
    case 'stopped': return { emoji: '⏹️', template: 'grey', label: '任务已停止' };
    case 'aborted': return { emoji: '⚠️', template: 'orange', label: '任务已中止' };
    case 'cancelled': return { emoji: '🚫', template: 'grey', label: '任务已取消' };
    case 'question': return { emoji: '❓', template: 'orange', label: '待回答' };
    case 'approval': return { emoji: '🔐', template: 'red', label: '待授权' };
    case 'question-answered': return { emoji: '✅', template: 'green', label: '已回答' };
    case 'question-error': return { emoji: '⚠️', template: 'orange', label: '提问已中止' };
    case 'question-closed': return { emoji: '⏹️', template: 'grey', label: '回合已结束' };
    case 'approval-allowed-once': return { emoji: '✅', template: 'green', label: '已允许' };
    case 'approval-rejected': return { emoji: '🚫', template: 'grey', label: '已拒绝' };
    case 'approval-cancelled': return { emoji: '⏹️', template: 'grey', label: '已取消' };
    case 'approval-unavailable': return { emoji: '⚠️', template: 'grey', label: '未处理' };
    default: return { emoji: '🔔', template: 'blue', label: `回合结束（${kind}）` };
  }
}

function formatElapsed(startedAt) {
  if (!startedAt) return '';
  const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  if (seconds < 60) return ` · 耗时 ${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return ` · 耗时 ${minutes}m${seconds % 60}s`;
  return ` · 耗时 ${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

export function buildCompletionCard({ title, sessionId, kind, startedAt, note, summary }) {
  const { emoji, template, label } = statusEmojiAndTemplate(kind);
  const md = [
    `**${title ?? '未命名会话'}**`,
    `\`${sessionId}\``,
    `${emoji} ${label}${formatElapsed(startedAt)}${note ? `　${note}` : ''}`,
  ].join('\n');
  const elements = [
    { tag: 'div', text: { tag: 'lark_md', content: md } },
  ];
  if (summary) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: `**📋 结果摘要**\n${summary}` },
    });
  }
  elements.push({ tag: 'hr' });
  elements.push({
    tag: 'note',
    elements: [{
      tag: 'plain_text',
      content: '引用回复这条消息，内容将直达对应会话',
    }],
  });
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `${emoji} ${label}` },
      template,
    },
    elements,
  };
}

// ---------------------------------------------------------------------------
// 决断通知卡片：ask_user_question 提问 / 审批请求，以及它们的处理结果。
// 卡片内容只依赖 pending 记录，所以处理完成后可以用同一函数重建并 PATCH 原消息。
// ---------------------------------------------------------------------------

const MAX_QUESTION_CHARS = 400;
const MAX_OPTION_CHARS = 120;
const MAX_PENDING_BLOCK_CHARS = 3000;

function clip(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function formatClock(ms) {
  if (!Number.isFinite(ms)) return '--:--';
  const date = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Question text: a plain string, or an array of {type:'text'} content blocks. null when neither. */
function questionText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const text = value
      .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
      .trim();
    return text || null;
  }
  return null;
}

/** Normalize tool-call `arguments.questions` (snake_case) into display items. */
export function normalizeQuestions(questions) {
  if (!Array.isArray(questions)) return [];
  return questions
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const question = questionText(item.question);
      if (question === null) return null;
      return {
        id: typeof item.id === 'string' ? item.id : '',
        header: typeof item.header === 'string' ? item.header : '',
        question,
        options: Array.isArray(item.options)
          ? item.options
            .filter((option) => option && typeof option === 'object' && typeof option.label === 'string')
            .map((option) => ({ label: option.label, description: typeof option.description === 'string' ? option.description : '' }))
          : [],
        multi: item.multi_select === true || item.multiSelect === true,
      };
    })
    .filter(Boolean);
}

/** Render questions as lark_md: numbered, options as sub-list. */
export function formatQuestions(questions) {
  const items = normalizeQuestions(questions);
  if (items.length === 0) return '（问题内容不可解析，请在 DSH 中查看）';
  return clip(items.map((item, index) => {
    const lines = [`${index + 1}. ${item.header ? `**${clip(item.header, 60)}**　` : ''}${clip(item.question, MAX_QUESTION_CHARS)}`];
    if (item.options.length === 0) {
      lines.push('　　（自由作答）');
    } else {
      item.options.forEach((option, optionIndex) => {
        lines.push(`　${optionIndex + 1}. **${clip(option.label, MAX_OPTION_CHARS)}**${option.description ? ` — ${clip(option.description, 200)}` : ''}`);
      });
      if (item.multi) lines.push('　　（可多选）');
    }
    return lines.join('\n');
  }).join('\n\n'), MAX_PENDING_BLOCK_CHARS);
}

/** Render ask_user_question answers (`{answers:[{id,selected,custom?}]}`). */
export function formatQuestionAnswers(answers, questions) {
  const items = normalizeQuestions(questions);
  const list = Array.isArray(answers) ? answers : [];
  const lines = list.map((answer) => {
    const index = answer && typeof answer.id === 'string' ? items.findIndex((item) => item.id === answer.id) : -1;
    const picked = answer && Array.isArray(answer.selected) ? answer.selected.filter((s) => typeof s === 'string') : [];
    const custom = answer && typeof answer.custom === 'string' ? answer.custom.trim() : '';
    const parts = [];
    if (picked.length > 0) parts.push(picked.join('、'));
    if (custom) parts.push(`自由输入：${clip(custom, 500)}`);
    return `${index >= 0 ? `${index + 1}. ` : ''}${parts.length > 0 ? parts.join('　') : '（跳过）'}`;
  });
  if (lines.length === 0) return null;
  return clip(lines.join('\n'), MAX_PENDING_BLOCK_CHARS);
}

/**
 * @param {object} input
 * @param {'question'|'approval'} input.kind
 * @param {string|null} input.title session title
 * @param {string} input.sessionId
 * @param {number} input.askedAt ms timestamp of the blocking request
 * @param {object[]} [input.questions] raw tool-call questions (kind=question)
 * @param {string} [input.toolName] (kind=approval)
 * @param {string} [input.reason] (kind=approval)
 * @param {{outcome:string, detail?:string|string[]|null, at?:number}|null} [input.resolution]
 * @param {string|null} [input.note] e.g. '（重启补发）'
 */
export function buildPendingCard({ kind, title, sessionId, askedAt, questions, toolName, reason, resolution, note }) {
  const statusKind = resolution ? `${kind}-${resolution.outcome}` : kind;
  const { emoji, template, label } = statusEmojiAndTemplate(statusKind);
  const md = [
    `**${title ?? '未命名会话'}**`,
    `\`${sessionId}\``,
  ];
  if (resolution) {
    const verb = kind === 'approval' ? '处理' : '回答';
    md.push(`${emoji} ${label} · ${verb}于 ${formatClock(resolution.at)}（${formatClock(askedAt)} 提出）`);
  } else {
    md.push(`${emoji} 会话正在等待你的${kind === 'approval' ? '授权' : '回答'} · ${formatClock(askedAt)}${note ? `　${note}` : ''}`);
  }
  const elements = [{ tag: 'div', text: { tag: 'lark_md', content: md.join('\n') } }];
  elements.push({ tag: 'hr' });
  if (kind === 'approval') {
    const lines = [`**🔐 授权请求**\n工具：\`${toolName ?? 'unknown'}\``];
    if (reason) lines.push(clip(reason, MAX_PENDING_BLOCK_CHARS));
    elements.push({ tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } });
  } else {
    elements.push({ tag: 'div', text: { tag: 'lark_md', content: `**❓ 问题**\n${formatQuestions(questions)}` } });
  }
  const detail = resolution?.detail;
  const detailText = Array.isArray(detail) ? detail.join('\n') : (typeof detail === 'string' ? detail : '');
  if (detailText) {
    elements.push({ tag: 'hr' });
    elements.push({ tag: 'div', text: { tag: 'lark_md', content: `**✅ 回答**\n${clip(detailText, MAX_PENDING_BLOCK_CHARS)}` } });
  }
  elements.push({ tag: 'hr' });
  elements.push({
    tag: 'note',
    elements: [{
      tag: 'plain_text',
      content: resolution
        ? '会话已继续；引用回复这条消息可直达会话'
        : '请在 DSH 中处理；引用回复这条消息可直达会话',
    }],
  });
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `${emoji} ${label}` },
      template,
    },
    elements,
  };
}

export function normalizeInbound(event) {
  const message = event?.message ?? {};
  // v2 event schema nests the id: sender.sender_id.open_id (union_id/user_id
  // siblings). Reading sender.open_id directly yields null → every command
  // was rejected as "non-owner".
  const senderId = event?.sender?.sender_id ?? event?.sender ?? {};
  const senderOpenId = senderId.open_id ?? senderId.union_id ?? null;
  let text = '';
  if (message.message_type === 'text' && typeof message.content === 'string') {
    try {
      text = JSON.parse(message.content).text ?? '';
    } catch {
      text = '';
    }
  }
  return {
    senderOpenId,
    messageId: typeof message.message_id === 'string' ? message.message_id : null,
    chatId: typeof message.chat_id === 'string' ? message.chat_id : null,
    chatType: typeof message.chat_type === 'string' ? message.chat_type : null,
    messageType: message.message_type ?? null,
    text,
    parentId: typeof message.parent_id === 'string' && message.parent_id ? message.parent_id : null,
    rootId: typeof message.root_id === 'string' && message.root_id ? message.root_id : null,
  };
}

export function stripMentions(text) {
  return text
    .replace(/<at[^>]*>\s*<\/at>/g, '')
    .replace(/@_user_\d+/g, '')
    .replace(/\u2006/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export class FeishuRuntime {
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
    cardsPatched: 0,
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
    if (!appId || !appSecret) throw new Error('Feishu credentials are incomplete');
    const domain = this.#config.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
    const larkConfig = { appId, appSecret, domain };
    const client = new lark.Client(larkConfig);
    this.#client = client;
    this.#status.startedAt = new Date().toISOString();

    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': (event) => {
        this.#status.messagesReceived += 1;
        try {
          this.#onEvent(normalizeInbound(event));
        } catch (error) {
          this.#log(`[dsh-im-notify] inbound handler error: ${error?.message ?? error}`, 'warn');
        }
      },
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Feishu WebSocket handshake timed out after ${CONNECT_TIMEOUT_MS}ms`)),
        CONNECT_TIMEOUT_MS,
      );
      const onAbort = () => reject(signal?.reason ?? new Error('aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });
      const settle = (fn, value) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      // Pipe SDK-internal [ws] logs into our debug log to expose exactly which
      // stage stalls inside the Host process (endpoint fetch vs ws connect).
      const sdkLogger = {
        debug: (...a) => this.#log(`sdk.debug ${a.map(String).join(' ')}`),
        info: (...a) => this.#log(`sdk.info ${a.map(String).join(' ')}`),
        warn: (...a) => this.#log(`sdk.warn ${a.map(String).join(' ')}`, 'warn'),
        error: (...a) => this.#log(`sdk.error ${a.map(String).join(' ')}`, 'error'),
      };
      this.#wsClient = new lark.WSClient({
        ...larkConfig,
        loggerLevel: lark.LoggerLevel.debug,
        logger: sdkLogger,
        onReady: () => {
          this.#status.ready = true;
          this.#status.connectedAt = new Date().toISOString();
          this.#status.lastError = null;
          settle(resolve, undefined);
          try { this.#onReady?.(); } catch (error) { this.#log(`[dsh-im-notify] onReady hook: ${error?.message ?? error}`, 'warn'); }
        },
        onError: (error) => {
          this.#status.lastError = error?.message ?? String(error);
          if (!this.#status.ready) settle(reject, error);
        },
      });
      // SDK 1.45+ start(params) DESTRUCTURES params.eventDispatcher — passing
      // the dispatcher positionally makes start() warn "need to start with a
      // eventDispatcher" and return WITHOUT connecting (the 20s "handshake
      // timeout" we chased since v0.2.10).
      Promise.resolve(this.#wsClient.start({ eventDispatcher: dispatcher })).catch((error) => settle(reject, error));
    });
  }

  stop() {
    this.#status.ready = false;
    try { this.#wsClient?.close?.(); } catch { /* best effort */ }
    this.#wsClient = null;
    this.#client = null;
  }

  async #send(data) {
    if (!this.#client) throw new Error('Feishu client not started');
    const response = await this.#client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data,
    });
    const messageId = response?.data?.message_id ?? null;
    this.#status.cardsSent += 1;
    return messageId;
  }

  async #reply(messageId, data) {
    if (!this.#client) throw new Error('Feishu client not started');
    // URL path params live in payload.path (SDK formatPayload:100760-100764);
    // passing them via params makes fillApiPath throw "request miss message_id
    // path argument" — which escaped as an unhandled rejection and KILLED the
    // whole DSH Host on the first /help reply (crash 2026-11-17T14-05-57).
    const response = await this.#client.im.message.reply({ path: { message_id: messageId }, data });
    const sentId = response?.data?.message_id ?? null;
    this.#status.cardsSent += 1;
    return sentId;
  }

  /** Send a card; prefers a thread reply to the /watch message. */
  async sendCard({ chatId, replyToMessageId, card }) {
    const data = { msg_type: 'interactive', content: JSON.stringify(card) };
    if (replyToMessageId) {
      try {
        return await this.#reply(replyToMessageId, data);
      } catch (error) {
        this.#log(`[dsh-im-notify] card reply fell back to direct send: ${error?.message ?? error}`, 'warn');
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
    if (!this.#client) throw new Error('Feishu client not started');
    if (!messageId) return false;
    try {
      const response = await this.#client.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      });
      const code = response?.code;
      if (typeof code === 'number' && code !== 0) {
        this.#log(`[dsh-im-notify] card patch rejected: ${code} ${response?.msg ?? ''}`, 'warn');
        return false;
      }
      this.#status.cardsPatched = (this.#status.cardsPatched ?? 0) + 1;
      return true;
    } catch (error) {
      this.#log(`[dsh-im-notify] card patch failed: ${error?.message ?? error}`, 'warn');
      return false;
    }
  }

  async replyText(messageId, text) {
    return this.#reply(messageId, { msg_type: 'text', content: JSON.stringify({ text }) });
  }

  async sendText(chatId, text) {
    return this.#send({ receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) });
  }
}
