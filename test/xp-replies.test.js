import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { Client, Message } from 'discord.js';
import { editFinalXpReply, isTransientReplyError } from '../src/xp-replies.js';

describe('Final Discord response delivery', function () {
  this.timeout(10000);

  it('adds no reads or delay to successful message edits', async () => {
    let edits = 0;
    const message = { content: '완료' };
    const result = await editFinalXpReply(
      {
        async editReply(response) {
          edits += 1;
          assert.equal(response, message);
          return message;
        },
        async fetchReply() {
          assert.fail('Normal successful edits must not fetch the message');
        },
      },
      message,
    );
    assert.equal(result, message);
    assert.equal(edits, 1);
  });

  it('retries the exact payload and verifies native Discord messages after a transient failure', async () => {
    const client = new Client({ intents: [] });
    const data = {
      id: '777777777777777777',
      channel_id: '666666666666666666',
      author: { id: '888888888888888888', username: 'bot', bot: true },
      timestamp: new Date().toISOString(),
      content: '지급 완료',
      embeds: [{ title: '결과', description: '500 xp' }],
      attachments: [{ id: '999999999999999999', filename: 'result.png' }],
      components: [],
      flags: 64,
      type: 0,
    };
    const response = { content: data.content, embeds: data.embeds };
    let edits = 0;
    let reads = 0;
    const retries = [];
    const result = await editFinalXpReply(
      {
        async editReply(actual) {
          assert.equal(actual, response);
          if (++edits === 1)
            throw new DOMException('Request timed out', 'AbortError');
          return new Message(client, data);
        },
        async fetchReply() {
          reads += 1;
          return new Message(client, data);
        },
      },
      response,
      { onRetry: (error, attempt) => retries.push([error.name, attempt]) },
    );
    assert.equal(result.id, data.id);
    assert.equal(edits, 2);
    assert.equal(reads, 2);
    assert.deepEqual(retries, [['AbortError', 1]]);
  });

  it('detects an older animation arriving between the first and second read and repairs the original result', async () => {
    const response = { content: '정산 완료', embeds: [], attachments: [] };
    let edits = 0;
    let reads = 0;
    const result = await editFinalXpReply(
      {
        async editReply(actual) {
          assert.equal(actual, response);
          edits += 1;
          return response;
        },
        async fetchReply() {
          reads += 1;
          return reads === 2 ? { content: '돌리는 중' } : response;
        },
      },
      response,
      { reconcile: true },
    );
    assert.equal(result, response);
    assert.equal(edits, 2);
    assert.equal(reads, 4);
  });

  it('bounds permanent staleness at three edits and never claims verified delivery', async () => {
    let edits = 0;
    await assert.rejects(
      editFinalXpReply(
        {
          async editReply(response) {
            edits += 1;
            return response;
          },
          async fetchReply() {
            return { content: '돌리는 중' };
          },
        },
        { content: '정산 완료' },
        { reconcile: true },
      ),
      (error) =>
        error.code === 'REPLY_DELIVERY_FAILED' &&
        error.cause.code === 'REPLY_STALE',
    );
    assert.equal(edits, 3);
  });

  it('does not retry forbidden, deleted or invalid messages', async () => {
    for (const code of [50013, 10008, 10015, 50035]) {
      let edits = 0;
      const error = Object.assign(new Error('Permanent Discord error'), {
        code,
        status: 403,
      });
      await assert.rejects(
        editFinalXpReply(
          {
            async editReply() {
              edits += 1;
              throw error;
            },
          },
          '결과',
        ),
        (actual) => actual === error,
      );
      assert.equal(edits, 1);
    }
  });

  it('does not wait beyond the bounded recovery window for a long rate limit', async () => {
    let edits = 0;
    await assert.rejects(
      editFinalXpReply(
        {
          async editReply() {
            edits += 1;
            throw Object.assign(new Error('Rate limited'), {
              name: 'RateLimitError',
              retryAfter: 60000,
            });
          },
        },
        '결과',
      ),
      (error) => error.code === 'REPLY_DELIVERY_FAILED',
    );
    assert.equal(edits, 1);
  });

  it('recognizes network resets and Discord outages but not local programming errors', () => {
    for (const error of [
      { name: 'TimeoutError' },
      { code: 'ECONNRESET' },
      { code: 'UND_ERR_SOCKET' },
      { status: 502 },
      { status: 429 },
    ])
      assert.equal(isTransientReplyError(error), true);
    assert.equal(isTransientReplyError(new TypeError('Invalid reply')), false);
  });
});
