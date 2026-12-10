import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { ComponentType, EmbedBuilder } from 'discord.js';
import { compactXpEmbed } from '../src/xp-embed.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { XpStore } from '../src/xp-store.js';
import { xpReply, xpRankingReply } from '../src/xp-bot.js';
import { gameReply, gameAnimationFrames } from '../src/xp-game-ui.js';
import {
  defaultGameSettings,
  gameItems,
  validateGameSettings,
} from '../src/xp-games.js';
import { pvpMessage } from '../src/xp-pvp-ui.js';
import { raffleMessage } from '../src/xp-raffles.js';

const userId = '222222222222222222';
const otherId = '333333333333333333';
const guildId = '111111111111111111';
const validEmbed = (embed) => {
  assert.ok((embed.description?.length ?? 0) <= 4096);
  for (const field of embed.fields ?? []) assert.ok(field.value.length <= 1024);
  assert.ok(
    (embed.title?.length ?? 0) +
      (embed.description?.length ?? 0) +
      (embed.footer?.text.length ?? 0) +
      (embed.fields ?? []).reduce(
        (sum, field) => sum + field.name.length + field.value.length,
        0,
      ) <=
      6000,
  );
  assert.doesNotThrow(() => new EmbedBuilder(embed).toJSON());
};

describe('Compact user-facing Discord layouts', () => {
  it('groups short label/value pairs without mutating input or losing images and footers', () => {
    const original = new EmbedBuilder()
      .setTitle('요약')
      .setDescription('안내')
      .setImage('attachment://result.png')
      .setFooter({ text: '추가 안내' })
      .addFields(
        { name: '레벨', value: '10' },
        { name: '경험치', value: '5000 xp' },
        { name: '순위', value: '3위' },
      )
      .toJSON();
    const before = structuredClone(original);
    const result = compactXpEmbed(original);
    assert.equal(
      result.description,
      '안내\n**레벨:** 10 · **경험치:** 5000 xp\n**순위:** 3위',
    );
    assert.equal(result.fields, undefined);
    assert.deepEqual(result.image, original.image);
    assert.deepEqual(result.footer, original.footer);
    assert.deepEqual(original, before);
    validEmbed(result);
  });

  it('preserves multiline values and can keep separate rows for ordered PVP summaries', () => {
    const embed = {
      fields: [
        { name: '레벨', value: '10' },
        { name: '참여자', value: '첫 번째\n두 번째' },
        { name: '순위', value: '3위' },
        { name: '경험치', value: '5000 xp' },
      ],
    };
    assert.equal(
      compactXpEmbed(embed).description,
      '**레벨:** 10\n**참여자:** 첫 번째\n두 번째\n**순위:** 3위 · **경험치:** 5000 xp',
    );
    assert.equal(
      compactXpEmbed({ fields: embed.fields.slice(2) }, { columns: 1 })
        .description,
      '**순위:** 3위\n**경험치:** 5000 xp',
    );
  });

  it('uses the entire description limit and preserves full product text when details need a separate field', () => {
    const field = { name: '레벨', value: '10' };
    const length = XP_KO.detailLine(['레벨', '10']).length + 1;
    const exact = compactXpEmbed({
      description: '상'.repeat(4096 - length),
      fields: [field],
    });
    assert.equal(exact.description.length, 4096);
    assert.equal(exact.fields, undefined);
    const full = {
      description: '상'.repeat(4096),
      fields: [field, { name: '상태', value: '구매 가능' }],
    };
    const result = compactXpEmbed(full, { separator: '\n\n' });
    assert.equal(result.description, full.description);
    assert.deepEqual(result.fields, [
      { name: '상세 정보', value: '**레벨:** 10 · **상태:** 구매 가능' },
    ]);
    validEmbed(exact);
    validEmbed(result);
  });

  it('retains valid original fields if neither description nor one merged field can hold all details', () => {
    const original = {
      description: '상'.repeat(4096),
      fields: [
        { name: '첫 항목', value: '가'.repeat(900) },
        { name: '둘째 항목', value: '나'.repeat(900) },
      ],
    };
    const result = compactXpEmbed(original);
    assert.deepEqual(result, original);
    validEmbed(result);
    const empty = { description: '안내' };
    assert.equal(compactXpEmbed(empty), empty);
  });

  it('renders all profile metrics in three rows, statistics in two and attendance in one', () => {
    const store = new XpStore(':memory:');
    const interaction = {
      guildId,
      user: { id: userId, username: '회원' },
      options: { getUser: () => null, getInteger: () => 7 },
    };
    try {
      const attendance = xpReply(
        store,
        { ...interaction, commandName: XP_KO.attendanceCommand },
        0,
      );
      assert.equal(attendance.embeds[0].description.split('\n').length, 1);
      assert.equal(
        attendance.embeds[0].description,
        '**누적 출석:** 1일 · 1위 · **연속 출석:** 1일 · 1위',
      );
      const profile = xpReply(
        store,
        { ...interaction, commandName: XP_KO.rankCommand },
        0,
      );
      assert.equal(
        profile.embeds[0].description,
        '**경험치:** 500 xp · **레벨:** 3\n**순위:** 1위 · **다음 레벨:** 32 xp 남음\n**메시지 수:** 0 · **누적 음성 시간:** 0.00시간',
      );
      const stats = xpReply(
        store,
        { ...interaction, commandName: XP_KO.statsCommand },
        0,
      );
      assert.equal(stats.embeds[0].description.split('\n').length, 2);
      for (const label of [
        '메시지 수',
        '누적 음성 시간',
        '획득 경험치',
        '활동 회원 수',
      ])
        assert.ok(stats.embeds[0].description.includes(`**${label}:** `));
      assert.deepEqual(
        stats.embeds[0].fields.map((field) => field.name),
        ['전체 게임 전적', 'PVE', 'PVP'],
      );
      for (const reply of [attendance, profile, stats]) {
        if (reply !== stats) assert.equal(reply.embeds[0].fields, undefined);
        assert.deepEqual(reply.allowedMentions.parse, []);
        validEmbed(reply.embeds[0]);
      }
      assert.equal(attendance.components[0].components.length, 3);
      const before = store.database
        .prepare('SELECT total_changes() AS n')
        .get().n;
      for (const kind of ['xp', 'total', 'streak']) {
        const reply = xpRankingReply(store, guildId, userId, kind, 0);
        assert.ok(reply.embeds[0].description.endsWith('**내 순위:** 1위'));
        assert.equal(reply.embeds[0].fields, undefined);
        assert.equal(reply.components[0].components.length, 3);
      }
      assert.equal(
        store.database.prepare('SELECT total_changes() AS n').get().n,
        before,
      );
    } finally {
      store.close();
    }
  });

  it('keeps slot results to a mention and one summary row without revealing results during animation', () => {
    const result = {
      game: 'slots',
      id: 1,
      userId,
      amountXp: 1000,
      reels: ['cherry', 'lemon', 'cherry'],
      outcome: 'cherry',
      multiplierMilli: 500,
      payoutXp: 500,
      netXp: -500,
      profile: { xp: 9500 },
      rtp: 94,
    };
    const final = gameReply(result);
    assert.equal(
      final.embeds[0].description,
      `<@${userId}>\n**경험치 변동:** -500 xp · **보유 경험치:** 9,500 xp`,
    );
    assert.equal(final.embeds[0].fields, undefined);
    assert.equal(final.embeds[0].image.url, 'attachment://slots-1-result.png');
    assert.equal(
      final.components[0].components[0].custom_id,
      'xe:slot-table:1',
    );
    for (const frame of gameAnimationFrames(result)) {
      assert.equal(frame.embeds[0].description, `<@${userId}>`);
      assert.equal(frame.components.length, 0);
      validEmbed(frame.embeds[0]);
    }
    validEmbed(final.embeds[0]);
  });

  it('stays within Discord limits with 25 maximally escaped wheel item names and custom emoji', () => {
    const config = defaultGameSettings('wheel');
    config.outcomes = Array.from({ length: 25 }, (_, index) => ({
      id: `item${index}`,
      name: '*'.repeat(32),
      emoji: `<:${'e'.repeat(32)}:12345678901234567890>`,
      weight: 400,
      multiplierMilli: 940,
    }));
    const items = gameItems('wheel', validateGameSettings('wheel', config));
    const reply = gameReply({
      game: 'wheel',
      id: 1,
      userId,
      amountXp: 1000,
      outcome: items[0].id,
      multiplierMilli: 940,
      payoutXp: 940,
      netXp: -60,
      profile: { xp: 9940 },
      rtp: 94,
      display: { items },
    });
    assert.ok(reply.embeds[0].description.includes('**경험치 변동:** -60 xp'));
    assert.ok(
      reply.embeds[0].description.includes('**보유 경험치:** 9,940 xp'),
    );
    validEmbed(reply.embeds[0]);
  });

  it('keeps dice title, participants, image, ordered result/details and fee in five components', () => {
    const message = pvpMessage({
      game: 'dice',
      id: 'a'.repeat(22),
      state: 'completed',
      creatorId: userId,
      opponentId: otherId,
      creatorRoll: 6,
      opponentRoll: 1,
      amountXp: 1000,
      feePercent: 5,
      drawFeePercent: 5,
      result: {
        winnerId: userId,
        payouts: [
          { userId, netXp: 950, balanceXp: 1950 },
          { userId: otherId, netXp: -1000, balanceXp: 0 },
        ],
      },
    });
    const parts = message.components[0].components;
    assert.deepEqual(
      parts.map((part) => part.type),
      [
        ComponentType.TextDisplay,
        ComponentType.TextDisplay,
        ComponentType.MediaGallery,
        ComponentType.TextDisplay,
        ComponentType.TextDisplay,
      ],
    );
    assert.equal(parts[1].content, `<@${userId}> 대 <@${otherId}>`);
    assert.equal(
      parts[2].items[0].media.url,
      'attachment://pvp-dice-result.png',
    );
    const summary = parts[3].content;
    assert.ok(summary.indexOf('승리!') < summary.indexOf('**경험치 변동:** '));
    assert.ok(
      summary.indexOf('**경험치 변동:** ') <
        summary.indexOf('**잔여 경험치:** '),
    );
    for (const value of ['+950 xp', '-1,000 xp', '1,950 xp', '0 xp'])
      assert.ok(summary.includes(value));
    assert.ok(parts[4].content.includes('수수료 5%'));
    assert.deepEqual(message.allowed_mentions, {
      parse: [],
      replied_user: false,
    });
    for (const part of parts.filter(
      (part) => part.type === ComponentType.TextDisplay,
    ))
      assert.ok(part.content.length <= 4000);
  });

  for (const useButton of [0, 1])
    it(`compacts raffle information while retaining all eligibility and participation rules with buttons=${useButton}`, () => {
      const row = {
        id: 'a'.repeat(22),
        state: 'active',
        actor_id: userId,
        amount_xp: 5000,
        fee_xp: 750,
        payout_xp: 4250,
        deduct_xp: 1,
        role_id: otherId,
        min_level: 2,
        max_level: 30,
        ends_at: 300000,
        use_button: useButton,
        participant_count: 1234,
      };
      const message = raffleMessage(row);
      const embed = message.embeds[0];
      assert.equal((embed.fields ?? []).length, 0);
      assert.equal(embed.description.split('\n').length, useButton ? 6 : 5);
      for (const value of [
        `<@${userId}>`,
        '4,250 xp',
        '5,000 xp',
        '750 xp',
        `<@&${otherId}>`,
        '2 ~ 30',
        '<t:300:F>',
        '<t:300:R>',
      ])
        assert.ok(embed.description.includes(value));
      assert.equal(
        embed.description.includes('**참여 인원:** 1,234명'),
        Boolean(useButton),
      );
      assert.ok(embed.footer.text.includes('실행자는 당첨 대상에서 제외'));
      assert.ok(embed.footer.text.includes('역할과 레벨 조건을 모두 충족'));
      assert.ok(
        embed.footer.text.includes(XP_KO.raffleParticipationHelp(useButton)),
      );
      assert.ok(embed.footer.text.includes('지금 종료할 수 있습니다'));
      assert.equal(message.components[0].components.length, useButton ? 2 : 1);
      assert.deepEqual(message.allowed_mentions.parse, []);
      validEmbed(embed);
      for (const result of [
        { winnerId: otherId },
        { reason: 'NO_CANDIDATES', refundXp: 5000 },
        { reason: 'SERVER_CHANGED', refundXp: 0, forfeited: true },
      ]) {
        const final = raffleMessage({
          ...row,
          state: result.winnerId ? 'completed' : 'cancelled',
          result_json: JSON.stringify(result),
        });
        assert.equal(final.components.length, 0);
        assert.equal(
          final.embeds[0].description.includes('**참여 인원:** 1,234명'),
          Boolean(useButton),
        );
        if (result.forfeited)
          assert.ok(final.embeds[0].description.includes('복원되지 않습니다'));
        validEmbed(final.embeds[0]);
      }
    });
});
