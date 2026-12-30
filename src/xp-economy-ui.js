import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  escapeMarkdown,
} from 'discord.js';
import { randomBytes } from 'node:crypto';
import { XP_KO } from './xp-locale-ko.js';
import { compactXpEmbed, gameRecordFields } from './xp-embed.js';
import { XpError } from './xp-errors.js';
import { levelProgress } from './xp.js';
import { CASINO_BAN_ROLE_ID, XP_GAMES, XP_PVP_GAMES } from './xp-games.js';
import { gameReplyAsync, slotOddsReply, wheelOddsReply } from './xp-game-ui.js';
import { pvpSelectionReply, pvpMessage, pvpMessageFiles } from './xp-pvp-ui.js';
import { readXpDashboardUrl } from './xp-api-config.js';

const mentions = { parse: [], repliedUser: false };
const integerAmountOption = (option) =>
  option
    .setName(XP_KO.amountOption)
    .setDescription(XP_KO.amountDescription)
    .setMinValue(1)
    .setMaxValue(1000000000)
    .setRequired(true);
const amountOption = (option) =>
  option
    .setName(XP_KO.amountOption)
    .setDescription(XP_KO.allInAmountDescription)
    .setMinLength(1)
    .setMaxLength(32)
    .setRequired(true);
// Read the untyped value while cached integer commands propagate.
const readAmount = (options) =>
  options.get?.(XP_KO.amountOption)?.value ??
  options.get?.('금액')?.value ??
  options.getInteger(XP_KO.amountOption) ??
  options.getInteger('금액');
const targetOption = (option) =>
  option
    .setName(XP_KO.memberOption)
    .setDescription(XP_KO.profileMemberDescription)
    .setRequired(true);
const button = (id, label, style = ButtonStyle.Secondary, disabled = false) =>
  new ButtonBuilder()
    .setCustomId(id)
    .setLabel(label)
    .setStyle(style)
    .setDisabled(disabled);
const row = (...buttons) =>
  new ActionRowBuilder().addComponents(buttons).toJSON();
const dashboardButton = (shop = false) =>
  new ButtonBuilder()
    .setStyle(ButtonStyle.Link)
    .setLabel(shop ? XP_KO.webShopButton : XP_KO.dashboardButton)
    .setURL(
      shop
        ? new URL('#/shop', readXpDashboardUrl()).href
        : readXpDashboardUrl(),
    );
const payload = (content, components = [], embeds = []) => ({
  content,
  components,
  embeds,
  allowedMentions: mentions,
});

export function gameRecordsReply(records, userId, days = null) {
  const embed = new EmbedBuilder()
    .setTitle(XP_KO.gameRecordsCommand)
    .setDescription(`<@${userId}>`)
    .setColor(0x24805a)
    .addFields(
      gameRecordFields(
        records,
        days === null
          ? XP_KO.gameRecordsTotalLabel
          : XP_KO.gameRecordsPeriodLabel(days),
      ),
    )
    .setFooter({
      text: days === null ? XP_KO.gameRecordsHelp : XP_KO.gameRecordsPeriodHelp,
    });
  return payload('', [], [embed.toJSON()]);
}
const cut = (text, max) => {
  const value = text.slice(0, max);
  // Discord builders count UTF-16 units; do not split a surrogate pair.
  return /[\uD800-\uDBFF]$/.test(value) ? value.slice(0, -1) : value;
};
const componentId = (kind, userId, expires, extra = '-') =>
  `xe:${kind}:${userId}:${expires}:${extra}`;

