import { setTimeout as wait } from 'node:timers/promises';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { XP_KO } from './xp-locale-ko.js';
import { XpError } from './xp-errors.js';
import { rpsSvg } from './xp-rps-image.js';

export { rpsSvg, rpsPose } from './xp-rps-image.js';
const copy = XP_KO.rps;
export const RPS_FRAME_DELAYS = Object.freeze([700, 1500, 2200]);

export function parseRpsButton(id) {
  const match =
    /^xe:rps:(choose|double|stop):([a-f0-9]{22}):(\d{17,20}):([1-9]\d{0,11}):(rock|scissors|paper|-)$/.exec(
      id ?? '',
    );
  return (
    match && {
      action: match[1],
      id: match[2],
      userId: match[3],
      roundIndex: Number(match[4]),
      choice: match[5],
    }
  );
}

export function isRpsInteraction(interaction) {
  return (
    interaction.commandName === XP_KO.games.rps.command ||
    interaction.customId?.startsWith('xe:rps:')
  );
}

function controls(match) {
  const choices =
    match.state === 'choosing'
      ? [
          ['choose', 'scissors', copy.hands.scissors],
          ['choose', 'rock', copy.hands.rock],
          ['choose', 'paper', copy.hands.paper],
        ]
      : match.state === 'draw'
        ? [
            ['double', '-', copy.double],
            ['stop', '-', copy.stop],
          ]
        : [];
  return choices.length
    ? [
        new ActionRowBuilder()
          .addComponents(
            choices.map(([action, hand, text]) =>
              new ButtonBuilder()
                .setCustomId(
                  `xe:rps:${action}:${match.id}:${match.userId}:${match.roundIndex}:${hand}`,
                )
                .setLabel(text)
                .setStyle(
                  action === 'stop' ? ButtonStyle.Danger : ButtonStyle.Primary,
                ),
            ),
          )
          .toJSON(),
      ]
    : [];
}

export function rpsCancelledReply(match) {
  return {
    content: copy.cancelled(match.result.refundXp),
    embeds: [],
    attachments: [],
    files: [],
    components: [],
    allowedMentions: { parse: [] },
  };
}

function rpsContent(match, stage = 'result') {
  return [
    `<@${match.userId}>`,
    ...(match.testMode ? [XP_KO.gameTestNotice] : []),
    ...(stage !== 'result'
      ? []
      : match.state === 'draw'
        ? [copy.drawHelp, copy.insufficientDouble, copy.timeout(match.deadline)]
        : match.state === 'choosing'
          ? [copy.timeout(match.deadline)]
          : match.result?.balanceXp !== undefined
            ? [copy.completed(match.result.balanceXp)]
            : []),
  ].join('\n');
}

export async function rpsReply(match, images, options) {
  if (match.state === 'cancelled') return rpsCancelledReply(match);
  const stage = options?.stage ?? 'result';
  return {
    content: rpsContent(match, stage),
    embeds: [],
    attachments: [],
    files: [
      {
        name: 'rps.webp',
        attachment: await images.render(rpsSvg(match, options), {
          format: 'webp',
        }),
      },
    ],
    components: stage === 'result' ? controls(match) : [],
    allowedMentions: { parse: [] },
  };
}

export async function handleRpsInteraction(
  economy,
  interaction,
  { images, reply, pause = wait },
) {
  const command = interaction.commandName === XP_KO.games.rps.command;
  const button = parseRpsButton(interaction.customId);
  if (!command && !button) throw new XpError('INVALID_TRANSACTION');
  if (button && button.userId !== interaction.user.id)
    throw new XpError('PVP_OWNER_ONLY');
  let matchId = button?.id;
  try {
    await economy.execute(
      `rps.${command ? 'start' : button.action}`,
      interaction.user.id,
      {
        key: interaction.id,
        channelId: interaction.channelId,
        ...(command
          ? {
              amount:
                interaction.options.get?.(XP_KO.amountOption)?.value ??
                interaction.options.getString(XP_KO.amountOption),
            }
          : {
              id: button.id,
              roundIndex: button.roundIndex,
              ...(button.action === 'choose' ? { choice: button.choice } : {}),
            }),
      },
      async (match, signal, finish) => {
        matchId = match.id;
        const send = async (response) => {
          signal.throwIfAborted();
          return reply(response);
        };
        const avatarUrl =
          interaction.member?.displayAvatarURL?.({
            extension: 'png',
            size: 128,
            forceStatic: true,
          }) ??
          interaction.user.displayAvatarURL?.({
            extension: 'png',
            size: 128,
            forceStatic: true,
          });
        const avatar = await images.avatar(avatarUrl);
        const options = {
          avatar,
          name:
            interaction.member?.displayName ??
            interaction.user.globalName ??
            interaction.user.username,
        };
        if (match.state === 'revealing') {
          const projected = economy.rps.project(economy.rps.get(match.id));
          const { animation, still } = await images.renderAnimationWithStill(
            [
              rpsSvg(match, { ...options, stage: 'chant' }),
              rpsSvg(match, { ...options, stage: 'hand' }),
              rpsSvg(projected, options),
            ],
            RPS_FRAME_DELAYS,
          );
          await send({
            content: rpsContent(match, 'chant'),
            embeds: [],
            attachments: [],
            files: [{ name: 'rps.webp', attachment: animation }],
            components: [],
            allowedMentions: { parse: [] },
          });
          await pause(RPS_FRAME_DELAYS[0], undefined, {
            signal,
          });
          const settled = finish();
          if (settled.state !== 'cancelled')
            await pause(RPS_FRAME_DELAYS[1], undefined, { signal });
          const current = economy.rps.view(economy.rps.get(match.id));
          await send(
            settled.state === 'cancelled'
              ? rpsCancelledReply(current)
              : {
                  content: rpsContent(current),
                  attachments: [],
                  files: [{ name: 'rps-result.webp', attachment: still }],
                  components: controls(current),
                  allowedMentions: { parse: [] },
                },
          );
        } else {
          await send(await rpsReply(match, images, options));
        }
        if (['choosing', 'draw'].includes(economy.rps.get(match.id).state))
          economy.rps.deliveries.set(match.id, (cancelled) =>
            reply(rpsCancelledReply(cancelled)),
          );
      },
    );
  } catch (error) {
    if (error.code !== 'RPS_CANCELLED' || !matchId) throw error;
    await reply(rpsCancelledReply(economy.rps.view(economy.rps.get(matchId))));
  }
}
