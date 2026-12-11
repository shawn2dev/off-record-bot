import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import {
  AUTO_REPLY_COOLDOWN_MS,
  autoReplyText,
  createAutoReplier,
} from '../src/xp-auto-replies.js';

describe('Auto replies', () => {
  it('answers only an exact 엄 or the lone 2_ryn_z5 emoji', () => {
    for (const content of [
      '엄',
      '  엄 ',
      '<:2_ryn_z5:123456789012345678>',
      '<a:2_ryn_z5:123456789012345678>',
    ])
      assert.equal(autoReplyText(content), '준', content);
    for (const content of [
      '엄마',
      '엄 엄',
      ':2_ryn_z5:',
      '<:2_ryn_z6:123456789012345678>',
      '엄 <:2_ryn_z5:123456789012345678>',
      '',
      undefined,
    ])
      assert.equal(autoReplyText(content), null, String(content));
  });

  it('replies at most once per channel within the cooldown', () => {
    let now = 1000;
    const reply = createAutoReplier({ clock: () => now });
    const message = (channelId) => ({ channelId, content: '엄' });
    assert.equal(reply(message('1')), '준');
    assert.equal(reply(message('1')), null);
    assert.equal(reply(message('2')), '준', 'channels are independent');
    assert.equal(reply({ channelId: '1', content: 'hello' }), null);
    now += AUTO_REPLY_COOLDOWN_MS;
    assert.equal(reply(message('1')), '준');
  });
});
