import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  escapeMarkdown,
} from 'discord.js';
import {
  SLOT_ANIMATION_FRAME_COUNT,
  SLOT_SYMBOLS,
  gameItems,
  legacySlotReels,
  slotOdds,
  validateGameSettings,
  validateWheelAnimationFrames,
} from './xp-games.js';
import { XP_KO } from './xp-locale-ko.js';
import { compactXpEmbed } from './xp-embed.js';
import { XpError } from './xp-errors.js';
import {
  slotAnimationImageSteps,
  slotImage,
  slotOddsImage,
} from './xp-slot-image.js';
import {
  wheelAnimationImageSteps,
  wheelResultImageSteps,
  wheelRotation,
} from './xp-wheel-image.js';
import { imageStepsAsync, imageStepsSync } from './xp-image-steps.js';

function slotReels(result) {
  if (result.reels) return result.reels;
  if (!Number.isSafeInteger(result.id) || result.id < 1)
    throw new Error('Invalid settled slot round.');
  // Historic results have no stored reels; keep their visual pattern stable.
  let seed = result.id - 1;
  return legacySlotReels(result.outcome, result.multiplierMilli, (size) => {
    const index = seed % size;
    seed = Math.floor(seed / size);
    return index;
  });
}

function visibleSlotReels(reels, frame) {
  return reels.map((id, index) =>
    frame === undefined || frame >= index + 1
      ? id
      : SLOT_SYMBOLS[(frame + index) % SLOT_SYMBOLS.length].id,
  );
}

function validSlotAttachment(result, attachment) {
  if (
    !/^\d{17,20}$/.test(attachment?.id) ||
    attachment?.name !== `slots-${result.id}-spin.gif` ||
    typeof attachment?.url !== 'string' ||
    !URL.canParse(attachment.url)
  )
    return false;
  const url = new URL(attachment.url);
  return (
    url.origin === 'https://cdn.discordapp.com' &&
    !url.username &&
    !url.password &&
    !url.hash &&
    /^\/attachments\/\d{17,20}\//.test(url.pathname) &&
    url.pathname.split('/').length === 5 &&
    url.pathname.endsWith(`/${attachment.id}/${attachment.name}`)
  );
}

export function uploadedSlotAttachment(result, message) {
  const url = message.embeds?.[0]?.image?.url;
  const path =
    typeof url === 'string' && URL.canParse(url)
      ? new URL(url).pathname.split('/')
      : [];
  const attachment = { id: path[3], name: path[4], url };
  if (
    result.game !== 'slots' ||
    path[2] !== message.channelId ||
    !validSlotAttachment(result, attachment)
  )
    throw new Error('Uploaded slot embed image was not returned.');
  return attachment;
}

function wheelResultHeading(item) {
  const legacyNames = Object.hasOwn(XP_KO.wheelLegacyNames, item.id)
    ? XP_KO.wheelLegacyNames[item.id]
    : [];
  const name = legacyNames.includes(item.name)
    ? XP_KO.gameOutcomes[item.id]
    : item.name;
  return `# ${item.emoji} ${escapeMarkdown(name)} ${item.emoji}`;
}

export function gameReply(result, options) {
  return imageStepsSync(gameReplySteps(result, options));
}

export function gameReplyAsync(result, options, execution) {
  return imageStepsAsync(gameReplySteps(result, options), execution);
}

