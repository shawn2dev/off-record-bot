import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { PNG } from 'pngjs';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import { createXpDiscord } from '../src/xp-discord.js';
import {
  handleXpInteraction,
  xpCommands,
  xpReply,
  xpRankingReply,
} from '../src/xp-bot.js';
import { gameRecordsReply } from '../src/xp-economy-ui.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XpError } from '../src/xp-errors.js';
import { MessageFlags } from 'discord.js';
import {
  XpProfile,
  PROFILE_ROLES,
  PROFILE_TIER_DIVIDERS,
  profileIdentity,
  parseProfileButton,
  profileLevelTip,
  profileGiftsReply,
} from '../src/xp-profile.js';
import {
  profileSvg,
  profilePalette,
  contrastRatio,
} from '../src/xp-profile-image.js';
import { PROFILE_TIERS } from '../src/xp-profile-tier.js';

const guildId = '111111111111111111';
const userId = '222222222222222222';
const otherId = '333333333333333333';
const hiddenId = '444444444444444444';
const now = Date.parse('2026-12-13T12:00:00+09:00');
const roles = [
  { id: PROFILE_ROLES.lower, name: '기준', position: 3, color: 0 },
  { id: hiddenId, name: '일탈의 연금술사', position: 5, color: 0x8460e5 },
  { id: PROFILE_ROLES.upper, name: '기준', position: 19, color: 0 },
  ...PROFILE_TIER_DIVIDERS.map((id, index) => ({
    id,
    name: '티어 구분선',
    position: 6 + index * 3,
    color: 0,
  })),
];
const tinyPng = PNG.sync.write(new PNG({ width: 1, height: 1 }));
const iconUrl = `https://cdn.discordapp.com/role-icons/${hiddenId}/abcdef.png?size=64`;

