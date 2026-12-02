// dsh-im-notify — 决断通知 smoke test (no DSH, no network).
// Feeds synthetic session events (ask_user_question tool/call → tool/result,
// approval/asked → approval/decided, turn/end) through WatchEngine with a stub
// state/deliver and asserts the pending → resolved card lifecycle, option
// switches, seq dedupe, catch-all routing and restart compensation.
// Fixtures encode `arguments` the way the Host really broadcasts/persists them:
// a JSON STRING (session.v4.jsonl.zstd, 2026-12-02). Object form is covered once.
import assert from 'node:assert/strict';
import { WatchEngine, parseToolResultValue, parseToolArguments, extractQuestions, scanUnresolvedRequests, ASK_TOOL_NAME } from '../plugin-src/host/watch-engine.mjs';
import { buildPendingCard, formatQuestionAnswers, formatQuestions, normalizeQuestions } from '../plugin-src/host/feishu.mjs';

const results = [];
const check = async (name, fn) => {
  try {
    await fn();
    results.push(true);
    console.log(`✅ ${name}`);
  } catch (error) {
    results.push(false);
    console.log(`❌ ${name} — ${error?.message ?? error}`);
  }
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function makeState({ watches = [], watchAll = null, config = {} } = {}) {
  return {
    watches,
    watchAll,
    config: { notifyQuestions: true, notifyApprovals: true, ...config },
    watchesFor: (sessionId) => watches.filter((watch) => watch.sessionId === sessionId),
    updateWatch: () => {},
    _updated: [],
  };
}

const SESSION = { id: 'session-aaaaaaaaaaaaaaaa', header: {} };
const QUESTIONS = [{
  id: 'q1',
  header: '确认恢复',
  question: 'AICXV3-524 根因是前端 Logs 页渲染染审计 diff 里的 ID。是否按推荐的纯前端方案实施？',
  multi_select: false,
  options: [
    { label: '按推荐方案实施（纯前端）', description: '新增 resolveContactLogValue 纯函数 + ContactLogsTab 渲染期解析 + 单测' },
    { label: '前后端都改', description: '在纯前端方案之上，同时让后端 diffJson 写入名称' },
    { label: '先不改，仅记录分析', description: '只返回这份分析结论，暂不动代码' },
  ],
}];
/** Production shape of tool/call `data.arguments` (the model's raw JSON, as persisted). */
const QUESTIONS_JSON = JSON.stringify({ questions: QUESTIONS });

async function run() {
  // ---------- pure helpers ----------
  await check('parseToolArguments accepts object and JSON string, rejects junk', () => {
    assert.deepEqual(parseToolArguments({ questions: [] }), { questions: [] });
    assert.deepEqual(parseToolArguments(QUESTIONS_JSON), { questions: QUESTIONS });
    assert.equal(parseToolArguments('{broken'), null);
    assert.equal(parseToolArguments('null'), null);
    assert.equal(parseToolArguments('[1,2]'), null);
    assert.equal(parseToolArguments('"text"'), null);
    assert.equal(parseToolArguments(undefined), null);
    assert.equal(parseToolArguments(42), null);
  });
  await check('extractQuestions reads string-encoded arguments (the bug: .questions off a string was undefined)', () => {
    assert.deepEqual(extractQuestions(QUESTIONS_JSON), QUESTIONS);
    assert.deepEqual(extractQuestions({ questions: QUESTIONS }), QUESTIONS);
    assert.deepEqual(extractQuestions('{"questions":"oops"}'), []);
    assert.deepEqual(extractQuestions('{"prompt":"no questions key"}'), []);
    assert.deepEqual(extractQuestions(undefined), []);
  });
  await check('normalizeQuestions maps snake_case multi_select', () => {
    const items = normalizeQuestions([{ id: 'a', question: 'q', multi_select: true, options: [{ label: 'x', description: 'd' }] }]);
    assert.equal(items.length, 1);
    assert.equal(items[0].multi, true);
    assert.deepEqual(items[0].options, [{ label: 'x', description: 'd' }]);
    assert.deepEqual(normalizeQuestions(null), []);
    assert.deepEqual(normalizeQuestions([{ nope: 1 }]), []);
  });
  await check('normalizeQuestions joins text-block question arrays and drops non-text questions', () => {
    const items = normalizeQuestions([
      { id: 'b', question: [{ type: 'text', text: 'block ' }, { type: 'text', text: 'q' }, { type: 'image', image: 'x' }] },
      { id: 'c', question: 42 },
      { id: 'd', question: [] },
    ]);
    assert.deepEqual(items.map((item) => item.question), ['block q']);
  });
  await check('formatQuestions renders numbered options', () => {
    const text = formatQuestions(QUESTIONS);
    assert.match(text, /1\. \*\*确认恢复\*\*/);
    assert.match(text, /1\. \*\*按推荐方案实施（纯前端）\*\* — 新增/);
    assert.match(text, /3\. \*\*先不改，仅记录分析\*\*/);
    assert.doesNotMatch(text, /可多选/);
    assert.match(formatQuestions([]), /不可解析/);
  });
  await check('formatQuestions flags multi-select and free text', () => {
    assert.match(formatQuestions([{ id: 'a', question: 'q', multiSelect: true, options: [{ label: 'x' }] }]), /可多选/);
    assert.match(formatQuestions([{ id: 'a', question: 'q' }]), /自由作答/);
  });
  await check('formatQuestionAnswers renders picks + custom + skipped', () => {
    const text = formatQuestionAnswers([
      { id: 'q1', selected: ['按推荐方案实施（纯前端）'] },
      { id: 'q2', selected: [], custom: '  自定义答案  ' },
      { id: 'q3', selected: [] },
    ], [...QUESTIONS, { id: 'q2', question: 'b' }, { id: 'q3', question: 'c' }]);
    assert.equal(text, '1. 按推荐方案实施（纯前端）\n2. 自由输入：自定义答案\n3. （跳过）');
    assert.equal(formatQuestionAnswers([], QUESTIONS), null);
    assert.equal(formatQuestionAnswers([{ selected: ['x'] }], []), 'x');
  });
  await check('parseToolResultValue reads the ask tool JSON', () => {
    const value = parseToolResultValue({ data: { message: { content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q1', selected: ['a'] }] }) }] } } });
    assert.deepEqual(value, { answers: [{ id: 'q1', selected: ['a'] }] });
    assert.equal(parseToolResultValue({ data: { message: { content: [{ type: 'text', text: 'plain' }] } } }), null);
    assert.equal(parseToolResultValue({ data: {} }), null);
  });
  await check('buildPendingCard: pending question header + body', () => {
    const card = buildPendingCard({ kind: 'question', title: 'Bug fix AICXV3-524', sessionId: SESSION.id, askedAt: Date.now(), questions: QUESTIONS });
    assert.equal(card.header.title.content, '❓ 待回答');
    assert.equal(card.header.template, 'orange');
    const body = JSON.stringify(card);
    assert.match(body, /会话正在等待你的回答/);
    assert.match(body, /按推荐方案实施（纯前端）/);
    assert.match(body, /请在 DSH 中处理/);
  });
  await check('buildPendingCard: resolved answer flips header and adds 回答', () => {
    const card = buildPendingCard({
      kind: 'question', title: 'T', sessionId: SESSION.id, askedAt: Date.now(), questions: QUESTIONS,
      resolution: { outcome: 'answered', detail: ['1. 按推荐方案实施（纯前端）'], at: Date.now() },
    });
    assert.equal(card.header.title.content, '✅ 已回答');
    assert.equal(card.header.template, 'green');
    assert.match(JSON.stringify(card), /\*\*✅ 回答\*\*/);
    assert.match(JSON.stringify(card), /会话已继续/);
  });
  await check('buildPendingCard: approval variants', () => {
    const pending = buildPendingCard({ kind: 'approval', title: 'T', sessionId: SESSION.id, askedAt: 1, toolName: 'pwsh', reason: 'danger-full-access' });
    assert.equal(pending.header.title.content, '🔐 待授权');
    assert.equal(pending.header.template, 'red');
    assert.match(JSON.stringify(pending), /`pwsh`/);
    for (const [outcome, label] of [['allowed-once', '✅ 已允许'], ['rejected', '🚫 已拒绝'], ['cancelled', '⏹️ 已取消'], ['unavailable', '⚠️ 未处理']]) {
      const card = buildPendingCard({ kind: 'approval', title: 'T', sessionId: SESSION.id, askedAt: 1, toolName: 'pwsh', resolution: { outcome, at: 2 } });
      assert.equal(card.header.title.content, label, outcome);
    }
    const closed = buildPendingCard({ kind: 'question', title: 'T', sessionId: SESSION.id, askedAt: 1, questions: QUESTIONS, resolution: { outcome: 'closed', at: 2 } });
    assert.equal(closed.header.title.content, '⏹️ 回合已结束');
    const errored = buildPendingCard({ kind: 'question', title: 'T', sessionId: SESSION.id, askedAt: 1, questions: QUESTIONS, resolution: { outcome: 'error', at: 2 } });
    assert.equal(errored.header.title.content, '⚠️ 提问已中止');
  });

  // ---------- engine lifecycle ----------
  const watch = { chatId: 'chat-1', sessionId: SESSION.id, title: 'Bug fix AICXV3-524', lastSeq: -1, replyToMessageId: 'watch-msg' };
  const state = makeState({ watches: [watch] });
  const delivered = [];
  let nextMessageId = 1;
  const engine = new WatchEngine({
    state,
    gateway: {},
    log: (message) => console.log(`   log: ${message}`),
    deliver: async (payload) => {
      delivered.push(payload);
      if (payload.kind === 'question' || payload.kind === 'approval') return { messageId: `msg-${nextMessageId++}`, title: payload.title };
      return undefined;
    },
  });
  const emit = (event, session = SESSION) => engine.handle(session, event);

  await check('turn/start marks running', () => {
    emit({ type: 'turn/start', seq: 1, time: 1_000 });
    assert.equal(engine.isRunning(SESSION.id), true);
  });
  await check('ask_user_question tool/call (JSON-string arguments) pushes a pending card with questions', async () => {
    emit({ type: 'tool/call', seq: 2, time: 2_000, data: { name: ASK_TOOL_NAME, callId: 'call-1', arguments: QUESTIONS_JSON } });
  });
  await tick();
  await check('pending delivery shape', () => {
    const payload = delivered.at(-1);
    assert.equal(payload.kind, 'question');
    assert.equal(payload.chatId, 'chat-1');
    assert.equal(payload.replyToMessageId, 'watch-msg');
    assert.equal(payload.pending.key, 'question:call-1');
    assert.equal(payload.pending.askedAt, 2_000);
    assert.deepEqual(payload.pending.questions, QUESTIONS);
    assert.equal(engine.pendingFor(SESSION.id).length, 1);
    assert.equal(engine.pendingSessions().length, 1);
    assert.equal(engine.pendingFor(SESSION.id)[0].question, QUESTIONS[0].question); // /status + settings panel label
    assert.match(JSON.stringify(buildPendingCard({ ...payload.pending, title: payload.title, sessionId: SESSION.id })), /按推荐方案实施（纯前端）/);
    assert.doesNotMatch(JSON.stringify(buildPendingCard({ ...payload.pending, title: payload.title, sessionId: SESSION.id })), /不可解析/);
  });
  await check('replayed tool/call with same callId does not push twice', async () => {
    emit({ type: 'tool/call', seq: 2, time: 2_000, data: { name: ASK_TOOL_NAME, callId: 'call-1', arguments: QUESTIONS_JSON } });
  });
  await tick();
  await check('still exactly one pending card', () => { assert.equal(delivered.filter((p) => p.kind === 'question').length, 1); });

  await check('tool/result answers → resolved patch on the same message', async () => {
    emit({
      type: 'tool/result', seq: 3, time: 3_000, data: {
        callId: 'call-1',
        message: { role: 'tool', isError: false, content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q1', selected: ['按推荐方案实施（纯前端）'] }] }) }] },
      },
    });
  });
  await tick();
  await check('resolved payload', () => {
    const payload = delivered.at(-1);
    assert.equal(payload.kind, 'resolved');
    assert.equal(payload.messageId, 'msg-1');
    assert.equal(payload.pending.kind, 'question');
    assert.equal(payload.resolution.outcome, 'answered');
    assert.equal(payload.resolution.detail, '1. 按推荐方案实施（纯前端）');
    assert.equal(engine.pendingFor(SESSION.id).length, 0);
  });
  await check('turn/end after resolution delivers only the completion card', async () => {
    emit({ type: 'turn/end', seq: 4, time: 4_000, data: { reason: { kind: 'completed' } } });
  });
  await tick();
  await check('completion payload', () => {
    const payload = delivered.at(-1);
    assert.equal(payload.kind, 'completed');
    assert.equal(payload.startedAt, 1_000);
    assert.equal(engine.isRunning(SESSION.id), false);
    assert.equal(delivered.filter((p) => p.kind === 'resolved').length, 1);
  });

  // Unanswered question + turn end → closed patch
  await check('unanswered question is closed by turn/end', async () => {
    emit({ type: 'turn/start', seq: 10, time: 10_000 });
    emit({ type: 'tool/call', seq: 11, time: 11_000, data: { name: ASK_TOOL_NAME, callId: 'call-2', arguments: QUESTIONS_JSON } });
    await tick();
    emit({ type: 'turn/end', seq: 12, time: 12_000, data: { reason: { kind: 'aborted' } } });
  });
  await tick();
  await check('closed resolution', () => {
    const resolved = delivered.filter((p) => p.kind === 'resolved').at(-1);
    assert.equal(resolved.messageId, 'msg-2');
    assert.equal(resolved.resolution.outcome, 'closed');
    assert.equal(engine.pendingFor(SESSION.id).length, 0);
  });

  // Timed ask tool returning pending:true
  await check('timed ask (pending:true) keeps card until turn/end', async () => {
    emit({ type: 'turn/start', seq: 20, time: 20_000 });
    emit({ type: 'tool/call', seq: 21, time: 21_000, data: { name: ASK_TOOL_NAME, callId: 'call-3', arguments: QUESTIONS_JSON } });
    await tick();
    emit({ type: 'tool/result', seq: 22, time: 22_000, data: { callId: 'call-3', message: { isError: false, content: [{ type: 'text', text: JSON.stringify({ pending: true, callId: 'call-3' }) }] } } });
  });
  await tick();
  await check('no resolution yet', () => {
    assert.equal(delivered.filter((p) => p.kind === 'resolved').length, 2);
    assert.equal(engine.pendingFor(SESSION.id).length, 1);
  });
  emit({ type: 'turn/end', seq: 23, time: 23_000, data: { reason: { kind: 'completed' } } });
  await tick();
  await check('timed ask closed on turn/end', () => { assert.equal(delivered.filter((p) => p.kind === 'resolved').at(-1).resolution.outcome, 'closed'); });

  // Approvals
  await check('approval/asked → approval/decided', async () => {
    emit({ type: 'turn/start', seq: 30, time: 30_000 });
    emit({ type: 'approval/asked', seq: 31, time: 31_000, data: { id: 'apr-1', toolName: 'pwsh', callId: 'call-9', reason: 'runs outside the workspace' } });
  });
  await tick();
  await check('approval pending shape', () => {
    const payload = delivered.at(-1);
    assert.equal(payload.kind, 'approval');
    assert.equal(payload.pending.key, 'approval:apr-1');
    assert.equal(payload.pending.toolName, 'pwsh');
    assert.equal(payload.pending.reason, 'runs outside the workspace');
    assert.equal(engine.pendingFor(SESSION.id)[0].kind, 'approval');
  });
  emit({ type: 'approval/decided', seq: 32, time: 32_000, data: { id: 'apr-1', outcome: 'allowed-once' } });
  await tick();
  await check('approval resolved with outcome', () => {
    const payload = delivered.filter((p) => p.kind === 'resolved').at(-1);
    assert.equal(payload.pending.kind, 'approval');
    assert.equal(payload.resolution.outcome, 'allowed-once');
    assert.equal(engine.pendingFor(SESSION.id).length, 0);
  });
  emit({ type: 'turn/end', seq: 33, time: 33_000, data: { reason: { kind: 'completed' } } });

  // Option switches
  await check('notifyQuestions=false suppresses question cards', async () => {
    state.config.notifyQuestions = false;
    emit({ type: 'turn/start', seq: 40, time: 40_000 });
    emit({ type: 'tool/call', seq: 41, time: 41_000, data: { name: ASK_TOOL_NAME, callId: 'call-40', arguments: QUESTIONS_JSON } });
  });
  await tick();
  await check('no question card pushed', () => {
    assert.equal(delivered.filter((p) => p.kind === 'question').length, 3);
    assert.equal(engine.pendingFor(SESSION.id).length, 0);
  });
  await check('notifyApprovals=false suppresses approval cards', async () => {
    state.config.notifyQuestions = true;
    state.config.notifyApprovals = false;
    emit({ type: 'approval/asked', seq: 42, time: 42_000, data: { id: 'apr-40', toolName: 'pwsh' } });
  });
  await tick();
  await check('no approval card pushed', () => { assert.equal(delivered.filter((p) => p.kind === 'approval').length, 1); });
  state.config.notifyApprovals = true;
  emit({ type: 'approval/decided', seq: 43, time: 43_000, data: { id: 'apr-40', outcome: 'rejected' } });
  emit({ type: 'turn/end', seq: 44, time: 44_000, data: { reason: { kind: 'completed' } } });

  // Other tools / sessions must not touch pending bookkeeping
  await check('unrelated tool results are ignored', async () => {
    emit({ type: 'tool/call', seq: 50, time: 50_000, data: { name: 'read', callId: 'call-50', arguments: { file_path: 'x' } } });
    emit({ type: 'tool/result', seq: 51, time: 51_000, data: { callId: 'call-50', message: { isError: false, content: [{ type: 'text', text: 'ok' }] } } });
    engine.handle({ id: 'session-other', header: {} }, { type: 'tool/result', seq: 1, time: 52_000, data: { callId: 'call-1', message: { content: [] } } });
  });
  await tick();
  await check('nothing new delivered', () => { assert.equal(delivered.filter((p) => p.kind === 'pending').length, 0); assert.equal(delivered.filter((p) => p.kind === 'resolved').length, 4); });

  // Error result
  await check('isError tool result → 提问已中止', async () => {
    emit({ type: 'turn/start', seq: 60, time: 60_000 });
    emit({ type: 'tool/call', seq: 61, time: 61_000, data: { name: ASK_TOOL_NAME, callId: 'call-61', arguments: QUESTIONS_JSON } });
    await tick();
    emit({ type: 'tool/result', seq: 62, time: 62_000, data: { callId: 'call-61', message: { isError: true, content: [{ type: 'text', text: 'aborted' }] } } });
  });
  await tick();
  await check('error outcome', () => { assert.equal(delivered.filter((p) => p.kind === 'resolved').at(-1).resolution.outcome, 'error'); });
  emit({ type: 'turn/end', seq: 63, time: 63_000, data: { reason: { kind: 'completed' } } });
  engine.stop();

  // Catch-all routing + seq dedupe
  {
    const state2 = makeState({ watchAll: { chatId: 'chat-all', replyToMessageId: null, startedAt: 'now' } });
    const got = [];
    const engine2 = new WatchEngine({ state: state2, gateway: {}, log: () => {}, deliver: async (p) => { got.push(p); return { messageId: 'm', title: p.title }; } });
    engine2.handle(SESSION, { type: 'tool/call', seq: 1, time: 1, data: { name: ASK_TOOL_NAME, callId: 'c', arguments: { questions: QUESTIONS } } }); // object form (older Host) must still work
    engine2.handle({ id: 'mnemon-memory-1', header: {} }, { type: 'tool/call', seq: 1, time: 1, data: { name: ASK_TOOL_NAME, callId: 'c', arguments: QUESTIONS_JSON } });
    await tick();
    await check('catch-all delivers to watchAll chat; excluded sessions skipped', () => {
      assert.equal(got.length, 1);
      assert.equal(got[0].chatId, 'chat-all');
      assert.equal(got[0].title, null);
    });
    engine2.stop();
  }
  {
    const state3 = makeState({ watches: [{ ...watch, lastSeq: 100 }] });
    const got = [];
    const engine3 = new WatchEngine({ state: state3, gateway: {}, log: () => {}, deliver: async (p) => { got.push(p); return { messageId: 'm' }; } });
    engine3.handle(SESSION, { type: 'tool/call', seq: 50, time: 1, data: { name: ASK_TOOL_NAME, callId: 'c', arguments: QUESTIONS_JSON } });
    await tick();
    await check('seq dedupe applies to pending pushes too', () => { assert.equal(got.length, 0); });
    engine3.stop();
  }
  // A schema drift must still ping the human (card falls back to 不可解析) and be diagnosable from the log
  {
    const state5 = makeState({ watches: [watch] });
    const logs = [];
    const got = [];
    const engine5 = new WatchEngine({ state: state5, gateway: {}, log: (m) => logs.push(m), deliver: async (p) => { got.push(p); return { messageId: 'm', title: p.title }; } });
    engine5.handle(SESSION, { type: 'tool/call', seq: 1, time: 1, data: { name: ASK_TOOL_NAME, callId: 'c', arguments: '{"prompt":"no questions key"}' } });
    engine5.handle(SESSION, { type: 'tool/call', seq: 2, time: 2, data: { name: ASK_TOOL_NAME, callId: 'c2', arguments: '{broken' } });
    await tick();
    await check('unparsable ask still pushes cards with 不可解析 fallback; drift logged once with typeof', () => {
      assert.equal(got.length, 2);
      assert.deepEqual(got[0].pending.questions, []);
      assert.deepEqual(got[1].pending.questions, []);
      assert.match(formatQuestions(got[0].pending.questions), /不可解析/);
      const drift = logs.filter((m) => /yielded no questions/.test(m));
      assert.equal(drift.length, 1);
      assert.match(drift[0], /typeof=string/);
    });
    engine5.stop();
  }

  // Restart compensation: snapshot shows an unanswered ask + a decided approval
  {
    const records = [
      { event: { type: 'turn/start', seq: 1, time: 1 } },
      { event: { type: 'tool/call', seq: 2, time: 2, data: { name: ASK_TOOL_NAME, callId: 'c-1', arguments: QUESTIONS_JSON } } },
      { event: { type: 'approval/asked', seq: 3, time: 3, data: { id: 'a-1', toolName: 'pwsh' } } },
      { event: { type: 'approval/decided', seq: 4, time: 4, data: { id: 'a-1', outcome: 'allowed-once' } } },
      { event: { type: 'turn/end', seq: 5, time: 5, data: { reason: { kind: 'aborted' } } } },
      { event: { type: 'turn/start', seq: 6, time: 6 } },
      { event: { type: 'tool/call', seq: 7, time: Date.now(), data: { name: ASK_TOOL_NAME, callId: 'c-2', arguments: QUESTIONS_JSON } } },
    ];
    await check('scanUnresolvedRequests finds only the open ask', () => {
      const open = scanUnresolvedRequests(records);
      assert.equal(open.length, 1);
      assert.equal(open[0].key, 'question:c-2');
      assert.equal(open[0].kind, 'question');
      assert.deepEqual(open[0].questions, QUESTIONS); // decoded from the JSON-string arguments
    });
    const state4 = makeState({ watches: [{ ...watch, lastSeq: 4 }] });
    state4.updateWatch = (sessionId, patch) => state4._updated.push(patch);
    const got = [];
    const engine4 = new WatchEngine({
      state: state4,
      gateway: { sessionSnapshot: async () => ({ cursor: 7, header: { id: SESSION.id, title: 'Snap title' }, records }) },
      log: () => {},
      deliver: async (p) => { got.push(p); return { messageId: 're-' + got.length, title: p.title }; },
    });
    await engine4.compensate();
    await check('compensate re-pushes the open question with 重启补发 note and fast-forwards cursor', () => {
      const pendingPush = got.find((p) => p.kind === 'question');
      assert.ok(pendingPush);
      assert.equal(pendingPush.pending.note, '（重启补发）');
      assert.deepEqual(pendingPush.pending.questions, QUESTIONS);
      assert.equal(pendingPush.title, 'Snap title');
      assert.equal(got.filter((p) => p.kind === 'aborted').length, 1); // missed turn/end
      assert.deepEqual(state4._updated.at(-1), { lastSeq: 7, title: 'Snap title' });
      assert.equal(engine4.pendingFor(SESSION.id).length, 1);
    });
    engine4.stop();
  }

  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  if (failed > 0) process.exit(1);
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
