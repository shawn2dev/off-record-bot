import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  EmbedBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  TextDisplayBuilder,
  userMention,
} from 'discord.js';
import { XP_KO } from './xp-locale-ko.js';
import { compactXpEmbed } from './xp-embed.js';
import { diceAnimationGif, diceResultImage } from './xp-dice-image.js';

const diceResultFilename = 'pvp-dice-result.png';
const hasDiceResult = (match) =>
  match.game === 'dice' && ['draw', 'completed'].includes(match.state);

const controls = (match, action, choices) =>
  new ActionRowBuilder()
    .addComponents(
      choices.map(([choice, label, style = ButtonStyle.Secondary]) =>
        new ButtonBuilder()
          .setCustomId(
            `xe:p:${action}:${match.id}:${match.roundIndex}:${choice}`,
          )
          .setLabel(label)
          .setStyle(style),
      ),
    )
    .toJSON();
const title = (match) =>
  `${match.game === 'dice' ? '🎲' : '⚪⚫'} ${XP_KO.games[match.game].command}`;
const opponent = (match) =>
  match.testMode ? XP_KO.gameNpc : userMention(match.opponentId);
const body = (embed, components = []) => ({
  content: '',
  embeds: [compactXpEmbed(embed.toJSON(), { columns: 1 })],
  components,
  attachments: [],
  allowed_mentions: { parse: [], replied_user: false },
});

