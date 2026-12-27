import { Buffer } from 'node:buffer';
import { escapeMarkdown, SlashCommandBuilder } from 'discord.js';
import { XpError } from './xp-errors.js';
import { XP_KO } from './xp-locale-ko.js';
import { recordXpDiagnostic } from './xp-audit.js';
import { assertXpDiscordEpoch } from './xp-data-epoch.js';

const copy = XP_KO.personalRoles;
const fail = (code) => {
  throw new XpError(code);
};
const button = (label, customId, style = 2) => ({
  type: 2,
  label,
  custom_id: customId,
  style,
});
const row = (...components) => ({ type: 1, components });
const payload = (content, components = [], embeds = []) => ({
  content,
  components,
  embeds,
  allowedMentions: { parse: [] },
});
const custom = (action, userId, roleId, extra) =>
  ['xppr', action, userId, roleId, extra]
    .filter((part) => part !== undefined)
    .join(':');
const modalFieldId = (id, instanceId) =>
  instanceId ? `${id}:${instanceId}` : id;

function roleEditContent(roleId, patch, before, attachment) {
  const changes = [];
  const color = (value) =>
    value === null || value === undefined
      ? copy.noSecondaryColor
      : `#${value.toString(16).padStart(6, '0').toUpperCase()}`;
  if (patch.name !== undefined && patch.name.trim() !== before.name)
    changes.push(
      copy.nameChanged(
        escapeMarkdown(before.name),
        escapeMarkdown(patch.name.trim()),
      ),
    );
  if (patch.colors) {
    if (patch.colors.primary_color !== before.primaryColor)
      changes.push(
        copy.primaryChanged(
          color(before.primaryColor),
          color(patch.colors.primary_color),
        ),
      );
    if (patch.colors.secondary_color !== before.secondaryColor)
      changes.push(
        copy.secondaryChanged(
          color(before.secondaryColor),
          color(patch.colors.secondary_color),
        ),
      );
  }
  if (patch.icon !== undefined)
    changes.push(copy.iconChanged(escapeMarkdown(attachment.name)));
  return [
    changes.length ? copy.saved : copy.unchanged,
    copy.changedRole(roleId),
    ...changes,
  ].join('\n');
}

export function personalRoleCommand() {
  return new SlashCommandBuilder()
    .setName(copy.command)
    .setDescription(copy.description)
    .toJSON();
}

export function isPersonalRoleInteraction(interaction) {
  return (
    (interaction.isChatInputCommand?.() &&
      interaction.commandName === copy.command) ||
    interaction.customId?.startsWith('xppr:')
  );
}

function localAccess(service, interaction, tracker, isStopping, roleId) {
  if (
    isStopping() ||
    !tracker.active ||
    interaction.guildId !== service.e.guildId
  )
    fail('UNAVAILABLE');
  const owner = service.registration(interaction.user.id);
  const settings = service.settings();
  if (
    settings.value.channelIds.length &&
    !settings.value.channelIds.some(
      (id) =>
        id === interaction.channelId || id === interaction.channel?.parentId,
    )
  )
    fail('PERSONAL_ROLE_CHANNEL');
  if (roleId && ![owner.personalRoleId, owner.sharedRoleId].includes(roleId))
    fail('PERSONAL_ROLE_STALE');
  assertXpDiscordEpoch(service.db, service.e.guildId, interaction);
  return owner;
}

export function personalRoleModal(
  action,
  userId,
  roleId,
  appearance,
  instanceId,
) {
  const colorValue = (value) =>
    value === null || value === undefined
      ? ''
      : `#${value.toString(16).padStart(6, '0').toUpperCase()}`;
  const primary = colorValue(appearance?.primaryColor);
  const secondary = colorValue(appearance?.secondaryColor);
  const input = (
    customId,
    label,
    required,
    maxLength,
    value,
    placeholder = value,
  ) =>
    row({
      type: 4,
      custom_id: modalFieldId(customId, instanceId),
      label,
      style: 1,
      required,
      max_length: maxLength,
      ...(value === undefined ? {} : { value }),
      ...(placeholder === undefined ? {} : { placeholder }),
    });
  return {
    custom_id: custom(`${action}-submit`, userId, roleId, instanceId),
    title: copy[action],
    components:
      action === 'icon'
        ? [
            {
              type: 18,
              label: copy.iconInput,
              component: {
                type: 19,
                custom_id: 'icon',
                min_values: 1,
                max_values: 1,
                required: true,
              },
            },
          ]
        : action === 'name'
          ? [input('name', copy.nameInput, true, 100, appearance?.name)]
          : [
              input(
                'primary',
                copy.primary,
                true,
                7,
                primary,
                primary || copy.colorPlaceholder,
              ),
              input(
                'secondary',
                copy.secondary,
                false,
                7,
                secondary,
                secondary || copy.colorPlaceholder,
              ),
            ],
  };
}

