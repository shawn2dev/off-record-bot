import { Buffer } from 'node:buffer';
import { escapeMarkdown, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { XpError } from './xp-errors.js';
import { XP_KO } from './xp-locale-ko.js';
import { recordXpDiagnostic } from './xp-audit.js';
import { assertXpDiscordEpoch } from './xp-data-epoch.js';

const copy = XP_KO.personalRoles;
const shopActions = new Set([
  'shop',
  'buy-quota',
  'buy-channel',
  'confirm-quota',
  'confirm-channel',
  'buy-creation',
  'confirm-creation',
  'promote',
  'confirm',
  'cancel',
]);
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
const custom = (action, userId, roleId, extra, requestId) =>
  ['xppr', action, userId, roleId, extra, requestId]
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
  if (action === 'welcome')
    return {
      custom_id: custom('welcome-submit', userId, roleId, instanceId),
      title: copy.welcome,
      components: [
        {
          type: 18,
          label: copy.welcome,
          description: copy.welcomeHelp,
          component: {
            type: 4,
            custom_id: modalFieldId('welcome', instanceId),
            style: 2,
            required: false,
            max_length: 2000,
            ...(appearance?.welcomeMessage
              ? { value: appearance.welcomeMessage }
              : {}),
            placeholder: copy.welcomePlaceholder,
          },
        },
      ],
    };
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
    ? ['give', 'remove'].map((action) =>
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
      button(copy.shop, custom('shop', owner.userId, owner.personalRoleId)),
      ...(owner.hasDedicatedChannel
        ? [
            button(
              copy.welcome,
              custom('welcome', owner.userId, owner.personalRoleId),
            ),
          ]
        : []),
    ),
  );
  return payload(copy.help, components, [
    {
      title: copy.title,
      color: selected.color || 0x49dccf,
      description: copy.details(roleId, owner.maxRecipients),
    },
  ]);
}

