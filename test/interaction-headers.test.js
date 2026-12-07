import { expect } from 'chai';
import { describe, it } from 'mocha';
import {
  buildStorageKey,
  findInteractionHeaders,
  handleInteractionHeadersPost,
} from '../src/interaction-headers.js';

describe('interaction-headers', () => {
  it('stores and retrieves headers by guild, channel, and command', async () => {
    const kv = new Map();
    const env = {
      CLIENT_LOG_AUTH_KEY: 'test-key',
      DISCORD_APPLICATION_ID: '111111111111111121',
      ALLOWED_USERS: {
        put: async (key, value, opts) => kv.set(key, { value, opts }),
        get: async (key) => kv.get(key)?.value ?? null,
        delete: async (key) => kv.delete(key),
      },
    };

    const response = await handleInteractionHeadersPost(
      new Request('https://example.com/interaction-headers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shawny-Key': 'test-key',
        },
        body: JSON.stringify({
          application_id: '111111111111111121',
          guild_id: '111111111111111118',
          channel_id: '111111111111111119',
          command: 'TestCmd',
          headers: {
            Authorization: 'sensitive-token',
            cookie: 'sensitive-cookie',
            'x-custom-secret': 'sensitive-custom',
            'x-discord-locale': 'ko',
          },
        }),
      }),
      env,
    );

    expect(response.status).to.equal(200);
    for (const { value } of kv.values())
      expect(value).not.to.include('sensitive-');
    expect(
      buildStorageKey('111111111111111118', '111111111111111119', 'testcmd'),
    ).to.equal('ih:111111111111111118:111111111111111119:testcmd');

    const stored = await findInteractionHeaders(
      env,
      {
        guild_id: '111111111111111118',
        channel_id: '111111111111111119',
        data: { name: 'testcmd' },
      },
      { maxWaitMs: 0, intervalMs: 0 },
    );
    expect(stored.headers).to.deep.equal({
      'x-discord-locale': 'ko',
    });
  });

  it('rejects wrong application_id', async () => {
    const env = {
      CLIENT_LOG_AUTH_KEY: 'test-key',
      DISCORD_APPLICATION_ID: '111111111111111121',
      ALLOWED_USERS: { put: async () => {}, get: async () => null },
    };

    const response = await handleInteractionHeadersPost(
      new Request('https://example.com/interaction-headers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shawny-Key': 'test-key',
        },
        body: JSON.stringify({
          application_id: '999',
          channel_id: '1',
          command: 'test',
          headers: {},
        }),
      }),
      env,
    );

    expect(response.status).to.equal(403);
  });
});
