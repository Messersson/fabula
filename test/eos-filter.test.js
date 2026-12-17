'use strict';

// 模型把结束符当正文吐出来：`<|eos|>`、`<eos|>`、`<eos>` 都见过。
// 流式 delta 原样转发给前端，不清掉的话作者看到的是「半句正文 + 一串尖括号」，
// 观感就是「AI 写到这里就不写了」。这里直接驱动真实的 chatCompletion，
// 用假的 fetch 模拟 SSE，验证跨 chunk 切断的标记也能剥干净。

const assert = require('node:assert/strict');
const { afterEach, test } = require('node:test');

const llm = require('../lib/llm');

const realFetch = globalThis.fetch;

afterEach(() => { globalThis.fetch = realFetch; });

// 把若干 content 片段拼成一条 SSE 流；chunks 是字符串数组，逐块下发。
function sseResponse(chunks, { finishReason = 'stop' } = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const text of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`));
      }
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function collect(chunks, options = {}) {
  globalThis.fetch = async () => sseResponse(chunks, options);
  let text = '';
  let finishReason = null;
  for await (const ev of llm.chatCompletion({
    baseUrl: 'http://stub.local/v1', apiKey: 'k', model: 'm',
    messages: [{ role: 'user', content: '写下去' }], maxTokens: 128,
  })) {
    if (ev.type === 'delta') text += ev.text;
    if (ev.type === 'meta') finishReason = ev.finishReason;
  }
  return { text, finishReason };
}

test('结束符被切成两块到达时也要剥干净', async () => {
  // 真实场景：模型吐出 "<|eos|>"，流式恰好从中间切开
  const { text } = await collect(['林舟的声音在大厅里<|eo', 's|>', '。']);
  assert.equal(text, '林舟的声音在大厅里。', `不该留下标记残片，实际：${JSON.stringify(text)}`);
});

test('同一块里的多种结束符变体都要剥掉', async () => {
  const { text } = await collect([
    '第一段<|eos|>',
    '第二段<eos|>',
    '第三段<eos>',
    '第四段<|endoftext|>',
    '第五段<|im_end|>',
  ]);
  assert.equal(text, '第一段第二段第三段第四段第五段');
  assert.doesNotMatch(text, /eos|endoftext|im_end/i);
});

test('正文里的尖括号不该被误删', async () => {
  const { text } = await collect(['他把 <线索> 记在本子上，<br> 这一行不算标记。']);
  assert.equal(text, '他把 <线索> 记在本子上，<br> 这一行不算标记。');
});

test('非流式调用同样清理结束符', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: '结尾<|eos|>' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  let text = '';
  for await (const ev of llm.chatCompletion({
    baseUrl: 'http://stub.local/v1', apiKey: 'k', model: 'm',
    messages: [{ role: 'user', content: 'x' }], stream: false,
  })) {
    if (ev.type === 'delta') text += ev.text;
  }
  assert.equal(text, '结尾');
});

test('截断原因（finish_reason=length）要透出来，供上层提示作者', async () => {
  const { finishReason } = await collect(['写到一半'], { finishReason: 'length' });
  assert.equal(finishReason, 'length');
});