export async function personalRoleShopPanel(service, context, product) {
  await service.role(context, context.owner.personalRoleId);
  const selected =
    product ?? (context.owner.sharedRoleId ? 'promotion' : 'creation');
  if (!['promotion', 'quota', 'channel', 'creation'].includes(selected))
    fail('PERSONAL_ROLE_PRODUCT');
  const shop = context.settings.value.shop;
  const goods = [
    {
      id: 'promotion',
      name: copy.promote,
      cost: context.settings.value.promotionCostXp,
      help: copy.promotionProduct,
    },
    {
      id: 'quota',
      name: copy.quota,
      cost: shop.quotaCostXp,
      help: copy.quotaProduct(shop.quotaMaxRecipients),
    },
    {
      id: 'channel',
      name: copy.channel,
      cost: shop.channelCostXp,
      help: copy.channelProduct(shop.channelMinRecipients),
    },
    {
      id: 'creation',
      name: copy.creation,
      cost: shop.creationCostXp,
      help: copy.creationProduct,
    },
  ];
  const item = goods.find((good) => good.id === selected);
  const reason = !shop[`${selected}Enabled`]
    ? 'PERSONAL_ROLE_PRODUCT_DISABLED'
    : ['promotion', 'quota'].includes(selected) && !context.owner.sharedRoleId
      ? 'PERSONAL_ROLE_NO_SHARED'
      : selected === 'creation' && context.owner.sharedRoleId
        ? 'PERSONAL_ROLE_SHARED_OWNED'
        : selected === 'quota' &&
            context.owner.maxRecipients >= shop.quotaMaxRecipients
          ? 'PERSONAL_ROLE_MAXIMUM'
          : selected === 'channel' && context.owner.hasDedicatedChannel
            ? 'PERSONAL_ROLE_CHANNEL_OWNED'
            : selected === 'channel' &&
                context.owner.maxRecipients < shop.channelMinRecipients
              ? 'PERSONAL_ROLE_CHANNEL_MINIMUM'
              : null;
  const purchase = button(
    copy.shopBuy,
    custom(
      selected === 'promotion' ? 'promote' : `buy-${selected}`,
      context.owner.userId,
      selected === 'promotion'
        ? context.owner.sharedRoleId
        : context.owner.personalRoleId,
    ),
    1,
  );
  purchase.disabled = !!reason;
  return payload(
    [copy.shopHelp, reason ? XP_KO.errors[reason] : null]
      .filter(Boolean)
      .join('\n'),
    [
      row({
        type: 3,
        custom_id: custom(
          'shop',
          context.owner.userId,
          context.owner.personalRoleId,
        ),
        placeholder: copy.shopChoose,
        min_values: 1,
        max_values: 1,
        options: goods.map((good) => ({
          label: good.name,
          value: good.id,
          description: copy.shopPrice(good.cost),
          default: good.id === selected,
        })),
      }),
      row(purchase),
    ],
    [
      {
        title: copy.shop,
        color: 0x49dccf,
        fields: goods.map((good) => ({
          name: `${good.name} · ${copy.shopPrice(good.cost)}`,
          value: good.help,
          inline: false,
        })),
        footer: { text: item.name },
      },
    ],
  );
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
    componentAction,
    deferredNewReply = false;
  try {
    const command = interaction.isChatInputCommand?.();
    const match = command
      ? null
      : /^xppr:([A-Za-z-]+):(\d{17,20}):(\d{17,20})(?::(\d{1,10}|m\d{17,20}))?(?::(\d{17,20}))?$/.exec(
          interaction.customId ?? '',
        );
    if (!command && !match) fail('PERSONAL_ROLE_STALE');
    const action = command ? 'panel' : match[1];
    componentAction = action;
    if (!command && match[2] !== interaction.user.id)
      fail(
        shopActions.has(action)
          ? 'PERSONAL_ROLE_OTHER_SHOP'
          : 'PERSONAL_ROLE_OTHER_CONTROL',
      );
    let roleId = command ? null : match[3];
    const openingModal =
      interaction.isButton?.() &&
      ['name', 'color', 'icon', 'welcome'].includes(action);
    const fromMessage = !command && Boolean(interaction.message);
    phase = 'authorization';
    const owner = localAccess(
      service,
      interaction,
      tracker,
      isStopping,
      roleId,
    );
    roleId ??= owner.personalRoleId;
    if (
      ['welcome', 'welcome-submit'].includes(action) &&
      !owner.hasDedicatedChannel
    )
      fail('PERSONAL_ROLE_WELCOME_DISABLED');
    if (openingModal) {
      phase = 'modal';
      await interaction.showModal(
        personalRoleModal(
          action,
          interaction.user.id,
          roleId,
          action === 'welcome'
            ? owner
            : ['name', 'color'].includes(action)
              ? service.e.discord.personalRoleAppearance(roleId)
              : undefined,
          `m${interaction.id}`,
        ),
      );
      return;
    }
    phase = 'acknowledgement';
    if (fromMessage && interaction.message.flags?.has?.(MessageFlags.Ephemeral))
      await interaction.deferUpdate();
    else {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      deferredNewReply = true;
    }
    phase = 'authorization';
    const context = await service.authorize(
      interaction.user.id,
      interaction.channelId,
      interaction.channel?.parentId,
    );
    let response;
    if (action === 'welcome-submit') {
      const instanceId = match[4]?.startsWith('m') ? match[4] : undefined;
      const updated = service.setWelcome(
        context,
        interaction.fields.getTextInputValue(
          modalFieldId('welcome', instanceId),
        ),
      );
      response = await personalRolePanel(
        service,
        updated,
        updated.owner.personalRoleId,
      );
      response.content =
        updated.owner.welcomeMessage && !updated.owner.dedicatedChannelId
          ? copy.welcomeNeedsChannel
          : copy.welcomeSaved;
    } else if (action === 'shop') {
      response = await personalRoleShopPanel(
        service,
        context,
        interaction.values?.[0],
      );
    } else if (['buy-quota', 'buy-channel', 'buy-creation'].includes(action)) {
      const product = action.slice(4);
      const cost = context.settings.value.shop[`${product}CostXp`];
      response = payload(
        '',
        [
          row(
            button(
              copy.shopConfirm,
              custom(
                `confirm-${product}`,
                owner.userId,
                owner.personalRoleId,
                cost,
                interaction.id,
              ),
              1,
            ),
            button(
              copy.cancel,
              custom('cancel', owner.userId, owner.personalRoleId),
            ),
          ),
        ],
        [
          {
            title: copy.shop,
            color: 0x49dccf,
            description: [
              copy.shopPurchaseConfirm(copy[product], cost),
              product === 'quota'
                ? copy.quotaProduct(
                    context.settings.value.shop.quotaMaxRecipients,
                  )
                : product === 'creation'
                  ? copy.creationProduct
                  : copy.channelProduct(
                      context.settings.value.shop.channelMinRecipients,
                    ),
            ].join('\n\n'),
          },
        ],
      );
    } else if (
      ['confirm-quota', 'confirm-channel', 'confirm-creation'].includes(action)
    ) {
      if (!match[5]) fail('PERSONAL_ROLE_STALE');
      phase = 'purchase';
      const result = await service.purchase(
        context,
        match[5],
        action.slice(8),
        Number(match[4]),
      );
      response = payload(
        '',
        [],
        [
          {
            title: copy.shop,
            color: 0x49dccf,
            description:
              result.product === 'quota'
                ? copy.quotaPurchased(result.amountXp, result.maxRecipients)
                : result.product === 'creation'
                  ? copy.creationPurchased(result.amountXp, result.roleId)
                  : copy.channelPurchased(result.amountXp),
          },
        ],
      );
      if (result.product === 'channel')
        void service
          .tick()
          .catch((error) =>
            service.diagnostic(
              'PERSONAL_ROLE_NOTICE_WORKER_FAILED',
              error,
              owner.userId,
            ),
          );
    } else if (action === 'panel' || action === 'choose') {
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
        row({
          ...button(
            copy.giveAction,
            custom('give-confirm', owner.userId, roleId),
            1,
          ),
          disabled: true,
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
                description: copy.recipientUsername(member.username),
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
        controls.push(
          row({
            ...button(
              copy.removeAction,
              custom('remove-confirm', owner.userId, roleId),
              4,
            ),
            disabled: true,
          }),
        );
      }
      response = payload(
        recipients.length
          ? copy.removalPage(page + 1, pages, recipients.length)
          : copy.noRecipients,
        controls,
      );
    } else if (['give-submit', 'remove-submit'].includes(action)) {
      phase = 'recipient-selection';
      if (roleId !== owner.sharedRoleId) fail('PERSONAL_ROLE_STALE');
      const targetId = interaction.values?.[0];
      if (!/^\d{17,20}$/.test(targetId ?? '')) fail('PERSONAL_ROLE_TARGET');
      const removing = action === 'remove-submit';
      response = payload(copy.shareSelection(targetId, roleId, removing), [
        row(
          button(
            removing ? copy.removeAction : copy.giveAction,
            custom(
              removing ? 'remove-confirm' : 'give-confirm',
              owner.userId,
              roleId,
              0,
              targetId,
            ),
            removing ? 4 : 1,
          ),
          button(
            copy.chooseAgain,
            custom(removing ? 'remove' : 'give', owner.userId, roleId),
          ),
        ),
      ]);
    } else if (['give-confirm', 'remove-confirm'].includes(action)) {
      phase = 'share';
      if (roleId !== owner.sharedRoleId) fail('PERSONAL_ROLE_STALE');
      if (match[4] !== '0' || !match[5]) fail('PERSONAL_ROLE_TARGET');
      const result = await service.share(
        context,
        match[5],
        action === 'remove-confirm',
      );
      response = payload(
        !result.changed
          ? copy.unchanged
          : action === 'remove-confirm'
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
    if (fromMessage && (shopActions.has(action) || !response.embeds.length))
      response.components.push(
        row(
          button(copy.title, custom('panel', owner.userId, roleId)),
          ...(shopActions.has(action) && action !== 'shop'
            ? [
                button(
                  copy.shop,
                  custom('shop', owner.userId, owner.personalRoleId),
                ),
              ]
            : []),
        ),
      );
    if (fromMessage && !response.embeds.length && response.content)
      response = {
        ...response,
        content: '',
        embeds: [
          {
            title: shopActions.has(action) ? copy.shop : copy.title,
            color: 0x49dccf,
            description: response.content,
          },
        ],
      };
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
      if (deferredNewReply) await interaction.editReply(response);
      else if (interaction.deferred || interaction.replied)
        await interaction.followUp({
          ...response,
          flags: MessageFlags.Ephemeral,
        });
      else
        await interaction.reply({
          ...response,
          flags: MessageFlags.Ephemeral,
        });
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