function diceBody(embed, components = [], { people, filename } = {}) {
  const details = compactXpEmbed(embed.toJSON(), { columns: 1 });
  const container = new ContainerBuilder()
    .setAccentColor(details.color)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### ${details.title}`),
    );
  if (people)
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(people),
    );
  if (filename)
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL(`attachment://${filename}`),
      ),
    );
  const description = [
    details.description,
    ...(details.fields ?? []).map((field) =>
      XP_KO.detailLine([field.name, field.value]),
    ),
  ]
    .filter(Boolean)
    .join('\n');
  if (description)
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(description),
    );
  if (details.footer)
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${details.footer.text}`),
    );
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container.toJSON(), ...components],
    attachments: filename ? [{ id: '0', filename }] : [],
    allowed_mentions: { parse: [], replied_user: false },
  };
}

export function pvpRollingMessage(match) {
  const filename = 'pvp-dice.gif';
  return {
    body: diceBody(
      new EmbedBuilder()
        .setTitle(`${title(match)} | ${XP_KO.pvpRolling}`)
        .setColor(0x7654d9),
      [],
      {
        people: `${userMention(match.creatorId)} ${XP_KO.pvpVersus} ${opponent(match)}`,
        filename,
      },
    ),
    files: [
      {
        name: filename,
        data: diceAnimationGif(match.creatorRoll, match.opponentRoll),
      },
    ],
  };
}

export function pvpSelectionReply(match) {
  return {
    ...body(
      new EmbedBuilder()
        .setTitle(title(match))
        .setColor(0x7654d9)
        .setDescription(XP_KO.pvpSelectHelp(match.amountXp))
        .setFooter({
          text: match.testMode
            ? XP_KO.gameTestNotice
            : XP_KO.pvpWinFee(match.feePercent),
        }),
    ),
    components: [
      controls(match, 'select', [
        ['odd', XP_KO.gameChoices.odd],
        ['even', XP_KO.gameChoices.even],
      ]),
      controls(match, 'cancel', [['-', XP_KO.pvpCancel]]),
    ],
  };
}

export function pvpMessage(match) {
  const embed = new EmbedBuilder().setTitle(title(match)).setColor(0x24805a);
  const components = [];
  const people =
    match.opponentId || match.testMode
      ? `${userMention(match.creatorId)} ${XP_KO.pvpVersus} ${opponent(match)}`
      : userMention(match.creatorId);
  if (match.state === 'waiting') {
    embed
      .setDescription(
        XP_KO.pvpWaitingHelp(match.creatorId, match.amountXp, match.game),
      )
      .setFooter({ text: XP_KO.pvpWinFee(match.feePercent) })
      .addFields({
        name: XP_KO.pvpDeadlineLabel,
        value: XP_KO.pvpWaitDeadline(match.deadline),
      });
    components.push(
      controls(
        match,
        'join',
        match.game === 'dice'
          ? [['-', XP_KO.pvpRoll, ButtonStyle.Primary]]
          : [
              ['odd', XP_KO.gameChoices.odd],
              ['even', XP_KO.gameChoices.even],
            ],
      ),
    );
    components.push(controls(match, 'cancel', [['-', XP_KO.pvpCancel]]));
  } else if (match.state === 'draw') {
    embed
      .setTitle(`${title(match)} | ${XP_KO.pvpDraw}`)
      .setDescription(XP_KO.pvpDrawHelp(match.amountXp, match.drawFeePercent))
      .addFields({
        name: XP_KO.pvpDecisionLabel,
        value: [
          `${userMention(match.creatorId)}: ${match.creatorDouble ? XP_KO.pvpDoubleSelected : XP_KO.pvpChoiceWaiting}`,
          `${opponent(match)}: ${match.opponentDouble ? XP_KO.pvpDoubleSelected : XP_KO.pvpChoiceWaiting}`,
          XP_KO.pvpDrawDeadline(match.deadline, match.drawFeePercent),
        ].join('\n'),
      });
    components.push(
      controls(match, 'decide', [
        ['double', XP_KO.pvpDouble, ButtonStyle.Primary],
        ['draw', XP_KO.pvpDraw],
      ]),
    );
  } else if (match.state === 'completed') {
    const result = match.result;
    embed
      .setTitle(`${title(match)} | ${XP_KO.pvpResult}`)
      .setColor(0xe9bb40)
      .setDescription(
        [
          ...(!hasDiceResult(match)
            ? [people, XP_KO.pvpAnswer(XP_KO.gameChoices[result.answer])]
            : []),
          result.winnerId === 'npc'
            ? XP_KO.gameNpcWin
            : result.winnerId
              ? XP_KO.pvpWinner(result.winnerId)
              : XP_KO.pvpDraw,
        ].join('\n\n'),
      )
      .addFields(
        {
          name: XP_KO.pvpNetLabel,
          value: result.payouts
            .map((person) => XP_KO.pvpNet(person.userId, person.netXp))
            .join('\n'),
        },
        {
          name: XP_KO.pvpBalanceLabel,
          value: result.payouts
            .map((person) => XP_KO.pvpBalance(person.userId, person.balanceXp))
            .join('\n'),
        },
      )
      .setFooter({
        text: `${result.winnerId ? XP_KO.pvpWinFee(match.feePercent) : XP_KO.pvpDrawFee(match.drawFeePercent)} · ${XP_KO.pvpStake(match.amountXp)}`,
      });
  } else if (match.state === 'cancelled') {
    embed
      .setTitle(`${title(match)} | ${XP_KO.pvpCancelled}`)
      .setColor(0x747f8d)
      .setDescription(
        [
          XP_KO.pvpCancelReasons[match.result.reason] ?? XP_KO.pvpCancelled,
          ...match.result.refunds.map((person) =>
            XP_KO.pvpRefund(person.userId, person.refundXp),
          ),
        ].join('\n'),
      );
  } else throw new TypeError('Only public PVP states may be rendered.');
  if (match.testMode) {
    const footer = embed.data.footer?.text;
    embed.setFooter({
      text: [XP_KO.gameTestNotice, footer].filter(Boolean).join('\n'),
    });
  }
  return match.game === 'dice'
    ? diceBody(
        embed,
        components,
        hasDiceResult(match) ? { people, filename: diceResultFilename } : {},
      )
    : body(embed, components);
}

export function pvpMessageFiles(match) {
  return hasDiceResult(match)
    ? [
        {
          name: diceResultFilename,
          data: diceResultImage(match.creatorRoll, match.opponentRoll),
        },
      ]
    : [];
}