describe('Unified recording profile', () => {
  let store, service, member, currentRoles;
  beforeEach(() => {
    store = new XpStore(':memory:');
    for (const id of [userId, otherId]) store.activate(guildId, id, now, 1);
    member = { userId, displayName: '오프레코드 회원', roleIds: [hiddenId] };
    currentRoles = structuredClone(roles);
    service = new XpProfile({
      store,
      discord: {
        member: async () => member,
        profileRoles: () => currentRoles,
      },
      clock: () => now,
    });
  });
  afterEach(async () => {
    await service.close();
    store.close();
  });
  const interaction = (target = null, days = null, targetUser = null) => ({
    guildId,
    user: { id: userId },
    options: {
      getInteger: (name) => (name === XP_KO.daysOption ? days : target),
      getUser: () => targetUser,
    },
  });
  const snapshot = () => ({
    ...profileIdentity(member, currentRoles),
    days: 7,
    renderedAt: now,
    profile: store.profile(guildId, userId),
    giftedXp: store.giftRecords(guildId, userId).totalXp,
    level: store.levelTarget(guildId, userId),
    activity: store.activityRanks(guildId, userId, 7, now),
    games: store.gameRecords(guildId, userId).total,
  });

  it('shows KST date and time through midnight and year boundaries with gift totals and unnumbered sections', () => {
    for (const [timestamp, expected] of [
      [now, '2026-12-13 12:00 KST'],
      [Date.parse('2026-12-13T14:59:59Z'), '2026-12-13 23:59 KST'],
      [Date.parse('2026-12-31T15:00:00Z'), '2027-01-01 00:00 KST'],
    ]) {
      const svg = profileSvg({ ...snapshot(), renderedAt: timestamp });
      expect(svg).to.include(expected).and.to.include('>표시 시점 기준 · ');
      expect(svg)
        .to.include('>미확인<')
        .and.to.include('>서버 순위<')
        .and.to.include('>1위<')
        .and.to.include('>선물한 경험치<')
        .and.to.include('>0xp<');
      expect(svg).not.to.match(/>0[1-4]<\/text>/);
      expect(svg).not.to.include('성별');
      expect(svg).not.to.include('경험치 서버 순위');
      expect(svg).not.to.include('현재 보유 경험치 기준');
      expect(svg).not.to.include('오늘 포함');
    }
    for (const timestamp of [NaN, Infinity, undefined])
      expect(() =>
        profileSvg({ ...snapshot(), renderedAt: timestamp }),
      ).to.throw(RangeError);
  });

  it('places gifted XP on the left and server rank on the right, with each label and value side by side', () => {
    const data = snapshot();
    data.giftedXp = 26500;
    data.profile.rank = 12;
    const nodes = [
      ...profileSvg(data).matchAll(
        /<text x="(\d+)" y="(\d+)"([^>]*)>([^<]*)<\/text>/g,
      ),
    ];
    const [giftLabel, giftValue, rankLabel, rankValue] = [
      '선물한 경험치',
      '26,500xp',
      '서버 순위',
      '12위',
    ].map((value) => nodes.find((node) => node[4] === value));
    expect(
      [giftLabel, giftValue, rankLabel, rankValue].map((node) =>
        Number(node[1]),
      ),
    ).to.deep.equal([60, 576, 624, 1139]);
    expect(giftLabel[2]).to.equal(rankLabel[2]);
    expect(Number(giftValue[2]) - Number(giftLabel[2])).to.equal(1);
    expect(Number(rankValue[2]) - Number(rankLabel[2])).to.equal(3);
    expect(giftValue[3]).to.include('text-anchor="end"');
    expect(rankValue[3]).to.include('text-anchor="end"');
  });

  it('reuses the image within a display minute and refreshes its timestamp at the next minute', async () => {
    const images = [];
    service.render = async (svg) => {
      images.push(svg);
      return tinyPng;
    };
    await service.reply(interaction(), now);
    await service.reply(interaction(), now + 1000);
    expect(images).to.have.length(1);
    expect(images[0]).to.include('2026-12-13 12:00 KST');
    await service.reply(interaction(), now + 60000);
    expect(images).to.have.length(2);
    expect(images[1]).to.include('2026-12-13 12:01 KST');
  });

  it('preserves configured tip emoji and explicit line breaks without inserting a rewritten warning', () => {
    const svg = profileSvg({
      ...snapshot(),
      tip: '💬 설정한 첫 줄\n다음 줄은 그대로 표시해요.',
    });
    expect(svg)
      .to.include('>💬 설정한 첫 줄<')
      .and.to.include('>다음 줄은 그대로 표시해요.<');
    expect(svg).not.to.include('도배는 경험치 대신');
  });

  it('registers only the unified command with bounded optional level and period options', () => {
    const commands = xpCommands();
    expect(commands.map((entry) => entry.name)).not.to.include.members([
      '랭크',
      '레벨',
      '게임전적',
    ]);
    const command = commands.find((entry) => entry.name === '프로필');
    expect(command.options).to.have.length(3);
    expect(command.options[0]).to.include({
      name: '대상',
      type: 6,
      required: false,
    });
    expect(command.options[1]).to.include({
      name: '목표레벨',
      min_value: 0,
      required: false,
    });
    expect(command.options[2]).to.include({
      name: '기간',
      min_value: 1,
      max_value: 30,
      required: false,
    });
  });

  it('uses the selected member for identity, avatar, all metrics, tips and buttons without administrator permissions', async () => {
    const selected = {
      userId: otherId,
      displayName: '다른 회원',
      roleIds: [hiddenId, PROFILE_ROLES.female, PROFILE_ROLES.admin],
      avatarUrl: `https://cdn.discordapp.com/avatars/${otherId}/abcdef.png`,
    };
    const reads = [];
    service.discord.member = async (id, options) => {
      reads.push(id);
      expect(options).to.deep.equal({ cached: true });
      return id === otherId ? selected : member;
    };
    service.fetcher = async () =>
      new Response(tinyPng, { headers: { 'content-type': 'image/png' } });
    store.database
      .prepare(
        'UPDATE xp_members SET xp_milli=25000000,messages=9876,voice_ms=125400000 WHERE user_id=?',
      )
      .run(otherId);
    store.database
      .prepare(
        'INSERT INTO xp_daily(guild_id,user_id,day,xp_milli,messages,voice_ms) VALUES(?,?,?,0,432,7200000)',
      )
      .run(guildId, otherId, '2026-12-13');
    store.database
      .prepare('INSERT INTO xp_gift_totals VALUES (?,?,?,123456)')
      .run(guildId, otherId, userId);
    let svg;
    service.render = async (value) => {
      svg = value;
      return tinyPng;
    };
    const reply = await service.reply(
      interaction(30, null, { id: otherId }),
      now,
    );
    expect(reads).to.deep.equal([otherId]);
    expect(svg).to.include('다른 회원').and.include('God').and.include('여자');
    expect(svg)
      .to.include('25,000 XP')
      .and.include('9,876')
      .and.include('34시간 50분')
      .and.include('432')
      .and.include('123,456xp')
      .and.include('꾸준히');
    expect(svg)
      .to.include(tinyPng.toString('base64'))
      .and.not.to.include(member.displayName);
    for (const button of reply.components[0].components)
      expect(parseProfileButton(button.custom_id).userId).to.equal(otherId);
    expect(
      reply.components[0].components.map(({ label }) => label),
    ).to.deep.equal(['상세 게임 전적', '선물 상세 기록']);
  });

  it('backfills retained gift history by sender and recipient once without changing balances or audit', () => {
    const insert = store.database.prepare(
      "INSERT INTO xp_audit (guild_id,actor_id,action,details_json,created_at) VALUES (?,?,'gift',?,?)",
    );
    for (const [guild, sender, recipient, amountXp] of [
      [guildId, userId, otherId, 100],
      [guildId, userId, otherId, 250],
      [guildId, userId, hiddenId, 75],
      [guildId, otherId, userId, 999],
      ['999999999999999999', userId, otherId, 9999],
    ])
      insert.run(
        guild,
        sender,
        JSON.stringify({ userId: recipient, amountXp }),
        now,
      );
    const balances = store.database.prepare('SELECT * FROM xp_members').all();
    const audit = store.database.prepare('SELECT * FROM xp_audit').all();
    store.database.exec('DROP TABLE xp_gift_totals; PRAGMA user_version=18;');
    migrateXpDatabase(store.database);
    expect(store.giftRecords(guildId, userId)).to.deep.equal({
      totalXp: 425,
      page: 1,
      pages: 1,
      recipients: [
        { userId: otherId, amountXp: 350 },
        { userId: hiddenId, amountXp: 75 },
      ],
    });
    migrateXpDatabase(store.database);
    expect(store.giftRecords(guildId, userId).totalXp).to.equal(425);
    expect(
      store.database.prepare('SELECT * FROM xp_members').all(),
    ).to.deep.equal(balances);
    expect(
      store.database.prepare('SELECT * FROM xp_audit').all(),
    ).to.deep.equal(audit);
  });

  it('paginates recipient mentions and XP in matching columns with a grand total across every page', () => {
    const insert = store.database.prepare(
      'INSERT INTO xp_gift_totals VALUES (?,?,?,?)',
    );
    const ids = Array.from({ length: 12 }, (_, index) =>
      String(BigInt(otherId) + BigInt(index)),
    );
    for (const id of ids) insert.run(guildId, userId, id, 100);
    insert.run(guildId, otherId, userId, 999);
    insert.run('999999999999999999', userId, otherId, 9999);
    const before = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    for (const [page, expected] of [
      [1, ids.slice(0, 10)],
      [2, ids.slice(10)],
    ]) {
      const reply = profileGiftsReply(store, guildId, userId, page);
      const embed = reply.embeds[0];
      expect(embed.fields[0]).to.include({
        value: expected.map((id) => `<@${id}>`).join('\n'),
        inline: true,
      });
      expect(embed.fields[1]).to.include({
        value: expected.map(() => '100xp').join('\n'),
        inline: true,
      });
      expect(embed.fields[2].value).to.equal('총 경험치 1,200xp');
      expect(embed.fields[2].name).to.match(/^─+$/);
      expect(reply.allowedMentions).to.deep.equal({ parse: [] });
      expect(JSON.stringify(reply)).not.to.include('액수');
      expect(
        reply.components[0].components[page === 1 ? 0 : 1].disabled,
      ).to.equal(true);
      expect(
        parseProfileButton(
          reply.components[0].components[page === 1 ? 1 : 0].custom_id,
        ),
      ).to.deep.equal({
        action: 'gifts-page',
        userId,
        page: page === 1 ? 2 : 1,
      });
    }
    expect(store.giftRecords(guildId, userId, 999).page).to.equal(2);
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(before);
    expect(
      profileGiftsReply(store, guildId, hiddenId).embeds[0].fields[0].value,
    ).to.equal('총 경험치 0xp');
    expect(
      profileGiftsReply(store, guildId, hiddenId).embeds[0].description,
    ).to.include('아직 선물한 경험치가 없어요.');
  });

  it('refreshes the profile image when sent gift totals change', async () => {
    const images = [];
    service.render = async (svg) => {
      images.push(svg);
      return tinyPng;
    };
    await service.reply(interaction(), now);
    store.database
      .prepare('INSERT INTO xp_gift_totals VALUES (?,?,?,9876543210)')
      .run(guildId, userId, otherId);
    await service.reply(interaction(), now);
    expect(images).to.have.length(2);
    expect(images[1]).to.include('>9,876,543,210xp<');
  });

  it('keeps lifetime games by default but applies explicitly selected 1, 7 and 30-day windows without summary or empty-period fallback', async () => {
    const insert = store.database
      .prepare(`INSERT INTO xp_game_rounds(guild_id,user_id,game,amount_xp,payout_milli,outcome,settings_version,snapshot_json,generation,created_at)
      VALUES(?,?,'slots',?,0,'legacy',0,'{}',1,?)`);
    insert.run(guildId, userId, 100, now - 8 * 86400000);
    insert.run(guildId, userId, 321, now - 2 * 86400000);
    store.database
      .prepare(
        "INSERT INTO xp_game_summary(guild_id,user_id,month,game,round_count,wagered_xp,payout_milli) VALUES(?,?,'2026-10','slots',5,500,600000)",
      )
      .run(guildId, userId);
    const read = store.gameRecords.bind(store),
      totals = [];
    store.gameRecords = (guild, user, period) => {
      const records = read(guild, user, period);
      totals.push(records.total);
      return records;
    };
    const images = [];
    service.render = async (svg) => {
      images.push(svg);
      return tinyPng;
    };
    for (const [days, count, wagered] of [
      [null, 7, 921],
      [7, 1, 321],
      [30, 2, 421],
      [1, 0, 0],
    ]) {
      const reply = await service.reply(interaction(null, days), now);
      expect(totals.at(-1)).to.include({
        roundCount: count,
        wageredXp: wagered,
      });
      expect(images.at(-1)).to.include(
        days === null
          ? XP_KO.profileCard.games
          : XP_KO.gameRecordsPeriodLabel(days),
      );
      expect(
        parseProfileButton(reply.components[0].components[0].custom_id),
      ).to.deep.equal({
        action: days === null ? 'games' : 'period-games',
        userId,
        days: days ?? 7,
      });
    }
    expect(images).to.have.length(4);
  });

  it('rejects unavailable or bot targets without falling back to the invoking member', async () => {
    for (const selected of [null, { userId: otherId, bot: true }]) {
      service.discord.member = async () => selected;
      await service.reply(interaction(null, null, { id: otherId }), now).then(
        () => expect.fail('Invalid selected members must be rejected.'),
        (error) => expect(error.code).to.equal('INVALID_MEMBER'),
      );
    }
    expect(service.images.size).to.equal(0);
  });

  it('uses exclusive actual role order, highest hidden role, and the configured Admin role', () => {
    const outside = { id: '555555555555555555', name: '외부', position: 20 };
    const second = { id: '666666666666666666', name: '두 번째', position: 7 };
    member.roleIds = currentRoles
      .map((entry) => entry.id)
      .concat(outside.id, second.id, PROFILE_ROLES.admin);
    const identity = profileIdentity(
      member,
      currentRoles.concat(outside, second),
    );
    expect(identity.hiddenRoles.map((entry) => entry.id)).to.deep.equal([
      second.id,
      hiddenId,
    ]);
    expect(identity.representative.id).to.equal(second.id);
    expect(identity.admin).to.equal(true);
    expect(
      profileIdentity(member, [...currentRoles].reverse()).hiddenRoles,
    ).to.have.length(1);
    currentRoles[0].position = 19;
    currentRoles[2].position = 3;
    expect(profileIdentity(member, currentRoles).representative.id).to.equal(
      hiddenId,
    );
    expect(() => profileIdentity(member, currentRoles.slice(1)))
      .to.throw()
      .with.property('code', 'PROFILE_ROLES_MISSING');
  });

  it('shows unknown gender for neither or both roles, and accurate single-role gender', () => {
    for (const [ids, expected] of [
      [[], '미확인'],
      [[PROFILE_ROLES.female], '여자'],
      [[PROFILE_ROLES.male], '남자'],
      [[PROFILE_ROLES.female, PROFILE_ROLES.male], '미확인'],
    ])
      expect(
        profileIdentity({ ...member, roleIds: ids }, roles).gender,
      ).to.equal(expected);
  });

  it('derives rarity from live divider positions, excludes divider roles, and reserves God for the configured role', () => {
    member.roleIds = [hiddenId, ...PROFILE_TIER_DIVIDERS];
    for (const [position, tier] of [
      [5, 'common'],
      [7, 'uncommon'],
      [10, 'rare'],
      [13, 'epic'],
      [16, 'legendary'],
    ]) {
      currentRoles[1].position = position;
      const identity = profileIdentity(member, [...currentRoles].reverse());
      expect(identity.tier).to.equal(tier);
      expect(identity.hiddenRoles.map(({ id }) => id)).to.deep.equal([
        hiddenId,
      ]);
    }
    currentRoles[1].name = '도와줘요 관리자님!';
    expect(profileIdentity(member, currentRoles).tier).to.equal('legendary');
    member.roleIds.push(PROFILE_ROLES.admin);
    expect(profileIdentity(member, currentRoles)).to.include({
      tier: 'god',
      admin: true,
    });
    expect(profileIdentity(member, currentRoles).representative.id).to.equal(
      hiddenId,
    );
    member.roleIds = [];
    expect(profileIdentity(member, currentRoles)).to.include({
      tier: 'common',
      representative: null,
    });
    currentRoles.pop();
    expect(() => profileIdentity(member, currentRoles))
      .to.throw()
      .with.property('code', 'PROFILE_TIERS_MISSING');
  });

  it('rejects reversed tier dividers and changes rarity when roles cross a live divider', () => {
    expect(snapshot().tier).to.equal('common');
    currentRoles.find(({ id }) => id === PROFILE_TIER_DIVIDERS[0]).position = 4;
    expect(snapshot().tier).to.equal('uncommon');
    currentRoles.find(({ id }) => id === PROFILE_TIER_DIVIDERS[1]).position = 3;
    expect(() => snapshot())
      .to.throw()
      .with.property('code', 'PROFILE_TIERS_MISSING');
  });

  it('renders the approved tier hierarchy without runtime blur and preserves XP wording', () => {
    for (const [tier, lights] of [
      ['common', 0],
      ['uncommon', 0],
      ['rare', 0],
      ['epic', 0],
      ['legendary', 1],
      ['god', 2],
    ]) {
      const svg = profileSvg({ ...snapshot(), tier });
      expect(svg).to.include(`>${XP_KO.profileCard.tiers[tier]}</text>`);
      expect(svg).to.match(
        new RegExp(
          `font-family="Cinzel" font-size="22"[^>]+>${XP_KO.profileCard.tiers[tier]}</text>`,
        ),
      );
      expect([
        ...svg.matchAll(/data-flare-layer="background"/g),
      ]).to.have.length(lights);
      expect([
        ...svg.matchAll(/data-flare-layer="foreground"/g),
      ]).to.have.length(lights);
      expect(svg)
        .not.to.include('feGaussianBlur')
        .and.not.to.include('도와줘요 관리자님! 전용');
      expect(svg).to.include('>사용한 XP</text>').and.include('0 XP');
      expect(svg).not.to.include('자금').and.not.to.include(' xp');
    }
  });

  it('keeps title and footer ink clear of ornate corners and outer frame edges', async function () {
    this.timeout(15000);
    const svg = profileSvg({ ...snapshot(), tier: 'god' });
    const labels = [
      [/<text[^>]+>Recording\.\.\.<\/text>/, [156, 36, 380, 70]],
      [/<text[^>]+>OFF THE RECORD<\/text>/, [140, 638, 1060, 663]],
    ];
    for (const [pattern, [left, top, right, bottom]] of labels) {
      const label = pattern.exec(svg)[0];
      const png = PNG.sync.read(
        await service.render(
          `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="700">${label}</svg>`,
        ),
      );
      let painted = 0;
      for (let offset = 3; offset < png.data.length; offset += 4) {
        if (png.data[offset] <= 16) continue;
        const pixel = (offset - 3) / 4;
        const x = pixel % png.width;
        const y = Math.floor(pixel / png.width);
        expect(x).to.be.within(left, right);
        expect(y).to.be.within(top, bottom);
        painted++;
      }
      expect(painted).to.be.greaterThan(100);
    }
  });

  it('uses the representative role color without changing tier geometry or mixing cached themes', () => {
    for (const { id: tier } of PROFILE_TIERS) {
      const data = { ...snapshot(), tier };
      const geometry = (svg) => svg.replace(/#[\da-f]{6}/gi, '#color');
      const original = profileSvg(data);
      const rendered = [];
      for (const color of [0xe14c3c, 0x1e92cb, 0x24b89d, 0xe14c3c]) {
        const palette = profilePalette(color);
        const svg = profileSvg({
          ...data,
          representative: { ...data.representative, color },
        });
        expect(svg).to.include(
          `<linearGradient id="bar"><stop stop-color="${palette.accent}"`,
        );
        expect(svg).to.include(
          `fill="${palette.text}" font-size="22" font-weight="700">${data.representative.name}</text>`,
        );
        expect(svg).to.include(
          `fill="${palette.panel}" stroke="${palette.line}"`,
        );
        expect(geometry(svg)).to.equal(geometry(original));
        rendered.push(svg);
      }
      expect(rendered[3]).to.equal(rendered[0]);
    }
  });

  it('keeps tier fallback colors for absent or uncolored representatives', () => {
    for (const { id: tier, color } of PROFILE_TIERS) {
      const data = { ...snapshot(), tier };
      for (const representative of [
        null,
        { ...data.representative, color: 0 },
        { name: data.representative.name },
      ])
        expect(profileSvg({ ...data, representative })).to.include(
          `<linearGradient id="bar"><stop stop-color="${profilePalette(color).accent}"`,
        );
    }
  });

  it('fits readable gender labels below the representative role and to the right of the larger avatar', async function () {
    this.timeout(15000);
    const fills = new Set();
    for (const gender of ['남자', '여자', '미확인']) {
      const svg = profileSvg({ ...snapshot(), gender });
      const group = /<g data-profile-gender="[^"]+">([\s\S]*?)<\/g>/.exec(
        svg,
      )[1];
      const rectangle = /<rect[^>]+\/>/.exec(group)[0];
      const attr = (key) =>
        Number(new RegExp(` ${key}="([^"]+)"`).exec(rectangle)[1]);
      const label = /<text[^>]+>[^<]+<\/text>/.exec(group)[0];
      expect(label).to.include('font-size="19"');
      fills.add(/fill="([^"]+)"/.exec(label)[1]);
      const bytes = await service.render(
        `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="400">${label.replace(/fill="[^"]+"/, 'fill="white"')}</svg>`,
      );
      const png = PNG.sync.read(bytes);
      let left = 900,
        right = -1,
        top = 400,
        bottom = -1;
      for (let y = 0; y < png.height; y++)
        for (let x = 0; x < png.width; x++)
          if (png.data[(y * png.width + x) * 4 + 3] > 16) {
            left = Math.min(left, x);
            right = Math.max(right, x);
            top = Math.min(top, y);
            bottom = Math.max(bottom, y);
          }
      const padding = [
        left - attr('x'),
        attr('x') + attr('width') - 1 - right,
        top - attr('y'),
        attr('y') + attr('height') - 1 - bottom,
      ];
      expect(Math.min(...padding)).to.be.at.least(5);
      const identity =
        /data-profile-identity="" transform="translate\((\d+) (\d+)\)/.exec(
          svg,
        );
      expect(attr('x')).to.equal(Number(identity[1]));
      expect(attr('x') + attr('width')).to.be.lessThan(600);
      const representativeY =
        Number(
          /<text x="0" y="([\d.]+)"[^>]+font-weight="700">일탈의 연금술사<\/text>/.exec(
            svg,
          )[1],
        ) + Number(identity[2]);
      expect(attr('y')).to.be.greaterThan(representativeY);
    }
    expect(fills.size).to.equal(3);
  });

  it('ranks messages and voice separately, excludes departed and other-guild members, and keeps ties', () => {
    store.activate(guildId, '555555555555555555', now, 1);
    const insert = store.database.prepare(
      'INSERT INTO xp_daily(guild_id,user_id,day,xp_milli,messages,voice_ms) VALUES(?,?,?,0,?,?)',
    );
    insert.run(guildId, userId, '2026-12-07', 10, 60000);
    insert.run(guildId, otherId, '2026-12-13', 20, 60000);
    insert.run(guildId, userId, '2026-12-06', 999, 999999);
    insert.run('999999999999999999', otherId, '2026-12-13', 999, 999999);
    insert.run(guildId, '555555555555555555', '2026-12-13', 999, 999999);
    store.database
      .prepare('UPDATE xp_members SET active=0 WHERE user_id=?')
      .run('555555555555555555');
    expect(store.activityRanks(guildId, userId, 7, now)).to.deep.equal({
      messages: 10,
      voiceMs: 60000,
      messageRank: 2,
      voiceRank: 1,
    });
    expect(store.activityRanks(guildId, userId, 1, now)).to.include({
      messages: 0,
      messageRank: 2,
      voiceRank: 2,
    });
    expect(store.activityRanks(guildId, userId, 30, now)).to.include({
      messages: 1009,
      messageRank: 1,
      voiceRank: 1,
    });
    expect(
      store.activityRanks(guildId, '555555555555555555', 7, now),
    ).to.include({ messageRank: null, voiceRank: null });
  });

  it('has readable contrast for bright, dark and uncolored roles against the actual panel and badge', () => {
    const parse = (value) =>
      [1, 3, 5].map((start) => parseInt(value.slice(start, start + 2), 16));
    for (const color of [
      0, 0x010101, 0x000080, 0xffffff, 0xffff00, 0xff0000, 0x8460e5,
    ]) {
      const palette = profilePalette(color);
      expect(contrastRatio(parse(palette.text), [16, 21, 35])).to.be.at.least(
        4.5,
      );
      expect(contrastRatio(parse(palette.text), [27, 37, 56])).to.be.at.least(
        4.5,
      );
      expect(
        contrastRatio(parse(palette.accent), parse(palette.badgeInk)),
      ).to.be.at.least(4.5);
    }
  });

  it('escapes nicknames and role labels, keeps all hidden roles, and renders the approved copy with achieved goals', () => {
    member.displayName = '<script>&"오프레코드';
    member.roleIds.push(PROFILE_ROLES.admin);
    currentRoles[1].name = '<image href="https://invalid.example">';
    const data = snapshot();
    data.level = store.levelTarget(guildId, userId, 0);
    const svg = profileSvg(data);
    expect(svg)
      .to.include('Recording...')
      .and.include('오늘의 일탈, 경험치로 기록 중')
      .and.include('God');
    expect(svg).not.to.include('<script>').and.not.to.include('<image href=');
    expect(svg.replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, ''))
      .to.include('100%')
      .and.not.to.match(/NaN|Infinity/);
    data.hiddenRoles = Array.from({ length: 250 }, (_, index) => ({
      name: `히든${index}`,
      color: 0xffffff,
    }));
    const long = profileSvg(data);
    expect(long).to.include('히든249');
    expect(long).to.include('width="1200" height="700"');
  });

  it('coalesces identical images while invalidating immediately on XP, activity, role color or tier, nickname or Admin changes', async () => {
    let renders = 0;
    service.render = async () => {
      renders += 1;
      return tinyPng;
    };
    const changes = store.database
      .prepare('SELECT total_changes() AS n')
      .get().n;
    const replies = await Promise.all([
      service.reply(interaction(), now),
      service.reply(interaction(), now),
    ]);
    expect(renders).to.equal(1);
    expect(replies[0].files[0]).not.to.have.property('description');
    expect(
      replies[0].components[0].components.map((entry) => entry.label),
    ).to.deep.equal(['상세 게임 전적', '선물 상세 기록']);
    expect(
      store.database.prepare('SELECT total_changes() AS n').get().n,
    ).to.equal(changes);
    for (const change of [
      () =>
        store.database
          .prepare('UPDATE xp_members SET xp_milli=21852000 WHERE user_id=?')
          .run(userId),
      () => store.message(guildId, userId, 'new-message', now),
      () => {
        currentRoles[1].color = 0xff0000;
      },
      () => {
        currentRoles[1].position = 7;
      },
      () => {
        member.displayName = '새 닉네임';
      },
      () => {
        member.roleIds.push(PROFILE_ROLES.admin);
      },
      () => {
        member.roleIds = [];
      },
    ]) {
      change();
      await service.reply(interaction(), now);
    }
    expect(renders).to.equal(8);
    expect(snapshot().level).to.include({ currentLevel: 25, targetLevel: 26 });
    await service.reply(interaction(30, 30), now);
    expect(renders).to.equal(9);
  });

  it('caps profile fractions at two digits, preserves large integer counts and avoids negative zero or premature completion', () => {
    const data = snapshot();
    data.level.progress = 0.999999;
    data.profile.messages = Number.MAX_SAFE_INTEGER;
    data.games.roundCount = Number.MAX_SAFE_INTEGER;
    data.games.profitRate = 0.5014357532746385;
    let svg = profileSvg(data);
    expect(svg).to.include('+0.50%').and.include('99.99%');
    expect(svg).to.include('9,007,199,254,740,991');
    expect(svg).not.to.include('100%');
    for (const [, value] of svg.matchAll(/>([^<>]+)<\/text>/g))
      expect(value).not.to.match(/\d+\.\d{3,}/);
    data.games.profitRate = -0.004;
    svg = profileSvg(data);
    expect(svg).to.include('0.00%').and.not.to.include('-0.00%');
    data.level.completed = true;
    expect(profileSvg(data)).to.include('100%');
  });

  it('shares bounded avatar downloads, embeds the photo and invalidates cards when avatar content changes', async () => {
    const avatarUrl = `https://cdn.discordapp.com/avatars/${userId}/a_abcdef.png?size=128`;
    const changedUrl = avatarUrl.replace('abcdef', '123abc');
    const photo = new PNG({ width: 1, height: 1 });
    photo.data.set([220, 30, 80, 255]);
    const first = PNG.sync.write(photo);
    photo.data.set([30, 80, 220, 255]);
    const second = PNG.sync.write(photo);
    let downloads = 0;
    const renders = [];
    member.avatarUrl = avatarUrl;
    service.fetcher = async (url) => {
      downloads++;
      return new Response(url === avatarUrl ? first : second, {
        headers: { 'content-type': 'image/png' },
      });
    };
    service.render = async (svg) => {
      renders.push(svg);
      return tinyPng;
    };
    await Promise.all([
      service.reply(interaction(), now),
      service.reply(interaction(), now),
    ]);
    expect(downloads).to.equal(1);
    expect(renders).to.have.length(1);
    expect(renders[0])
      .to.include('clip-path="url(#avatar)"')
      .and.include(first.toString('base64'));
    member.avatarUrl = changedUrl;
    await service.reply(interaction(), now);
    expect(downloads).to.equal(2);
    expect(renders).to.have.length(2);
    expect(renders[1]).to.include(second.toString('base64'));
    for (const url of [
      `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/avatars/abcdef.png`,
      'https://cdn.discordapp.com/embed/avatars/0.png',
    ])
      expect(await service.avatar(url)).to.deep.equal(second);
    for (const url of [
      'https://invalid.example/avatars/photo.png',
      avatarUrl.replace('https:', 'http:'),
      avatarUrl.replace('.png', '.svg'),
    ])
      await service.avatar(url).then(
        () => expect.fail('Invalid avatar URL must be rejected.'),
        (error) => expect(error.message).to.equal('Invalid Discord image URL.'),
      );
    const oversized = PNG.sync.write(new PNG({ width: 129, height: 1 }));
    service.fetcher = async () =>
      new Response(oversized, { headers: { 'content-type': 'image/png' } });
    await service.avatar(avatarUrl.replace('abcdef', '456def')).then(
      () => expect.fail('Oversized avatar must be rejected.'),
      (error) => expect(error.message).to.include('invalid dimensions'),
    );
    expect(service.pendingIcons.size).to.equal(0);
  });

  it('renders the landscape avatar without identity or level overlap while retaining download limits', async function () {
    this.timeout(15000);
    const photo = new PNG({ width: 256, height: 256 });
    const color = [99, 66, 222, 255];
    for (let i = 0; i < photo.data.length; i += 4) photo.data.set(color, i);
    const bytes = PNG.sync.write(photo);
    member.avatarUrl = 'https://cdn.discordapp.com/embed/avatars/0.png';
    service.fetcher = async () =>
      new Response(bytes, { headers: { 'content-type': 'image/png' } });
    const reply = await service.reply(interaction(), now);
    const card = PNG.sync.read(reply.files[0].attachment);
    for (const [x, y] of [
      [104, 164],
      [150, 164],
      [104, 210],
    ]) {
      const offset = (y * card.width + x) * 4;
      expect([...card.data.subarray(offset, offset + 4)]).to.deep.equal(color);
    }
    const svg = profileSvg(snapshot(), null, bytes);
    const avatarBounds =
      /<image x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)" clip-path="url\(#avatar\)"/.exec(
        svg,
      );
    const identity =
      /data-profile-identity="" transform="translate\((\d+) (\d+)\)/.exec(svg);
    const level = /<rect x="40" y="(184)"/.exec(svg);
    expect(Number(avatarBounds[3])).to.equal(112);
    expect(Number(avatarBounds[4])).to.equal(112);
    expect(Number(avatarBounds[1]) + Number(avatarBounds[3])).to.be.lessThan(
      Number(identity[1]),
    );
    expect(
      Number(avatarBounds[2]) + Number(avatarBounds[4]) + 16,
    ).to.be.lessThan(Number(level[1]) + 60);
    const headerY = Number(/<path d="M40 (\d+)H1160"/.exec(svg)[1]);
    const avatarTop = Number(avatarBounds[2]) + 16;
    const avatarBottom = avatarTop + Number(avatarBounds[4]);
    const levelTop = Number(level[1]) + 60;
    expect(avatarTop - headerY).to.equal(levelTop - avatarBottom);
    const gender =
      /<g data-profile-gender="[^"]+"><rect x="[^"]+" y="(\d+)" width="[^"]+" height="(\d+)"/.exec(
        svg,
      );
    expect(levelTop - (Number(gender[1]) + Number(gender[2]) + 16)).to.equal(
      Number(identity[2]) + 16 - headerY,
    );
    const midpoint = Number(/<path d="M(\d+) 92L\1 208"/.exec(svg)[1]);
    const panel = /<rect x="(\d+)" y="184" width="(\d+)"/.exec(svg);
    expect(midpoint - Number(panel[1])).to.equal(
      Number(panel[1]) + Number(panel[2]) - midpoint,
    );
    for (const load of [
      () =>
        service.avatar(
          `https://cdn.discordapp.com/avatars/${userId}/abcdef.png`,
        ),
      () => service.icon(iconUrl),
    ])
      await load().then(
        () =>
          expect.fail('Non-default images must retain the 128-pixel limit.'),
        (error) => expect(error.message).to.include('invalid dimensions'),
      );
  });

  it('renders distinct mathematical styled letters and symbols instead of repeated missing-glyph boxes', async function () {
    this.timeout(15000);
    const results = [];
    for (const glyph of ['𝓐', '𝓑', '𝕬', '𝕭', '🜁', '🜃']) {
      const bytes = await service.render(
        `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="200" font-family="Noto Sans KR, Noto Sans Math, Noto Sans Symbols, Noto Sans Symbols 2"><text x="20" y="100" font-size="70" fill="white">${glyph}</text></svg>`,
      );
      const image = PNG.sync.read(bytes);
      let painted = 0;
      for (let index = 3; index < image.data.length; index += 4)
        if (image.data[index]) painted++;
      expect(painted).to.be.greaterThan(100);
      results.push(bytes.toString('base64'));
    }
    expect(new Set(results).size).to.equal(results.length);
  });

  it('renders the actual missing decorative characters with their script fonts instead of missing-glyph boxes', async function () {
    this.timeout(15000);
    const family = /font-family="([^"]+)"/.exec(profileSvg(snapshot()))[1];
    const glyphSvg = (font, character) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="200" font-family="${font}"><text x="30" y="100" font-size="70">${character}</text></svg>`;
    const missing = await service.render(glyphSvg(family, '\u{10ffff}'));
    for (const [font, characters] of [
      ['Noto Sans', '⸝₊˗ˏ˖'],
      ['Noto Serif Tibetan', '༞༼༽'],
      ['Noto Sans Egyptian Hieroglyphs', '𓂃'],
      ['Noto Sans Sinhala', 'ෆ'],
      ['Noto Sans Arabic', '࣪'],
      ['Noto Sans Canadian Aboriginal', 'ᐟ'],
    ])
      for (const character of characters) {
        const actual = await service.render(glyphSvg(family, character));
        const expected = await service.render(glyphSvg(font, character));
        expect(
          PNG.sync
            .read(actual)
            .data.some((value, index) => index % 4 === 3 && value > 0),
          `Visible glyph for ${character}`,
        ).to.equal(true);
        expect(actual.equals(expected), `Fallback for ${character}`).to.equal(
          true,
        );
        expect(
          actual.equals(missing),
          `Missing glyph for ${character}`,
        ).to.equal(false);
      }
  });

  it('renders every decorative and styled character in the reported Christmas role without missing-glyph boxes', async function () {
    this.timeout(15000);
    const name = 'ꔛ 𝑴𝒆𝒓𝒓𝒚 𝑵𝒂𝒖𝒈𝒉𝒕𝒚 𝑪𝒉𝒓𝒊𝒔𝒕𝒎𝒂𝒔 .ᐟ';
    const data = snapshot();
    data.representative.name = name;
    const svg = profileSvg(data);
    const family = /font-family="([^"]+)"/.exec(svg)[1];
    const glyphSvg = (font, character) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120" font-family="${font}"><text x="30" y="90" font-size="70" font-weight="700">${character}</text></svg>`;
    const missing = await service.render(glyphSvg(family, '\u{10ffff}'));
    for (const [font, characters] of [
      ['Noto Sans Vai', 'ꔛ'],
      ['Noto Sans Math', '𝑴𝒆𝒓𝒚𝑵𝒂𝒖𝒈𝒉𝒕𝑪𝒊𝒔𝒎'],
      ['Noto Sans Canadian Aboriginal', 'ᐟ'],
    ])
      for (const character of characters) {
        const actual = await service.render(glyphSvg(family, character));
        const expected = await service.render(glyphSvg(font, character));
        expect(
          actual.equals(missing),
          `Missing glyph for ${character}`,
        ).to.equal(false);
        expect(actual.equals(expected), `Fallback for ${character}`).to.equal(
          true,
        );
      }
    const image = PNG.sync.read(await service.render(svg));
    expect(image.width).to.equal(1200);
    expect(image.height).to.equal(700);
  });

  it('evicts expired and excess cards and rejects invalid target levels and period bounds', async () => {
    let clock = now,
      renders = 0;
    service.clock = () => clock;
    service.render = async () => {
      renders += 1;
      return tinyPng;
    };
    for (let index = 0; index < 20; index += 1) {
      member.displayName = `회원${index}`;
      await service.reply(interaction(), now);
    }
    expect(service.images.size).to.equal(16);
    clock += 30001;
    await service.reply(interaction(), now);
    expect(renders).to.equal(21);
    for (const [target, days, code] of [
      [-1, 7, 'INVALID_LEVEL_TARGET'],
      [null, 0, 'INVALID_PROFILE_PERIOD'],
      [null, 31, 'INVALID_PROFILE_PERIOD'],
    ]) {
      let error;
      try {
        await service.reply(interaction(target, days), now);
      } catch (caught) {
        error = caught;
      }
      expect(error?.code).to.equal(code);
    }
  });

  it('deduplicates immutable icon downloads, validates PNGs, caches explicit logged failures briefly and rejects foreign URLs', async () => {
    let calls = 0,
      clock = now;
    const warnings = [];
    service.clock = () => clock;
    service.onWarning = (error) => warnings.push(error.message);
    service.fetcher = async () => {
      calls += 1;
      return new Response(tinyPng, {
        headers: { 'content-type': 'image/png' },
      });
    };
    const icons = await Promise.all([
      service.icon(iconUrl),
      service.icon(iconUrl),
    ]);
    expect(calls).to.equal(1);
    expect(icons[0]).to.deep.equal(tinyPng);
    await service.icon(iconUrl);
    expect(calls).to.equal(1);
    service.fetcher = async () => {
      calls += 1;
      return new Response('bad', { status: 503 });
    };
    const changed = iconUrl.replace('abcdef', '123abc');
    expect(await service.icon(changed)).to.equal(null);
    expect(await service.icon(changed)).to.equal(null);
    expect(warnings).to.have.length(1);
    clock += 30001;
    await service.icon(changed);
    expect(warnings).to.have.length(2);
    let caught;
    try {
      await service.icon('https://invalid.example/role.png');
    } catch (error) {
      caught = error;
    }
    expect(caught.message).to.include('Invalid Discord');
    expect(service.pendingIcons.size).to.equal(0);
  });

  it('renders a real Korean PNG on a bounded worker and rejects excess queued work', async function () {
    this.timeout(15000);
    const reply = await service.reply(interaction(), now);
    const image = PNG.sync.read(reply.files[0].attachment);
    expect(image.width).to.equal(1200);
    expect(image.height).to.equal(700);
    const pending = Array.from({ length: 4 }, () =>
      service.render(profileSvg(snapshot())),
    );
    let caught;
    try {
      await service.render(profileSvg(snapshot()));
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).to.equal('PROFILE_BUSY');
    await Promise.all(pending);
    expect(service.jobs.size).to.equal(0);
  });

  it('keeps the 600:350 target ratio and every configured tip line for empty and crowded profiles', async function () {
    this.timeout(15000);
    for (const crowded of [false, true]) {
      const data = snapshot();
      data.displayName = crowded ? '아주긴닉네임'.repeat(6) : '회원';
      data.representative = crowded
        ? { name: '아주긴대표역할'.repeat(14), unicodeEmoji: '✨' }
        : null;
      data.hiddenRoles = crowded
        ? Array.from({ length: 250 }, (_, index) => ({ name: `히든${index}` }))
        : [];
      data.tip = crowded
        ? `${'🎧 설정한 안내 문장을 유지해요. '.repeat(30)}\n\n💬 마지막 안내 줄`
        : '';
      const svg = profileSvg(data);
      const png = PNG.sync.read(await service.render(svg));
      expect([png.width, png.height]).to.deep.equal([1200, 700]);
      expect(png.width * 350).to.equal(png.height * 600);
      if (crowded) {
        expect(svg).to.include('히든249').and.include('💬 마지막 안내 줄');
        const content = [...svg.matchAll(/>([^<>]*)<\/text>/g)]
          .map(([, value]) => value)
          .join('');
        expect(content)
          .to.include(data.displayName)
          .and.include(data.representative.name)
          .and.include(data.tip.replaceAll('\n', ''));
        const regions = [
          ...svg.matchAll(
            /<g data-profile-(?:identity|hidden-roles|tips)="".*?<\/g>/g,
          ),
        ];
        expect(regions).to.have.length(3);
        for (const [region] of regions) expect(region).not.to.include('scale(');
      } else {
        expect(svg).to.include(XP_KO.profileCard.noHiddenRole);
        expect(svg).not.to.include('data-profile-tips');
      }
    }
  });

  it('flows fourteen whole mixed-length roles without shrinking the nickname, representative or list region', () => {
    const data = snapshot();
    data.displayName = '이'.repeat(13);
    data.hiddenRoles = [3, 4, 6, 4, 4, 15, 17, 27, 12, 18, 25, 8, 12, 8].map(
      (length, index) => ({
        name: String.fromCodePoint(0xac00 + index).repeat(length),
      }),
    );
    data.representative = data.hiddenRoles[0];
    const svg = profileSvg(data);
    const group = /<g data-profile-hidden-roles=""[^>]*>([\s\S]*?)<\/g>/.exec(
      svg,
    )[1];
    const labels = group.replace(/<[^>]+>/g, '');
    for (const role of data.hiddenRoles) expect(labels).to.include(role.name);
    expect(labels).not.to.include('…');
    const names = [...group.matchAll(/>· ([^<]+)<\/text>/g)].map(
      ([, name]) => name,
    );
    expect(names).to.deep.equal(data.hiddenRoles.map(({ name }) => name));
    const baselines = [...group.matchAll(/<text x="0" y="([\d.]+)"/g)].map(
      ([, y]) => Number(y),
    );
    expect(Math.max(...baselines) - Math.min(...baselines)).to.be.at.least(90);
    expect(Math.max(...baselines)).to.be.lessThan(120);
    const identity = /<g data-profile-identity=""[^>]*>([\s\S]*?)<\/g>/.exec(
      svg,
    )[1];
    expect(identity).to.include(
      `font-size="22" font-weight="700">${data.representative.name}</text>`,
    );
    expect(identity).not.to.include('scale(');
  });

  it('keeps fixed horizontal gaps when wrapped rows contain different numbers of roles', () => {
    const data = snapshot();
    data.hiddenRoles = [
      '가',
      '나',
      '다',
      '장'.repeat(26),
      '라',
      '마',
      '문'.repeat(25),
    ].map((name) => ({ name }));
    const svg = profileSvg(data);
    const group = /<g data-profile-hidden-roles=""[^>]*>([\s\S]*?)<\/g>/.exec(
      svg,
    )[1];
    const labels = [
      ...group.matchAll(
        /<text x="([\d.]+)" y="([\d.]+)"[^>]*>· ([^<]+)<\/text>/g,
      ),
    ];
    expect(labels).to.have.length(7);
    expect(labels[0][2]).to.equal(labels[2][2]);
    expect(labels[4][2]).to.equal(labels[5][2]).and.not.to.equal(labels[0][2]);
    expect(Number(labels[0][1])).to.equal(0);
    expect(Number(labels[4][1])).to.equal(0);
    expect(Number(labels[1][1]) - Number(labels[0][1])).to.be.closeTo(
      Number(labels[5][1]) - Number(labels[4][1]),
      0.001,
    );
    expect(Number(labels[2][1]) - Number(labels[1][1])).to.be.closeTo(
      Number(labels[1][1]) - Number(labels[0][1]),
      0.001,
    );
  });

  it('renders whole styled-letter names in each role color within the role column', async function () {
    this.timeout(15000);
    const data = snapshot();
    const characters = [...'𝒂𝒃𝒄𝒅𝒆𝒇𝒈𝒉𝒊𝒋𝒌𝒍𝒎𝒏'];
    data.hiddenRoles = [3, 4, 6, 4, 4, 15, 17, 27, 12, 18, 25, 8, 12, 8].map(
      (length, index) => ({
        name: characters[index].repeat(length),
        color: [0xe14c3c, 0x24b89d, 0x1e92cb, 0][index % 4],
      }),
    );
    const svg = profileSvg(data);
    const group = /<g data-profile-hidden-roles=""[^>]*>([\s\S]*?)<\/g>/.exec(
      svg,
    )[1];
    const labels = [
      ...group.matchAll(
        /<text x="[\d.]+" y="[\d.]+" fill="([^"]+)" font-size="[\d.]+" font-weight="500">· ([^<]+)<\/text>/g,
      ),
    ];
    expect(labels).to.have.length(data.hiddenRoles.length);
    for (const [index, role] of data.hiddenRoles.entries()) {
      expect(labels[index][2]).to.equal(role.name);
      expect(labels[index][1]).to.equal(
        role.color ? profilePalette(role.color).text : '#f3f5ff',
      );
    }
    const family = /font-family="([^"]+)"/.exec(svg)[1];
    const png = PNG.sync.read(
      await service.render(
        `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="150" font-family="${family}"><g transform="translate(8 8)">${group}</g></svg>`,
      ),
    );
    let right = -1;
    let bottom = -1;
    for (let offset = 3; offset < png.data.length; offset += 4)
      if (png.data[offset] > 16) {
        right = Math.max(right, ((offset - 3) / 4) % png.width);
        bottom = Math.max(bottom, Math.floor((offset - 3) / 4 / png.width));
      }
    expect(right).to.be.within(508, 540);
    expect(bottom).to.be.at.most(128);
  });

  it('shrinks only an individually over-wide role and keeps its representative name on one line', () => {
    const data = snapshot();
    const long = { name: '긴'.repeat(100), color: 0xe14c3c };
    data.hiddenRoles = [long, { name: '짧은 역할', color: 0x55adf5 }];
    data.representative = long;
    const svg = profileSvg(data);
    const group = /<g data-profile-hidden-roles=""[^>]*>([\s\S]*?)<\/g>/.exec(
      svg,
    )[1];
    const labels = [
      ...group.matchAll(
        /<text[^>]+font-size="([\d.]+)"[^>]*>· ([^<]+)<\/text>/g,
      ),
    ];
    expect(labels).to.have.length(2);
    expect(labels.map(([, , name]) => name)).to.deep.equal(
      data.hiddenRoles.map(({ name }) => name),
    );
    expect(Number(labels[0][1])).to.be.lessThan(Number(labels[1][1]));
    expect(Number(labels[1][1])).to.equal(20);
    const identity = /<g data-profile-identity=""[^>]*>([\s\S]*?)<\/g>/.exec(
      svg,
    )[1];
    expect(identity).to.include(`>${long.name}</text>`);
  });

  it('bounds worker pixel allocations using both root dimensions rather than the old portrait width', async () => {
    for (const dimensions of [
      'width="10000" height="1000"',
      'stroke-width="1" width="10000" height="1000"',
      'width="0" height="700"',
      'width="1040" height="0"',
      'width="1040" height="no"',
    ]) {
      await service.render(`<svg ${dimensions}></svg>`).then(
        () =>
          expect.fail('Invalid or oversized images must not reach the worker.'),
        (error) =>
          expect(error.message).to.equal('Invalid profile image dimensions.'),
      );
    }
    expect(service.worker).to.equal(null);
    expect(service.jobs.size).to.equal(0);
  });

  it('sends button results as separate public replies without editing the original card, with current data and the selected period', async () => {
    const economy = new XpEconomy(store, {
      guildId,
      discord: {
        member: async (id) => ({
          userId: id,
          bot: false,
          joinedAt: 1,
          roleIds: [],
        }),
      },
    });
    try {
      for (const action of ['games', 'gifts', 'ranking', 'stats']) {
        let response;
        const button = {
          guildId,
          user: { id: otherId },
          customId: `xp:profile:${action}:${userId}:30`,
          isButton: () => true,
          isChatInputCommand: () => false,
          deferReply: async (options) => {
            expect(options).to.equal(undefined);
          },
          editReply: async (value) => {
            response = value;
          },
          deferUpdate: () => {
            throw new Error('Must not edit the original profile');
          },
        };
        await handleXpInteraction(
          button,
          store,
          { guildId, active: true, checkpoint() {} },
          () => false,
          economy,
        );
        const expected =
          action === 'games'
            ? gameRecordsReply(store.gameRecords(guildId, userId), userId)
            : action === 'gifts'
              ? profileGiftsReply(store, guildId, userId, 30)
              : action === 'ranking'
                ? xpRankingReply(store, guildId, otherId, 'xp', now)
                : xpReply(
                    store,
                    {
                      guildId,
                      user: button.user,
                      commandName: '통계',
                      options: {
                        getInteger: () => 30,
                        getUser: () => null,
                        getBoolean: () => false,
                      },
                    },
                    now,
                  );
        expect(response).to.deep.equal(expected);
      }
    } finally {
      await economy.close();
    }
  });

  it('updates the same gift details message on next and previous, including legacy buttons and an emptied history', async () => {
    const insert = store.database.prepare(
      'INSERT INTO xp_gift_totals VALUES (?,?,?,100)',
    );
    for (let index = 0; index < 12; index += 1)
      insert.run(guildId, userId, String(BigInt(otherId) + BigInt(index)));
    const economy = {
      trusted: async (id) => expect(id).to.equal(otherId),
    };
    const tracker = { guildId, active: true, checkpoint() {} };
    let updates = 0;
    for (const legacy of [false, true]) {
      const message = {
        id: '555555555555555555',
        ...profileGiftsReply(store, guildId, userId),
      };
      for (const page of [2, 1]) {
        const button = {
          guildId,
          user: { id: otherId },
          message,
          customId: `xp:profile:${legacy ? 'gifts' : 'gifts-page'}:${userId}:${page}`,
          isButton: () => true,
          isChatInputCommand: () => false,
          deferUpdate: async () => {
            button.deferred = true;
            updates += 1;
          },
          deferReply: async () =>
            expect.fail('Pagination must not create a reply.'),
          followUp: async () =>
            expect.fail('Pagination must not send a new message.'),
          editReply: async (response) => {
            Object.assign(message, response);
            return message;
          },
        };
        await handleXpInteraction(button, store, tracker, () => false, economy);
        expect(message.id).to.equal('555555555555555555');
        expect(message.embeds).to.deep.equal(
          profileGiftsReply(store, guildId, userId, page).embeds,
        );
        expect(
          message.components[0].components[page === 1 ? 0 : 1].disabled,
        ).to.equal(true);
      }
    }
    store.database
      .prepare('DELETE FROM xp_gift_totals WHERE guild_id=? AND sender_id=?')
      .run(guildId, userId);
    let response;
    await handleXpInteraction(
      {
        guildId,
        user: { id: otherId },
        customId: `xp:profile:gifts-page:${userId}:2`,
        isButton: () => true,
        isChatInputCommand: () => false,
        deferUpdate: async () => {
          updates += 1;
        },
        deferReply: async () =>
          expect.fail('Empty history must update the original message.'),
        editReply: async (value) => {
          response = value;
        },
      },
      store,
      tracker,
      () => false,
      economy,
    );
    expect(updates).to.equal(5);
    expect(response.components).to.deep.equal([]);
    expect(response.embeds[0].description).to.include(XP_KO.profileGiftsEmpty);
    expect(response.embeds[0].fields.at(-1).value).to.equal('총 경험치 0xp');
  });

  it('keeps the shared gift embed unchanged when pagination fails or tracking is unavailable', async () => {
    for (const scenario of [
      {
        page: 0,
        active: true,
        expected: XP_KO.errors.INVALID_PROFILE_COMPONENT,
      },
      { page: 2, active: false, expected: XP_KO.trackingUnavailable },
      {
        page: 2,
        active: true,
        denied: true,
        expected: XP_KO.errors.INVALID_MEMBER,
      },
    ]) {
      const original = profileGiftsReply(store, guildId, userId);
      const message = structuredClone(original);
      const replies = [];
      const button = {
        guildId,
        user: { id: otherId },
        message,
        customId: `xp:profile:gifts-page:${userId}:${scenario.page}`,
        isButton: () => true,
        isChatInputCommand: () => false,
        deferUpdate: async () => {
          button.deferred = true;
        },
        deferReply: async () =>
          expect.fail('Pagination must acknowledge an update.'),
        editReply: async () =>
          expect.fail('Failures must not overwrite the shared embed.'),
        followUp: async (response) => {
          replies.push(response);
          return { ephemeral: true };
        },
      };
      await handleXpInteraction(
        button,
        store,
        { guildId, active: scenario.active, checkpoint() {} },
        () => false,
        {
          trusted: async () => {
            if (scenario.denied) throw new XpError('INVALID_MEMBER');
          },
        },
      );
      expect(message).to.deep.equal(original);
      expect(replies).to.deep.equal([
        {
          content: scenario.expected,
          flags: MessageFlags.Ephemeral,
        },
      ]);
    }
  });

  it('shows selected-member period details in a new public message while preserving legacy lifetime buttons', async () => {
    const economy = new XpEconomy(store, {
      guildId,
      clock: () => now,
      discord: {
        member: async (id) => ({
          userId: id,
          bot: false,
          joinedAt: 1,
          roleIds: [],
        }),
      },
    });
    const insert = store.database
      .prepare(`INSERT INTO xp_game_rounds(guild_id,user_id,game,amount_xp,payout_milli,outcome,settings_version,snapshot_json,generation,created_at)
      VALUES(?,?,'slots',100,200000,'legacy',0,'{}',1,?)`);
    insert.run(guildId, otherId, now - 8 * 86400000);
    insert.run(guildId, otherId, now);
    try {
      for (const action of ['period-games', 'games']) {
        let reply;
        await handleXpInteraction(
          {
            guildId,
            user: { id: userId },
            customId: `xp:profile:${action}:${otherId}:7`,
            isButton: () => true,
            isChatInputCommand: () => false,
            deferReply: async (options) => expect(options).to.equal(undefined),
            editReply: async (response) => {
              reply = response;
            },
            deferUpdate: () => {
              throw new Error('Must not edit the original card.');
            },
          },
          store,
          { guildId, active: true, checkpoint() {} },
          () => false,
          economy,
        );
        const days = action === 'period-games' ? 7 : null;
        expect(reply).to.deep.equal(
          gameRecordsReply(
            store.gameRecords(
              guildId,
              otherId,
              days === null ? null : { days, timestamp: now },
            ),
            otherId,
            days,
          ),
        );
        expect(reply.embeds[0].fields[0].name).to.equal(
          days === null
            ? XP_KO.gameRecordsTotalLabel
            : XP_KO.gameRecordsPeriodLabel(days),
        );
        expect(reply.embeds[0].fields[0].value).to.include(
          days === null ? '2회' : '1회',
        );
      }
    } finally {
      await economy.close();
    }
  });

  it('rejects malformed profile buttons and cross-guild interactions instead of exposing records', async () => {
    for (const customId of [
      `xp:profile:games:${userId}:31`,
      `xp:profile:games:invalid:7`,
      `xp:profile:delete:${userId}:7`,
      `xp:profile:gifts:${userId}:0`,
      `xp:profile:gifts:${userId}:1.5`,
      `xp:profile:gifts:${userId}:1000000000`,
    ])
      expect(() => parseProfileButton(customId))
        .to.throw()
        .with.property('code', 'INVALID_PROFILE_COMPONENT');
    let response;
    await handleXpInteraction(
      {
        guildId: '999999999999999999',
        user: { id: userId },
        customId: `xp:profile:games:${userId}:7`,
        isButton: () => true,
        isChatInputCommand: () => false,
        deferReply: async () => {},
        editReply: async (value) => {
          response = value;
        },
      },
      store,
      { guildId, active: true },
    );
    expect(response).to.equal(XP_KO.trackingUnavailable);
  });

  it('reads current role colors and icons directly from Gateway cache without REST requests', () => {
    let requested = 0;
    const guild = {
      available: true,
      roles: {
        cache: new Map(
          currentRoles.map((role) => [
            role.id,
            { ...role, iconURL: () => iconUrl },
          ]),
        ),
        fetch: () => {
          requested += 1;
        },
      },
    };
    const discord = createXpDiscord(
      { isReady: () => true, guilds: { cache: new Map([[guildId, guild]]) } },
      guildId,
    );
    expect(discord.profileRoles()[1]).to.include({ color: 0x8460e5, iconUrl });
    guild.roles.cache.get(hiddenId).color = 0xffffff;
    expect(discord.profileRoles()[1].color).to.equal(0xffffff);
    expect(requested).to.equal(0);
  });

  it('follows all dashboard tip templates and criteria, preserving emoji, newlines and configured reduction', () => {
    const tips = () => profileLevelTip(store, guildId, userId, now);
    expect(tips())
      .to.include('음성 채널')
      .and.to.include('🎧')
      .and.to.include('💬');
    const insert = store.database.prepare(
      `INSERT INTO xp_game_rounds(guild_id,user_id,game,amount_xp,payout_milli,outcome,settings_version,snapshot_json,generation,created_at)
       VALUES(?,?,'slots',100,0,'legacy',0,'{}',1,?)`,
    );
    for (let index = 0; index < 10; index += 1)
      insert.run(guildId, userId, now);
    expect(tips())
      .to.include('카지노 출석률')
      .and.to.include('음성 채널')
      .and.to.include('키보드');
    store.database
      .prepare('UPDATE xp_game_rounds SET created_at=?')
      .run(now - 86400000);
    expect(tips()).to.include('음성 채널');
    store.database
      .prepare(
        'INSERT INTO xp_daily(guild_id,user_id,day,xp_milli,messages,voice_ms) VALUES(?,?,?,0,0,3600001)',
      )
      .run(guildId, userId, '2026-12-13');
    expect(tips()).to.include('키보드').and.not.to.include('음성 채널');
    store.database.prepare('UPDATE xp_daily SET messages=51').run();
    expect(tips()).to.include('꾸준히');
    store.database.prepare('UPDATE xp_daily SET messages=0,voice_ms=0').run();
    store.updateSettings(
      guildId,
      'activity',
      {
        voiceMuteReductionPercent: 75,
        levelTips: {
          voiceText: '🎧 첫 줄\n음소거 감소 {감소율}%',
          chatText: '💬 채팅 팁',
        },
      },
      0,
      { userId: XP_OWNER_ID, roleIds: [] },
      now,
    );
    expect(tips()).to.equal('🎧 첫 줄\n음소거 감소 75%\n💬 채팅 팁');
  });

  it('combines archived lifetime games with current rounds while activity remains lifetime and period ranks exclude archived days', async () => {
    store.database
      .prepare(
        'INSERT INTO xp_game_summary(guild_id,user_id,month,game,round_count,wagered_xp,payout_milli) VALUES(?,?,?, ?,5,500,600000)',
      )
      .run(guildId, userId, '2026-10', 'slots');
    store.database
      .prepare(
        `INSERT INTO xp_game_rounds(guild_id,user_id,game,amount_xp,payout_milli,outcome,settings_version,snapshot_json,generation,created_at)
       VALUES(?,?,'slots',100,0,'legacy',0,'{}',1,?)`,
      )
      .run(guildId, userId, now);
    store.database
      .prepare(
        'INSERT INTO xp_activity_summary(guild_id,user_id,month,xp_milli,messages,voice_ms) VALUES(?,?,?,100000,90,3600000)',
      )
      .run(guildId, userId, '2026-10');
    store.database
      .prepare(
        'INSERT INTO xp_daily(guild_id,user_id,day,xp_milli,messages,voice_ms) VALUES(?,?,?,10000,10,60000)',
      )
      .run(guildId, userId, '2026-12-13');
    store.database
      .prepare(
        'UPDATE xp_members SET messages=100,voice_ms=3660000 WHERE user_id=?',
      )
      .run(userId);
    let svg;
    service.render = async (value) => {
      svg = value;
      return tinyPng;
    };
    await service.reply(interaction(), now);
    expect(svg).to.include('100').and.to.include('1시간 1분');
    expect(store.gameRecords(guildId, userId).total).to.include({
      roundCount: 6,
      netXp: 0,
    });
    expect(store.activityRanks(guildId, userId, 7, now)).to.include({
      messages: 10,
      voiceMs: 60000,
    });
    expect(store.stats(guildId, userId, null, now)).to.include({
      messages: 100,
      voiceMs: 3660000,
    });
    currentRoles[1].unicodeEmoji = '✨';
    const unicode = profileSvg(snapshot());
    expect(unicode).to.include('font-family="Noto Emoji"').and.to.include('✨');
    expect(profileSvg(snapshot(), tinyPng))
      .to.include('data:image/png;base64')
      .and.not.to.include('font-family="Noto Emoji"');
  });

  it('routes /프로필 through the public handler after checkpointing without legacy embeds', async () => {
    let checkpoints = 0,
      reply;
    service.render = async () => tinyPng;
    const command = {
      ...interaction(),
      commandName: XP_KO.profileCommand,
      isChatInputCommand: () => true,
      isButton: () => false,
      deferReply: async (options) => {
        expect(options).to.equal(undefined);
      },
      editReply: async (response) => {
        reply = response;
      },
    };
    await handleXpInteraction(
      command,
      store,
      {
        guildId,
        active: true,
        checkpoint() {
          checkpoints += 1;
        },
      },
      () => false,
      null,
      () => ({}),
      service,
    );
    expect(checkpoints).to.equal(1);
    expect(reply.files[0].name).to.equal('recording.png');
    expect(reply).not.to.have.property('embeds');
  });

  it('reports a renderer failure and successfully handles the next valid card', async () => {
    let error;
    try {
      await service.render('<svg width="900" height="1496">');
    } catch (caught) {
      error = caught;
    }
    expect(error).to.be.instanceOf(Error);
    expect(service.jobs.size).to.equal(0);
    const reply = await service.reply(interaction(), now);
    expect(PNG.sync.read(reply.files[0].attachment).width).to.equal(1200);
  });

  it('rejects active and queued renders during shutdown and waits until the child exits', async () => {
    const pending = Array.from({ length: 4 }, () =>
      service.render(profileSvg(snapshot())),
    );
    const child = service.worker;
    const results = Promise.allSettled(pending);
    await service.close();
    expect(
      (await results).every((result) => result.status === 'rejected'),
    ).to.equal(true);
    expect(child.exitCode !== null || child.signalCode !== null).to.equal(true);
    expect(service.jobs.size).to.equal(0);
  });
});
