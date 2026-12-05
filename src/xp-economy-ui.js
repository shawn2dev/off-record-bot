import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  escapeMarkdown,
} from 'discord.js';
import { randomBytes } from 'node:crypto';
import { XP_KO } from './xp-locale-ko.js';
import { XpError } from './xp-errors.js';
import { levelProgress } from './xp.js';
import { XP_GAMES } from './xp-games.js';
import { readXpDashboardUrl } from './xp-api-config.js';

const mentions = { parse: [], repliedUser: false };
const amountOption = (option) =>
  option
    .setName(XP_KO.amountOption)
    .setDescription(XP_KO.amountDescription)
    .setMinValue(1)
    .setMaxValue(1000000000)
    .setRequired(true);
// Accept cached Discord commands while the renamed option propagates.
const readAmount = (options) =>
  options.getInteger(XP_KO.amountOption) ?? options.getInteger('금액');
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
  const shop = command(XP_KO.shopCommand, XP_KO.shopDescription);
  const orders = command(XP_KO.ordersCommand, XP_KO.ordersDescription);
  const gift = command(XP_KO.giftCommand, XP_KO.giftDescription)
    .addUserOption(targetOption)
    .addIntegerOption(amountOption);
  const adjusts = [XP_KO.addCommand, XP_KO.removeCommand].map((name) =>
    command(name, XP_KO.adjustDescription)
      .addUserOption(targetOption)
      .addIntegerOption(amountOption)
      .addStringOption((option) =>
        option
          .setName(XP_KO.reasonOption)
          .setDescription(XP_KO.reasonDescription)
          .setMaxLength(500)
          .setRequired(false),
      ),
  );
  const raffle = command(XP_KO.raffleCommand, XP_KO.raffleDescription)
    .addIntegerOption(amountOption)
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
  const review = command(XP_KO.reviewCommand, XP_KO.reviewDescription)
    .addIntegerOption((option) =>
      option
        .setName(XP_KO.orderOption)
        .setDescription(XP_KO.orderDescription)
        .setMinValue(1)
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName(XP_KO.actionOption)
        .setDescription(XP_KO.actionDescription)
        .setRequired(true)
        .addChoices(
          ...Object.entries(XP_KO.reviewActions).map(([value, name]) => ({
            value,
            name,
          })),
        ),
    );
  const games = XP_GAMES.map((game) => {
    const result = command(
      XP_KO.games[game].command,
      XP_KO.games[game].description,
    ).addIntegerOption(amountOption);
    if (game === 'oddEven' || game === 'dice')
      result.addStringOption((option) =>
        option
          .setName(XP_KO.choiceOption)
          .setDescription(XP_KO.choiceDescription)
          .setRequired(true)
          .addChoices(
            ...(game === 'dice'
              ? Array.from({ length: 6 }, (_, index) => ({
                  name: String(index + 1),
                  value: String(index + 1),
                }))
              : Object.entries(XP_KO.gameChoices).map(([value, name]) => ({
                  value,
                  name,
                }))),
          ),
      );
    return result;
  });
  return [
    dashboard,
    shop,
    orders,
    gift,
    ...adjusts,
    raffle,
    review,
    ...games,
  ].map((value) => value.toJSON());
}

export function isEconomyCommand(name) {
  return [
    XP_KO.dashboardCommand,
    XP_KO.shopCommand,
    XP_KO.ordersCommand,
    XP_KO.giftCommand,
    XP_KO.addCommand,
    XP_KO.removeCommand,
    XP_KO.raffleCommand,
    XP_KO.reviewCommand,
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
  const page = await economy.execute('shop.menu', userId, { after });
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
            .setCustomId(componentId('select', userId, expires, after ?? '-'))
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
        value: String(levelProgress(afterXp * 1000).level),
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
      ),
    );
  } else
    embed.addFields({
      name: XP_KO.balanceLabel,
      value: XP_KO.xpValue(page.profile.xp),
    });
  const navigation = [];
  if (page.nextCursor)
    navigation.push(
      button(
        componentId('page', userId, expires, page.nextCursor),
        XP_KO.nextButton,
      ),
    );
  if (after)
    navigation.push(
      button(componentId('page', userId, expires), XP_KO.firstButton),
    );
  if (confirm)
    navigation.push(
      button(componentId('page', userId, expires), XP_KO.cancelButton),
    );
  if (navigation.length) components.push(row(...navigation));
  components.push(row(dashboardButton(true)));
  return payload(confirm ? XP_KO.confirmPurchase : '', components, [
    embed.toJSON(),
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

export async function economyReply(economy, interaction) {
  const userId = interaction.user.id;
  const namedResult = async (action, input) =>
    economy.store.withMemberNames(
      economy.guildId,
      await economy.execute(action, userId, input),
    );
  const key = interaction.id;
  const expires = Math.floor(Date.now() / 1000) + 600;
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
    if (action === 'page')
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
  if (name === XP_KO.giftCommand)
    return payload(
      XP_KO.giftResult(
        await namedResult('gift.send', {
          userId: options.getUser(XP_KO.memberOption).id,
          amount: readAmount(options),
          key,
        }),
      ),
    );
  if (name === XP_KO.addCommand || name === XP_KO.removeCommand)
    return payload(
      XP_KO.adjustResult(
        await namedResult('xp.adjust', {
          userId: options.getUser(XP_KO.memberOption).id,
          amount: readAmount(options),
          operation: name === XP_KO.addCommand ? 'add' : 'remove',
          reason:
            options.getString(XP_KO.reasonOption) ?? XP_KO.adjustReasonOmitted,
          key,
        }),
      ),
    );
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
        : `추첨을 시작했습니다. ${result.payout_xp} xp를 획득할 1명을 추첨합니다.\nhttps://discord.com/channels/${economy.guildId}/${result.channel_id}/${result.message_id}`,
    );
  }
  if (name === XP_KO.reviewCommand)
    return payload(
      XP_KO.orderResult(
        (
          await economy.execute('order.review', userId, {
            id: options.getInteger(XP_KO.orderOption),
            action: options.getString(XP_KO.actionOption),
            key,
          })
        ).order,
      ),
    );
  const game = XP_GAMES.find((value) => XP_KO.games[value].command === name);
  if (game)
    return payload(
      XP_KO.gameResult(
        await economy.execute('game.play', userId, {
          game,
          amount: readAmount(options),
          choice: options.getString(XP_KO.choiceOption) ?? undefined,
          key,
          channelId: interaction.channelId,
        }),
      ),
    );
  throw new XpError('INVALID_ACTION');
}