function* gameReplySteps(
  result,
  { frame, interrupted = false, animate = false } = {},
) {
  const spinning = frame !== undefined;
  const files = [];
  const embed = new EmbedBuilder()
    .setColor(spinning ? 0xf0b232 : result.netXp > 0 ? 0x24805a : 0xb44545)
    .setTitle(
      result.game === 'slots'
        ? XP_KO.slotTitle(
            result.amountXp,
            spinning
              ? XP_KO.gameSpinning
              : `×${XP_KO.numberValue(result.multiplierMilli / 1000)}`,
          )
        : XP_KO.wheelTitle(
            result.amountXp,
            spinning ? XP_KO.gameSpinning : undefined,
          ),
    );
  if (result.game === 'slots') {
    const won = result.multiplierMilli > 0 && result.payoutXp > 0;
    const reels = slotReels(result);
    embed.setDescription(`<@${result.userId}>`);
    const visibleReels = visibleSlotReels(reels, frame);
    const name = animate
      ? `slots-${result.id}-spin.gif`
      : `slots-${result.id}-${spinning ? `frame-${frame}` : 'result'}.png`;
    files.push({
      attachment: animate
        ? yield* slotAnimationImageSteps([
            ...Array.from(
              { length: SLOT_ANIMATION_FRAME_COUNT },
              (_, index) => ({
                reels: visibleSlotReels(reels, index),
                spinning: true,
                won,
                moving: reels.map((_, cell) => index < cell + 1),
              }),
            ),
            { reels, spinning: false, won },
          ])
        : slotImage(visibleReels, { spinning, won }),
      name,
    });
    embed.setImage(`attachment://${name}`);
  } else {
    const items = result.display.items;
    const winner = items.findIndex((item) => item.id === result.outcome);
    if (winner < 0) throw new Error('Unknown settled wheel item.');
    // The settled image depends only on the stop, so stored metadata is
    // validated for the animation alone.
    const path =
      spinning && result.wheelFrames !== undefined
        ? validateWheelAnimationFrames(result.wheelFrames, items)
        : null;
    const start = !spinning
      ? winner
      : path === null
        ? result.id % items.length
        : items.findIndex((item) => item.id === path[0]);
    if (start < 0) throw new Error('Unknown settled wheel animation item.');
    // Vary where the pointer lands inside the slice without extra state.
    const visualSeed = result.wheelVisualSeed ?? result.id;
    const stop = {
      start,
      winner,
      landing: ((visualSeed % 7) - 3) / 10,
      rotation: wheelRotation(visualSeed),
      slice: visualSeed,
    };
    const name = `wheel-${result.id}-${spinning ? 'spin.gif' : 'result.png'}`;
    files.push({
      attachment: spinning
        ? yield* wheelAnimationImageSteps(items, stop)
        : yield* wheelResultImageSteps(items, stop),
      name,
    });
    embed.setImage(`attachment://${name}`);
    const rtp = XP_KO.gameExpectedRtp(result.rtp);
    const player = XP_KO.detailLine([
      XP_KO.memberOption,
      `<@${result.userId}>`,
    ]);
    embed.setDescription(
      spinning
        ? `${rtp}\n${player}`
        : `${rtp}\n${wheelResultHeading(items[winner])}\n${player}`,
    );
  }
  if (!spinning) {
    embed.addFields(
      {
        name: XP_KO.gameNetLabel,
        value: `${Math.round(result.netXp) > 0 ? '+' : ''}${XP_KO.xpValue(result.netXp)}`,
        inline: true,
      },
      { name: XP_KO.gameBalanceLabel, value: XP_KO.xpValue(result.profile.xp) },
    );
    if (interrupted)
      embed.setFooter({
        text: XP_KO.gameAnimationInterrupted,
      });
  }
  return {
    content: '',
    embeds: [compactXpEmbed(embed.toJSON())],
    files,
    components: !spinning
      ? [
          new ActionRowBuilder()
            .addComponents(
              new ButtonBuilder()
                .setCustomId(
                  `xe:${result.game === 'slots' ? 'slot' : 'wheel'}-table:${result.id}`,
                )
                .setLabel(
                  result.game === 'slots'
                    ? XP_KO.slotOddsButton
                    : XP_KO.wheelOddsButton,
                )
                .setStyle(ButtonStyle.Secondary),
            )
            .toJSON(),
        ]
      : [],
    attachments: [],
    allowedMentions: { parse: [] },
  };
}

export function slotOddsReply({ id, settingsVersion, amountXp, config }) {
  const odds = slotOdds(config, amountXp);
  if (!odds.reels) throw new XpError('INVALID_SETTINGS');
  const number = new Intl.NumberFormat('ko-KR', {
    maximumFractionDigits: 2,
    useGrouping: true,
  });
  const percent = (probability) => `${number.format(probability * 100)}%`;
  const rows = SLOT_SYMBOLS.map((symbol) => {
    const pair = odds.rows.find(
      (row) => row.id === symbol.id && row.matches === 2,
    );
    const triple = odds.rows.find(
      (row) => row.id === symbol.id && row.matches === 3,
    );
    return {
      symbol: symbol.id,
      cells: [
        XP_KO.gameOutcomes[symbol.id],
        percent(pair.appearanceProbability),
        XP_KO.slotRewardMultiplier(
          number.format(pair.multiplierMilli / 1000),
          percent(pair.probability),
        ),
        XP_KO.slotRewardMultiplier(
          number.format(triple.multiplierMilli / 1000),
          percent(triple.probability),
        ),
      ],
    };
  });
  const name = `slots-odds-${id}-v${settingsVersion}.png`;
  const embed = new EmbedBuilder()
    .setColor(0x24805a)
    .setTitle(XP_KO.slotOddsTitle)
    .setDescription(
      `**${XP_KO.slotBlankOddsLabel}: ${percent(odds.blankProbability)}**\n${XP_KO.gameExpectedRtp(odds.theoreticalRtp)}`,
    )
    .setImage(`attachment://${name}`);
  return {
    content: '',
    embeds: [embed.toJSON()],
    files: [{ name, attachment: slotOddsImage(XP_KO.slotTableHeaders, rows) }],
    attachments: [],
    components: [],
    allowedMentions: { parse: [] },
  };
}

export function wheelOddsReply({ config }) {
  const current = validateGameSettings('wheel', structuredClone(config));
  const items = gameItems('wheel', current);
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  const percent = new Intl.NumberFormat('ko-KR', {
    style: 'percent',
    maximumFractionDigits: 4,
  });
  const rows = items.map(
    (item) =>
      `${item.emoji} ${escapeMarkdown(item.name)} · ${percent.format(item.weight / total)}`,
  );
  const jackpotMultipliers = [
    ...new Set(
      items
        .filter((item) => item.name === XP_KO.wheelJackpotName)
        .map((item) => item.multiplierMilli / 1000),
    ),
  ];
  const embed = new EmbedBuilder()
    .setColor(0x24805a)
    .setTitle(XP_KO.wheelOddsTitle)
    .setDescription(rows.join('\n'));
  if (jackpotMultipliers.length)
    embed.setFooter({
      text: XP_KO.wheelOddsJackpotMultipliers(jackpotMultipliers),
    });
  return {
    content: '',
    embeds: [embed.toJSON()],
    files: [],
    attachments: [],
    components: [],
    allowedMentions: { parse: [] },
  };
}

export function gameAnimationFrames(result) {
  return [gameReply(result, { frame: 0, animate: true })];
}

export async function gameAnimationFramesAsync(result, execution) {
  return [await gameReplyAsync(result, { frame: 0, animate: true }, execution)];
}
