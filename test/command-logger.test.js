import { expect } from 'chai';
import { describe, it, afterEach } from 'mocha';
import sinon from 'sinon';
import {
  collectRequestHeaders,
  postCommandLog,
} from '../src/command-logger.js';
import { sanitizeLogHeaders } from '../src/log-headers.js';

const LOG_CHANNEL_ID = '333333333333333333';

describe('command-logger', () => {
  let fetchStub;

  afterEach(() => {
    fetchStub?.restore();
  });

  describe('collectRequestHeaders', () => {
    it('only returns bounded allowlisted metadata without credentials or IP addresses', () => {
      const request = new Request('https://example.com', {
        headers: {
          'x-signature-ed25519': 'abc123',
          'x-signature-timestamp': '1234567890',
          'content-type': 'application/json',
          authorization: 'sensitive-authorization',
          cookie: 'sensitive-cookie',
          'x-api-key': 'sensitive-api-key',
          'cf-connecting-ip': '203.0.113.1',
        },
      });

      const headers = collectRequestHeaders(request);

      expect(headers).to.deep.equal({
        'content-type': 'application/json',
      });
      expect(
        sanitizeLogHeaders({
          'X-Discord-Locale': 'ko',
          'Proxy-Authorization': 'sensitive-proxy',
          accept: 'a'.repeat(257),
          'content-type': ['invalid'],
          'accept-language': 'ko\r\ninjected: value',
          'x-custom-token': 'sensitive-custom',
        }),
      ).to.deep.equal({ 'x-discord-locale': 'ko' });
    });
  });

  describe('postCommandLog', () => {
    it('posts summary and headers file to the configured channel', async () => {
      const headers = { 'x-test-header': 'value' };
      const interaction = {
        data: { name: 'approve' },
        guild_id: '999',
        channel_id: '888',
        guild: { id: '999', name: 'Test Server' },
        channel: { id: '888', name: 'general', type: 0 },
        member: { user: { id: '111', username: 'tester' } },
      };
      const env = { DISCORD_TOKEN: 'bot-token', LOG_CHANNEL_ID };

      fetchStub = sinon.stub(globalThis, 'fetch').resolves({ ok: true });

      await postCommandLog(headers, env, interaction);

      expect(fetchStub.calledOnce).to.be.true;
      const [url, options] = fetchStub.firstCall.args;
      expect(url).to.equal(
        `https://discord.com/api/v10/channels/${LOG_CHANNEL_ID}/messages`,
      );
      expect(options.method).to.equal('POST');
      expect(options.headers.Authorization).to.equal('Bot bot-token');
      expect(options.body).to.be.instanceOf(FormData);

      const payloadJson = options.body.get('payload_json');
      const payload = JSON.parse(
        typeof payloadJson === 'string'
          ? payloadJson
          : await payloadJson.text(),
      );
      expect(payload.content).to.include('Guild: Test Server (999)');
      expect(payload.content).to.include(
        'Channel: [#general](https://discord.com/channels/999/888)',
      );
      expect(payload.content).to.include('Server headers: server-headers.json');
    });

    it('fetches guild name from Discord API when not in interaction', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub
        .withArgs('https://discord.com/api/v10/guilds/999', sinon.match.any)
        .resolves({
          ok: true,
          json: sinon.fake.resolves({ name: 'Fetched Server' }),
        });
      fetchStub
        .withArgs('https://discord.com/api/v10/channels/888', sinon.match.any)
        .resolves({
          ok: true,
          json: sinon.fake.resolves({ name: 'bot-commands', type: 0 }),
        });
      fetchStub
        .withArgs(
          `https://discord.com/api/v10/channels/${LOG_CHANNEL_ID}/messages`,
          sinon.match.any,
        )
        .resolves({ ok: true });

      await postCommandLog(
        {},
        { DISCORD_TOKEN: 'bot-token', LOG_CHANNEL_ID },
        {
          data: { name: 'test' },
          guild_id: '999',
          channel_id: '888',
          member: { user: { id: '1', username: 'u' } },
        },
      );

      const postCall = fetchStub
        .getCalls()
        .find((c) =>
          c.args[0].includes(`/channels/${LOG_CHANNEL_ID}/messages`),
        );
      const payloadJson = postCall.args[1].body.get('payload_json');
      const payload = JSON.parse(
        typeof payloadJson === 'string'
          ? payloadJson
          : await payloadJson.text(),
      );
      expect(payload.content).to.include('Guild: Fetched Server (999)');
      expect(payload.content).to.include(
        'Channel: [#bot-commands](https://discord.com/channels/999/888)',
      );
    });

    it('throws when DISCORD_TOKEN is missing', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch');

      try {
        await postCommandLog({}, {}, { data: { name: 'test' } });
        expect.fail('should have thrown');
      } catch (err) {
        expect(err.message).to.include('DISCORD_TOKEN is not set');
      }

      expect(fetchStub.called).to.be.false;
    });

    it('uses LOG_WEBHOOK_URL when set', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch').resolves({ ok: true });

      await postCommandLog(
        { 'x-test': '1' },
        { LOG_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/token' },
        {
          data: { name: 'test' },
          member: { user: { id: '1', username: 'u' } },
        },
      );

      expect(fetchStub.calledOnce).to.be.true;
      expect(fetchStub.firstCall.args[0]).to.equal(
        'https://discord.com/api/webhooks/1/token',
      );
      expect(fetchStub.firstCall.args[1].headers).to.be.undefined;
    });

    it('requires a private channel configuration instead of a built-in logging destination', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch');
      try {
        await postCommandLog({}, { DISCORD_TOKEN: 'bot-token' }, {});
        expect.fail('should have rejected missing destination');
      } catch (error) {
        expect(error.message).to.include('LOG_CHANNEL_ID');
      }
      expect(fetchStub.called).to.equal(false);
    });

    it('redacts legacy KV records and both attachments before transmission', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch').resolves({ ok: true });
      await postCommandLog(
        {
          Authorization: 'sensitive-server',
          'content-type': 'application/json',
          Cookie: 'sensitive-cookie',
        },
        {
          LOG_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/test',
          ALLOWED_USERS: {
            get: async () =>
              JSON.stringify({
                headers: {
                  authorization: 'sensitive-client',
                  'x-api-key': 'sensitive-api',
                  'x-discord-locale': 'ko',
                },
              }),
            delete: async () => {},
          },
        },
        {
          guild_id: '1',
          channel_id: '2',
          guild: { name: 'Test' },
          channel: { name: 'test' },
          data: { name: 'test' },
        },
      );
      const form = fetchStub.firstCall.args[1].body;
      expect(JSON.parse(await form.get('files[0]').text())).to.deep.equal({
        'content-type': 'application/json',
      });
      expect(JSON.parse(await form.get('files[1]').text())).to.deep.equal({
        'x-discord-locale': 'ko',
      });
      expect(
        JSON.parse(form.get('payload_json')).allowed_mentions,
      ).to.deep.equal({ parse: [] });
    });
  });
});