export async function personalRolePanel(service, context, roleId) {
  const selected = await service.role(context, roleId);
  const owner = context.owner;
  const components = [];
  if (owner.sharedRoleId)
    components.push(
      row({
        type: 3,
        custom_id: custom('choose', owner.userId, roleId),
        options: [
          {
            label: copy.personal,
            value: owner.personalRoleId,
            default: roleId === owner.personalRoleId,
          },
          {
            label: copy.shared,
            value: owner.sharedRoleId,
            default: roleId === owner.sharedRoleId,
          },
        ],
      }),
    );
  components.push(
    row(
      ...['name', 'color', 'icon'].map((action) =>
        button(copy[action], custom(action, owner.userId, roleId)),
      ),
    ),
  );
  const sharedControls = owner.sharedRoleId
    ? ['promote', 'give', 'remove'].map((action) =>
        button(copy[action], custom(action, owner.userId, owner.sharedRoleId)),
      )
    : [];
  components.push(
    row(
      ...sharedControls,
      button(
        copy.ranking,
        custom('ranking', owner.userId, owner.personalRoleId),
      ),
    ),
  );
  return payload(copy.help, components, [
    {
      title: copy.title,
      color: selected.color || 0x49dccf,
      description: copy.details(
        roleId,
        owner.maxRecipients,
        context.settings.value.promotionCostXp,
      ),
    },
  ]);
}