export function economyCommands() {
  const command = (name, description) =>
    new SlashCommandBuilder().setName(name).setDescription(description);
  const dashboard = command(XP_KO.dashboardCommand, XP_KO.dashboardDescription);
  const casinoBan = command(XP_KO.casinoBanCommand, XP_KO.casinoBanDescription)
    .addIntegerOption((option) =>
      option
        .setName(XP_KO.casinoDaysOption)
        .setDescription(XP_KO.casinoDaysDescription)
        .setMinValue(1),
    )
    .addUserOption((option) =>
      option
        .setName(XP_KO.casinoTargetOption)
        .setDescription(XP_KO.casinoTargetDescription),
    )
    .addStringOption((option) =>
      option
        .setName(XP_KO.casinoActionOption)
        .setDescription(XP_KO.casinoActionDescription)
        .addChoices(
          { name: XP_KO.casinoRemaining, value: 'remaining' },
          { name: XP_KO.casinoRelease, value: 'release' },
        ),
    );
  const shop = command(XP_KO.shopCommand, XP_KO.shopDescription);
  const orders = command(XP_KO.ordersCommand, XP_KO.ordersDescription);
  const gift = command(XP_KO.giftCommand, XP_KO.giftDescription)
    .addUserOption(targetOption)
    .addStringOption(amountOption);
  const adjusts = [XP_KO.addCommand, XP_KO.removeCommand].map((name) =>
    command(name, XP_KO.adjustDescription)
      .addUserOption(targetOption)
      .addIntegerOption(integerAmountOption)
      .addStringOption((option) =>
        option
          .setName(XP_KO.reasonOption)
          .setDescription(XP_KO.reasonDescription)
          .setMaxLength(500)
          .setRequired(false),
      ),
  );
  const raffle = command(XP_KO.raffleCommand, XP_KO.raffleDescription)
    .addStringOption(amountOption)
    .addIntegerOption((option) =>
      option
        .setName('시간')
        .setDescription('추첨 시간(분)입니다. 기본값은 5분입니다.')
        .setMinValue(1)
        .setMaxValue(10080),
    )
    .addRoleOption((option) =>
      option.setName(XP_KO.roleOption).setDescription(XP_KO.roleDescription),
    )
    .addIntegerOption((option) =>
      option
        .setName('최소레벨')
        .setDescription(
          '참여 가능한 최소 레벨입니다. 역할 조건과 함께 적용됩니다.',
        )
        .setMinValue(0)
        .setMaxValue(1000000000),
    )
    .addIntegerOption((option) =>
      option
        .setName('최고레벨')
        .setDescription(
          '참여 가능한 최고 레벨입니다. 역할 조건과 함께 적용됩니다.',
        )
        .setMinValue(0)
        .setMaxValue(1000000000),
    )
    .addBooleanOption((option) =>
      option
        .setName('경험치차감')
        .setDescription(
          '기본값은 켜짐입니다. 끄기는 오너·설정된 추첨 관리자만 선택할 수 있습니다.',
        ),
    )
    .addBooleanOption((option) =>
      option
        .setName('참여버튼')
        .setDescription(
          '기본값은 켜짐입니다. 끄면 조건에 맞는 전체 서버원 중 추첨합니다.',
        ),
    );
  const games = XP_GAMES.map((game) => {
    const result = command(
      XP_KO.games[game].command,
      XP_KO.games[game].description,
    ).addStringOption(amountOption);
    return result;
  });
  return [
    dashboard,
    casinoBan,
    shop,
    orders,
    gift,
    ...adjusts,
    raffle,
    ...games,
  ].map((value) => value.toJSON());
}

export function isEconomyCommand(name) {
  return [
    XP_KO.dashboardCommand,
    XP_KO.casinoBanCommand,
    XP_KO.shopCommand,
    XP_KO.ordersCommand,
    XP_KO.gameRecordsCommand,
    XP_KO.giftCommand,
    XP_KO.addCommand,
    XP_KO.removeCommand,
    XP_KO.raffleCommand,
    ...XP_GAMES.map((game) => XP_KO.games[game].command),
  ].includes(name);
}