export async function personalRoleIcon(attachment, fetcher = fetch) {
  if (
    !attachment ||
    !Number.isSafeInteger(attachment.size) ||
    attachment.size < 1 ||
    attachment.size > 256 * 1024 ||
    typeof attachment.url !== 'string' ||
    !URL.canParse(attachment.url)
  )
    fail('PERSONAL_ROLE_ICON');
  const url = new URL(attachment.url);
  if (
    url.origin !== 'https://cdn.discordapp.com' ||
    url.username ||
    url.password ||
    url.hash ||
    !/^\/(?:ephemeral-)?attachments\/\d{17,20}\/\d{17,20}\//.test(url.pathname)
  )
    fail('PERSONAL_ROLE_ICON');
  const response = await fetcher(url.href, {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (
    !response.ok ||
    Number(response.headers.get('content-length')) > 256 * 1024
  )
    fail('PERSONAL_ROLE_ICON');
  const parts = [];
  let length = 0;
  for await (const part of response.body) {
    length += part.length;
    if (length > 256 * 1024) fail('PERSONAL_ROLE_ICON');
    parts.push(part);
  }
  const bytes = Buffer.concat(parts);
  const mime =
    bytes.length >= 24 &&
    bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      ? 'png'
      : bytes.length >= 4 &&
          bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
        ? 'jpeg'
        : bytes.length >= 12 &&
            bytes.toString('ascii', 0, 4) === 'RIFF' &&
            bytes.toString('ascii', 8, 12) === 'WEBP'
          ? 'webp'
          : null;
  if (!mime) fail('PERSONAL_ROLE_ICON');
  return `data:image/${mime};base64,${bytes.toString('base64')}`;
}

export async function handlePersonalRoleInteraction(
  service,
  interaction,
  tracker,
  isStopping,
) {
  const receivedAt = Date.now();
  let phase = 'acknowledgement',
    componentAction;
  try {
    const command = interaction.isChatInputCommand?.();
    const match = command
      ? null
      : /^xppr:([A-Za-z-]+):(\d{17,20}):(\d{17,20})(?::(\d{1,10}|m\d{17,20}))?$/.exec(
          interaction.customId ?? '',
        );
    if (!command && (!match || match[2] !== interaction.user.id))
      fail('PERSONAL_ROLE_STALE');
    const action = command ? 'panel' : match[1];
    componentAction = action;
    let roleId = command ? null : match[3];
    const openingModal =
      interaction.isButton?.() && ['name', 'color', 'icon'].includes(action);
    if (!openingModal) await interaction.deferReply();
    phase = 'authorization';
    const owner = localAccess(
      service,
      interaction,
      tracker,
      isStopping,
      roleId,
    );
    roleId ??= owner.personalRoleId;
    if (openingModal) {
      phase = 'modal';
      await interaction.showModal(
        personalRoleModal(
          action,
          interaction.user.id,
          roleId,
          ['name', 'color'].includes(action)
            ? service.e.discord.personalRoleAppearance(roleId)
            : undefined,
          `m${interaction.id}`,
        ),
      );
      return;
    }
    const context = await service.authorize(
      interaction.user.id,
      interaction.channelId,
      interaction.channel?.parentId,
    );
    let response;
    if (action === 'panel' || action === 'choose') {
      if (action === 'choose') roleId = interaction.values?.[0];
      response = await personalRolePanel(service, context, roleId);
    } else if (
      ['name-submit', 'color-submit', 'icon-submit'].includes(action)
    ) {
      const instanceId = match[4]?.startsWith('m') ? match[4] : undefined;
      let patch, attachment;
      if (action === 'name-submit')
        patch = {
          name: interaction.fields.getTextInputValue(
            modalFieldId('name', instanceId),
          ),
        };
      else if (action === 'color-submit') {
        const primary = interaction.fields
          .getTextInputValue(modalFieldId('primary', instanceId))
          .trim();
        const secondary = interaction.fields
          .getTextInputValue(modalFieldId('secondary', instanceId))
          .trim();
        if (
          !/^#?[a-f0-9]{6}$/i.test(primary) ||
          (secondary && !/^#?[a-f0-9]{6}$/i.test(secondary))
        )
          fail('PERSONAL_ROLE_COLOR');
        patch = {
          colors: {
            primary_color: Number.parseInt(primary.replace('#', ''), 16),
            secondary_color: secondary
              ? Number.parseInt(secondary.replace('#', ''), 16)
              : null,
            tertiary_color: null,
          },
        };
      } else {
        attachment = interaction.fields.getUploadedFiles('icon', true).first();
        patch = {
          icon: await personalRoleIcon(attachment),
        };
      }
      const result = await service.edit(context, roleId, patch);
      response = {
        ...(await personalRolePanel(service, context, roleId)),
        content: roleEditContent(roleId, patch, result.before, attachment),
      };
    } else if (action === 'give') {
      if (roleId !== owner.sharedRoleId) fail('PERSONAL_ROLE_STALE');
      response = payload(copy.target, [
        row({
          type: 5,
          custom_id: custom(`${action}-submit`, owner.userId, roleId),
          min_values: 1,
          max_values: 1,
        }),
      ]);
    } else if (action === 'remove') {
      phase = 'recipients';
      if (roleId !== owner.sharedRoleId) fail('PERSONAL_ROLE_STALE');
      const recipients = await service.recipients(context);
      const page = Number(match[4] ?? 0);
      const pages = Math.max(1, Math.ceil(recipients.length / 25));
      if (!Number.isSafeInteger(page) || page < 0 || page >= pages)
        fail('INVALID_CURSOR');
      const controls = [];
      if (recipients.length) {
        controls.push(
          row({
            type: 3,
            custom_id: custom('remove-submit', owner.userId, roleId),
            placeholder: copy.removeTarget,
            min_values: 1,
            max_values: 1,
            options: recipients
              .slice(page * 25, page * 25 + 25)
              .map((member) => ({
                label: member.displayName.slice(0, 100),
                description: copy.recipientId(member.userId),
                value: member.userId,
              })),
          }),
        );
        const navigation = [];
        if (page)
          navigation.push(
            button(
              copy.previous,
              custom('remove', owner.userId, roleId, page - 1),
            ),
          );
        if (page + 1 < pages)
          navigation.push(
            button(copy.next, custom('remove', owner.userId, roleId, page + 1)),
          );
        if (navigation.length) controls.push(row(...navigation));
      }
      response = payload(
        recipients.length
          ? copy.removalPage(page + 1, pages, recipients.length)
          : copy.noRecipients,
        controls,
      );
    } else if (['give-submit', 'remove-submit'].includes(action)) {
      phase = 'share';
      if (roleId !== owner.sharedRoleId) fail('PERSONAL_ROLE_STALE');
      const result = await service.share(
        context,
        interaction.values?.[0],
        action === 'remove-submit',
      );
      response = payload(
        !result.changed
          ? copy.unchanged
          : action === 'remove-submit'
            ? copy.removed
            : copy.given,
      );
    } else if (action === 'promote') {
      if (roleId !== owner.sharedRoleId) fail('PERSONAL_ROLE_STALE');
      const cost = context.settings.value.promotionCostXp;
      response = payload(copy.promotionConfirm(cost), [
        row(
          button(
            copy.confirm,
            custom('confirm', owner.userId, roleId, cost),
            1,
          ),
          button(copy.cancel, custom('cancel', owner.userId, roleId)),
        ),
      ]);
    } else if (action === 'confirm') {
      if (roleId !== owner.sharedRoleId) fail('PERSONAL_ROLE_STALE');
      const result = await service.promote(
        context,
        interaction.id,
        Number(match[4]),
      );
      response = payload(
        result.highest ? copy.highest : copy.promoted(result.amountXp),
      );
    } else if (action === 'cancel') response = payload(copy.unchanged);
    else if (action === 'ranking') {
      const items = await service.ranking(context);
      const page = Number(match[4] ?? 0);
      const pages = Math.max(1, Math.ceil(items.length / 20));
      if (!Number.isSafeInteger(page) || page < 0 || page >= pages)
        fail('INVALID_CURSOR');
      const controls = [];
      if (page)
        controls.push(
          button(
            copy.previous,
            custom('ranking', owner.userId, roleId, page - 1),
          ),
        );
      if (page + 1 < pages)
        controls.push(
          button(copy.next, custom('ranking', owner.userId, roleId, page + 1)),
        );
      response = payload(
        items
          .slice(page * 20, page * 20 + 20)
          .map(copy.rankingEntry)
          .join('\n') || copy.emptyRanking,
        controls.length ? [row(...controls)] : [],
      );
    } else fail('PERSONAL_ROLE_STALE');
    phase = 'result-reply';
    await interaction.editReply(response);
  } catch (error) {
    const primary = recordXpDiagnostic(
      service.e.store,
      service.e.guildId,
      {
        source: 'interaction',
        code: 'PERSONAL_ROLE_INTERACTION_FAILED',
        level: error instanceof XpError ? 'warning' : 'error',
        command: copy.command,
        phase,
        componentAction,
        deferred: interaction.deferred === true,
        replied: interaction.replied === true,
        actorId: interaction.user.id,
        interactionId: interaction.id,
        receivedAt,
        elapsedMs: Date.now() - receivedAt,
        interactionAgeMs: Number.isFinite(interaction.createdTimestamp)
          ? Date.now() - interaction.createdTimestamp
          : undefined,
      },
      error,
    );
    const response = payload(
      error instanceof XpError
        ? error.code === 'PERSONAL_ROLE_COOLDOWN'
          ? copy.cooldown(Math.ceil(error.retryAfter / 60000))
          : (XP_KO.errors[error.code] ?? XP_KO.commandFailure)
        : XP_KO.commandFailure,
    );
    try {
      if (interaction.deferred || interaction.replied)
        await interaction.editReply(response);
      else await interaction.reply(response);
    } catch (replyError) {
      recordXpDiagnostic(
        service.e.store,
        service.e.guildId,
        {
          source: 'interaction',
          code: 'ERROR_RESPONSE_FAILED',
          level: 'error',
          actorId: interaction.user.id,
          relatedAuditId: primary.id,
        },
        replyError,
      );
    }
  }
}