export async function shopReply(
  economy,
  userId,
  {
    after,
    productId,
    confirm = false,
    expectedVersion,
    expires = Math.floor(Date.now() / 1000) + 600,
  } = {},
) {
  const page = await economy.execute('shop.menu', userId, {
    after,
    selectedProductId: productId,
  });
  const items = page.items;
  let selected = productId ? items.find((item) => item.id === productId) : null;
  if (productId && !selected)
    selected = (await economy.execute('shop.list', userId, { productId }))
      .items[0];
  if (productId && !selected) throw new XpError('PRODUCT_UNAVAILABLE');
  if (selected && expectedVersion && selected.version !== expectedVersion)
    throw new XpError('PRODUCT_CONFLICT');
  const embed = new EmbedBuilder()
    .setColor(0x24805a)
    .setTitle(selected?.title ?? XP_KO.shopTitle)
    .setDescription(
      selected?.description ||
        (items.length
          ? XP_KO.shopIntro
          : page.enabled
            ? XP_KO.shopNoAvailable
            : XP_KO.shopClosed),
    );
  const components = [];
  if (items.length)
    components.push(
      new ActionRowBuilder()
        .addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(
              componentId('select', userId, expires, `p${page.pageNumber}`),
            )
            .setPlaceholder(XP_KO.shopPlaceholder)
            .addOptions(
              items.map((item) => {
                const price = ` · ${XP_KO.shopOptionPrice(item.priceXp)}`;
                const description = cut(
                  item.description.replace(/\s+/g, ' ').trim(),
                  100,
                );
                return {
                  label: `${cut(item.title, 100 - price.length)}${price}`,
                  value: item.id,
                  ...(description ? { description } : {}),
                  default: item.id === productId,
                };
              }),
            ),
        )
        .toJSON(),
    );
  if (selected) {
    const afterXp = Math.max(0, page.profile.xp - selected.priceXp);
    const state = selected.owned
      ? XP_KO.shopBought
      : selected.pending
        ? XP_KO.shopPending
        : selected.roleUnavailable
          ? XP_KO.shopRoleUnavailable
          : XP_KO.shopUnowned;
    embed.addFields(
      {
        name: XP_KO.priceLabel,
        value: XP_KO.xpValue(selected.priceXp),
        inline: true,
      },
      {
        name: XP_KO.roleLabel,
        value: escapeMarkdown(selected.roleName ?? XP_KO.shopMissingRole),
        inline: true,
      },
      {
        name: XP_KO.balanceLabel,
        value: XP_KO.xpValue(page.profile.xp),
        inline: true,
      },
      {
        name: XP_KO.afterBalanceLabel,
        value: XP_KO.xpValue(afterXp),
        inline: true,
      },
      {
        name: XP_KO.afterLevelLabel,
        value: XP_KO.numberValue(
          levelProgress(afterXp * 1000, page.levelFormula).level,
        ),
        inline: true,
      },
      { name: XP_KO.statusLabel, value: state, inline: true },
    );
    components.push(
      row(
        button(
          componentId(
            confirm ? 'confirm' : 'buy',
            userId,
            expires,
            `${selected.id}.${selected.version}${confirm ? `.${randomBytes(8).toString('hex')}` : ''}`,
          ),
          confirm ? XP_KO.confirmButton : XP_KO.buyButton,
          ButtonStyle.Success,
          !page.enabled ||
            selected.owned ||
            selected.pending ||
            selected.roleUnavailable ||
            page.profile.xp < selected.priceXp,
        ),
        ...(confirm
          ? [
              button(
                componentId('cancel', userId, expires, `p${page.pageNumber}`),
                XP_KO.cancelButton,
              ),
            ]
          : []),
      ),
    );
  } else
    embed.addFields({
      name: XP_KO.balanceLabel,
      value: XP_KO.xpValue(page.profile.xp),
    });
  const navigation = [];
  if (page.pageCount > 1) {
    const first = Math.min(
      Math.max(1, page.pageNumber - 2),
      Math.max(1, page.pageCount - 4),
    );
    for (
      let number = first;
      number <= Math.min(first + 4, page.pageCount);
      number += 1
    ) {
      const current = number === page.pageNumber;
      navigation.push(
        button(
          componentId('page', userId, expires, `p${number}`),
          XP_KO.shopPageButton(number),
          current ? ButtonStyle.Primary : ButtonStyle.Secondary,
          current,
        ),
      );
    }
  }
  if (navigation.length) components.push(row(...navigation));
  components.push(row(dashboardButton(true)));
  return payload(confirm ? XP_KO.confirmPurchase : '', components, [
    compactXpEmbed(embed.toJSON(), { separator: '\n\n' }),
  ]);
}

async function ordersReply(economy, userId, expires, before) {
  const result = await economy.execute('orders.list', userId, { before });
  const items = result.items.slice(0, 10);
  return payload(
    items.map(XP_KO.orderEntry).join('\n') || XP_KO.ordersEmpty,
    result.items.length > 10 || result.nextCursor
      ? [
          row(
            button(
              componentId('orders', userId, expires, String(items.at(-1).id)),
              XP_KO.moreOrdersButton,
            ),
          ),
        ]
      : [],
  );
}

function canUploadGameImage(interaction) {
  return interaction.appPermissions?.has([
    PermissionFlagsBits.EmbedLinks,
    PermissionFlagsBits.AttachFiles,
  ]);
}

export async function economyReply(
  economy,
  interaction,
  { onGame, onGameReply } = {},
) {
  const userId = interaction.user.id;
  const key = interaction.id;
  const expires = Math.floor(Date.now() / 1000) + 600;
  if (interaction.commandName === XP_KO.casinoBanCommand) {
    const options = interaction.options;
    const action = options.getString(XP_KO.casinoActionOption);
    const days = options.getInteger(XP_KO.casinoDaysOption);
    const target = options.getUser(XP_KO.casinoTargetOption);
    if (action) {
      if (days !== null || target !== null)
        throw new XpError('INVALID_CASINO_OPTIONS');
      if (action === 'remaining') {
        return payload(
          XP_KO.casinoStatus(await economy.execute('casinoban.status', userId)),
        );
      }
      if (action !== 'release') throw new XpError('INVALID_CASINO_OPTIONS');
      const quote = await economy.execute('casinoban.quote', userId);
      const id = `xe:casino:${userId}:${quote.quoteId}`;
      return payload(XP_KO.casinoReleasePreview(quote.amountXp), [
        row(
          button(
            `${id}:confirm`,
            XP_KO.casinoReleaseConfirm,
            ButtonStyle.Danger,
          ),
          button(`${id}:cancel`, XP_KO.cancelButton),
        ),
      ]);
    }
    return payload(
      XP_KO.casinoGranted(
        await economy.execute('casinoban.grant', userId, {
          key,
          ...(days !== null ? { days } : {}),
          ...(target ? { userId: target.id } : {}),
        }),
        CASINO_BAN_ROLE_ID,
      ),
    );
  }
  if (interaction.customId?.startsWith('xe:casino:')) {
    const match =
      /^xe:casino:(\d{17,20}):([a-f0-9]{32}):(confirm|cancel)$/.exec(
        interaction.customId,
      );
    if (!match) throw new XpError('INVALID_ACTION');
    if (match[1] !== userId) return payload(XP_KO.componentOtherUser);
    if (match[3] === 'cancel') {
      await economy.execute('casinoban.cancel', userId, { quoteId: match[2] });
      return payload(XP_KO.casinoReleaseCancelled);
    }
    return payload(
      XP_KO.casinoReleased(
        await economy.execute('casinoban.release', userId, {
          quoteId: match[2],
          key: `casino:${match[2]}`,
        }),
      ),
    );
  }
  const pvpGame = XP_PVP_GAMES.find(
    (game) => XP_KO.games[game].command === interaction.commandName,
  );
  if (pvpGame || interaction.customId?.startsWith('xe:p:')) {
    const component =
      /^xe:p:(select|join|decide|cancel):([a-f0-9]{22}):([1-9]\d{0,15}):(-|odd|even|double|draw)$/.exec(
        interaction.customId ?? '',
      );
    if (!pvpGame && !component) throw new XpError('INVALID_TRANSACTION');
    const result = await economy.execute(
      `pvp.${pvpGame ? 'create' : component[1]}`,
      userId,
      pvpGame
        ? {
            game: pvpGame,
            amount: readAmount(interaction.options),
            channelId: interaction.channelId,
            key,
          }
        : {
            id: component[2],
            roundIndex: Number(component[3]),
            channelId: interaction.channelId,
            key,
            ...(component[4] !== '-' ? { choice: component[4] } : {}),
          },
    );
    await economy.pvp.publish(result.id);
    const current = economy.pvp.view(economy.pvp.get(result.id));
    if (current.state === 'selection')
      return { ...pvpSelectionReply(current), allowedMentions: mentions };
    if (current.testMode) {
      return {
        ...pvpMessage(current),
        attachments: [],
        files: pvpMessageFiles(current).map(({ name, data }) => ({
          name,
          attachment: data,
        })),
        allowedMentions: mentions,
      };
    }
    return payload(
      current.deliveryPending
        ? XP_KO.pvpDeliveryPending
        : {
            waiting: XP_KO.pvpWaitingAck,
            draw: XP_KO.pvpDecisionAck,
            completed: XP_KO.pvpCompletedAck,
            cancelled: XP_KO.pvpCancelledAck,
          }[current.state],
    );
  }
  if (interaction.commandName === XP_KO.gameRecordsCommand) {
    const target =
      interaction.options.getUser(XP_KO.memberOption) ?? interaction.user;
    const records = await economy.execute('game.records', userId, {
      userId: target.id,
    });
    return gameRecordsReply(records, target.id);
  }
  if (
    interaction.customId?.startsWith('xe:slot-table:') ||
    interaction.customId?.startsWith('xe:wheel-table:')
  ) {
    const match = /^xe:(slot|wheel)-table:([1-9]\d{0,15})$/.exec(
      interaction.customId,
    );
    if (!match) throw new XpError('INVALID_GAME_ROUND');
    const wheel = match[1] === 'wheel';
    const result = await economy.execute('game.odds', userId, {
      id: Number(match[2]),
      ...(wheel ? { game: 'wheel' } : {}),
    });
    if (wheel) {
      if (!interaction.appPermissions?.has(PermissionFlagsBits.EmbedLinks))
        throw new XpError('GAME_TABLE_EMBED_PERMISSION');
      return wheelOddsReply(result);
    }
    if (!canUploadGameImage(interaction))
      throw new XpError('GAME_TABLE_IMAGE_PERMISSION');
    return slotOddsReply(result);
  }
  const timedRaffle = /^xe:r(join|draw):([a-f0-9]{22})$/.exec(
    interaction.customId ?? '',
  );
  if (timedRaffle) {
    const result = await economy.execute(
      timedRaffle[1] === 'join' ? 'raffle.join' : 'raffle.finish',
      userId,
      { id: timedRaffle[2] },
    );
    return payload(
      timedRaffle[1] === 'join'
        ? '추첨 참여가 완료되었습니다. 추첨 시 역할과 레벨 조건을 다시 확인합니다.'
        : result.state === 'completed'
          ? '추첨이 완료되었습니다. 추첨 메시지에서 결과를 확인해 주세요.'
          : '추첨이 취소되었습니다. 추첨 메시지에서 반환 내역을 확인해 주세요.',
    );
  }
  if (interaction.customId?.startsWith('xe:')) {
    const match = /^xe:([a-z]+):(\d{17,20}):(\d{1,12}):(.{1,50})$/.exec(
      interaction.customId,
    );
    if (!match || Number(match[3]) <= Math.floor(Date.now() / 1000))
      return payload(XP_KO.componentExpired);
    const [, action, ownerId, expiry, extra] = match;
    if (ownerId !== userId) return payload(XP_KO.componentOtherUser);
    if (action === 'page' || action === 'cancel')
      return shopReply(economy, userId, {
        after: extra === '-' ? undefined : extra,
        expires: Number(expiry),
      });
    if (action === 'orders')
      return ordersReply(economy, userId, Number(expiry), extra);
    if (action === 'select')
      return shopReply(economy, userId, {
        after: extra === '-' ? undefined : extra,
        productId: interaction.values?.[0],
        expires: Number(expiry),
      });
    if (action === 'buy' || action === 'confirm') {
      if (!/^\d{1,16}\.\d{1,16}(?:\.[a-f0-9]{16})?$/.test(extra))
        throw new XpError('INVALID_ACTION');
      const [productId, versionString, attempt] = extra.split('.');
      const version = Number(versionString);
      if (action === 'buy')
        return shopReply(economy, userId, {
          productId,
          expectedVersion: version,
          confirm: true,
          expires: Number(expiry),
        });
      const result = await economy.execute('purchase', userId, {
        productId,
        version,
        key: `shop:${interaction.message.id}:${productId}:${version}${attempt ? `:${attempt}` : ''}`,
      });
      return payload(XP_KO.orderResult(result.order), [
        row(
          button(componentId('page', userId, expires), XP_KO.refreshButton),
          dashboardButton(true),
        ),
      ]);
    }
    throw new XpError('INVALID_ACTION');
  }
  const name = interaction.commandName;
  const options = interaction.options;
  if (name === XP_KO.dashboardCommand) {
    await economy.trusted(userId);
    return payload(XP_KO.dashboardIntro, [row(dashboardButton())]);
  }
  if (name === XP_KO.shopCommand) return shopReply(economy, userId);
  if (name === XP_KO.ordersCommand) {
    return ordersReply(economy, userId, expires);
  }
  if (name === XP_KO.giftCommand) {
    const result = await economy.execute('gift.send', userId, {
      userId: options.getUser(XP_KO.memberOption).id,
      amount: readAmount(options),
      key,
    });
    return {
      ...payload(XP_KO.giftResult(result)),
      allowedMentions: { ...mentions, users: [result.userId] },
    };
  }
  if (name === XP_KO.addCommand || name === XP_KO.removeCommand) {
    const result = await economy.execute('xp.adjust', userId, {
      userId: options.getUser(XP_KO.memberOption).id,
      amount: readAmount(options),
      operation: name === XP_KO.addCommand ? 'add' : 'remove',
      reason:
        options.getString(XP_KO.reasonOption) ?? XP_KO.adjustReasonOmitted,
      key,
    });
    return {
      ...payload(XP_KO.adjustResult(result)),
      allowedMentions: { ...mentions, users: [result.userId] },
    };
  }
  if (name === XP_KO.raffleCommand) {
    if (options.getInteger(XP_KO.winnersOption))
      throw new XpError('RAFFLE_COMMAND_UPDATED');
    const result = await economy.execute('raffle.start', userId, {
      roleId: (options.getRole(XP_KO.roleOption) ?? options.getRole('대상역할'))
        ?.id,
      amount: readAmount(options),
      minutes: options.getInteger('시간') ?? undefined,
      minLevel: options.getInteger('최소레벨') ?? undefined,
      maxLevel: options.getInteger('최고레벨') ?? undefined,
      deductXp: options.getBoolean('경험치차감') ?? true,
      useButton: options.getBoolean('참여버튼') ?? true,
      channelId: interaction.channelId,
      key,
    });
    return payload(
      result.state === 'announcing'
        ? '추첨이 접수되었지만 안내 게시가 지연되고 있습니다. 자동으로 다시 시도하며, 게시하지 못하면 추첨을 취소하고 사용 경험치를 반환합니다.'
        : `추첨을 시작했습니다. ${XP_KO.xpValue(result.payout_xp)}를 획득할 1명을 추첨합니다.\nhttps://discord.com/channels/${economy.guildId}/${result.channel_id}/${result.message_id}`,
    );
  }
  const game = XP_GAMES.find((value) => XP_KO.games[value].command === name);
  if (game) {
    if (['slots', 'wheel'].includes(game) && !canUploadGameImage(interaction))
      throw new XpError('GAME_IMAGE_PERMISSION');
    let response;
    await economy.execute(
      'game.play',
      userId,
      {
        game,
        amount: readAmount(options),
        choice: options.getString(XP_KO.choiceOption) ?? undefined,
        key,
        channelId: interaction.channelId,
      },
      async (result, signal, reveal) => {
        let displayResult = { ...result, userId };
        if (['slots', 'wheel'].includes(game)) {
          const animation = onGame ? await onGame(displayResult, signal) : true;
          displayResult = { ...reveal(), userId };
          response = await gameReplyAsync(displayResult, {
            interrupted: animation === false,
          });
        } else response = payload(XP_KO.gameResult(result));
        if (onGameReply) await onGameReply(response, displayResult);
      },
    );
    return response;
  }
  throw new XpError('INVALID_ACTION');
}
