import { escapeMarkdown, roleMention, userMention } from 'discord.js';
import { XP_ERRORS_KO } from './xp-error-locale-ko.js';

const memberName = (member) =>
  escapeMarkdown(member.displayName ?? XP_KO.departedMember);

const gameRecordsRateHelp = '이익률 = 순이익 ÷ 사용한 총 자금 × 100';

const profileTimeFormat = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const numberValue = (value, options) => {
  if (!Number.isFinite(value)) throw new TypeError('Number must be finite.');
  return new Intl.NumberFormat('ko-KR', {
    maximumFractionDigits: 20,
    ...options,
    useGrouping: true,
  }).format(value === 0 ? 0 : value);
};

const wholeXpNumber = (value) => {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new TypeError('XP must be a nonnegative safe integer.');
  return numberValue(value);
};

export const XP_KO = Object.freeze({
  sanctions: Object.freeze({
    commands: {
      warn: '경고',
      deduct: '경고차감',
      kick: '추방',
      ban: '차단',
      check: '제재기록',
      timeout: '타임아웃',
    },
    descriptions: {
      warn: '대상에게 경고 또는 구두경고를 부여하고 사유를 기록합니다.',
      deduct: '대상의 경고 또는 구두경고를 차감하고 사유를 기록합니다.',
      kick: '대상을 서버에서 추방합니다.',
      ban: '대상을 서버에서 차단합니다.',
      check: '나 또는 대상의 경고와 최근 제재 기록을 나만 보기로 확인합니다.',
      timeout: '대상에게 입력한 기간 동안 타임아웃을 적용합니다.',
    },
    target: '대상',
    targetDescription: '제재하거나 기록을 확인할 사용자',
    amount: '개수',
    amountDescription: '부여하거나 차감할 경고 개수 (1~1,000)',
    reason: '사유',
    reasonDescription: '제재 사유 (최대 500자)',
    noReason: '사유 없음',
    failureReason: '실패 사유',
    actionDisplayFailed:
      '제재 처리 기록은 저장됐지만 결과 메시지 표시가 실패했어요. 중복 실행하지 말고 /제재기록에서 처리 결과를 확인해 주세요.',
    actionTitle: {
      kick: {
        succeeded: '✅ 추방했어요',
        pending: '추방 처리 대기',
        failed: '추방 실패',
        cancelled: '추방 취소됨',
      },
      ban: {
        succeeded: '✅ 차단했어요',
        pending: '차단 처리 대기',
        failed: '차단 실패',
        cancelled: '차단 취소됨',
      },
    },
    duration: '시간',
    durationDescription: '예: 1일 1시간 10분 (1분~28일)',
    timeoutDuration: (milliseconds) =>
      `${Math.floor(milliseconds / 86400000)}일 ${Math.floor(milliseconds / 3600000) % 24}시간 ${Math.floor(milliseconds / 60000) % 60}분`,
    timeoutEnd: '종료 일시 (KST)',
    timeoutDisplayFailed:
      '타임아웃 처리 기록은 저장됐지만 결과 메시지 표시가 실패했어요. 중복 실행하지 말고 /제재기록에서 처리 결과를 확인해 주세요.',
    timeoutTitle: {
      succeeded: '✅ 타임아웃을 적용했어요',
      pending: '타임아웃 처리 대기',
      failed: '타임아웃 적용 실패',
      cancelled: '타임아웃 취소됨',
    },
    warningType: '종류',
    warningTypeDescription:
      '경고 종류 (생략하면 경고 · 구두경고는 자동 차단 제외)',
    warningTypes: { warn: '경고', verbal: '구두경고' },
    grantedTitle: {
      warn: '✅ 경고를 지급했어요',
      verbal: '✅ 구두경고를 지급했어요',
    },
    currentWarning: '현재 경고',
    currentVerbalWarning: '현재 구두경고',
    processingResult: '처리 결과',
    verbalWarningHelp: '구두경고는 자동 차단 기준에 포함되지 않아요.',
    automaticDisabled: '자동 차단 꺼짐',
    grantDisplayFailed: {
      warn: '경고는 기록되었지만 결과 메시지 표시가 실패했어요. 다시 지급하지 말고 /제재기록으로 확인해 주세요.',
      verbal:
        '구두경고는 기록되었지만 결과 메시지 표시가 실패했어요. 다시 지급하지 말고 관리자에게 제재 설정 기록 확인을 요청해 주세요.',
    },
    grantedCount: (count, amount, threshold) =>
      `${numberValue(count)}${threshold ? ` / ${numberValue(threshold)}` : ''} (+${numberValue(amount)})`,
    verbalKind: { warn: '구두경고', deduct: '구두경고차감' },
    kind: {
      warn: '경고',
      deduct: '경고차감',
      kick: '추방',
      ban: '차단',
      timeout: '타임아웃',
      'auto-ban': '자동 차단',
    },
    states: {
      recorded: '기록됨',
      pending: '처리 대기',
      succeeded: '완료',
      failed: '실패',
      cancelled: '취소됨',
    },
    noHistory: '제재 기록이 없습니다.',
    recentHistory: '최근 제재 기록 (최대 10건)',
    systemReasons: {
      kick: '추방',
      ban: '차단',
      timeout: '타임아웃',
      SANCTION_THRESHOLD_CHANGED: '자동 차단 기준 변경',
      SANCTION_THRESHOLD_REACHED: '자동 차단 기준 도달',
    },
    checkTitle: '제재 기록',
    checkedCount: (count, threshold) =>
      `${numberValue(count)}${threshold ? ` / ${numberValue(threshold)}` : '개'}`,
    automaticPolicy: (threshold) =>
      threshold
        ? `자동 차단 기준 ${numberValue(threshold)}개`
        : '자동 차단 꺼짐',
    historyTime: (timestamp) => profileTimeFormat.format(timestamp),
    checkedAt: (timestamp) =>
      `조회 일시: ${profileTimeFormat.format(timestamp)} (KST)`,
    result: (result, command) =>
      ['warn', 'deduct'].includes(command)
        ? `<@${result.userId}> ${XP_KO.sanctions.warningTypes[result.warningType]} ${result.amount}개 ${command === 'warn' ? '부여' : '차감'} · 현재 **${result.countAfter}개**\n사유: ${escapeMarkdown(result.reason)}`
        : `<@${result.userId}> ${command === 'kick' ? '추방' : '차단'} ${result.state === 'succeeded' ? '완료' : '실패'}${result.errorCode ? `\n${XP_KO.errors[result.errorCode]}` : ''}`,
    autoResult: (result) =>
      `자동 차단: ${XP_KO.sanctions.states[result.state]}${result.errorCode ? `\n${XP_KO.errors[result.errorCode]}` : ''}`,
  }),
  personalRoles: Object.freeze({
    command: '갠역관리',
    description: '내 개인역할과 나눔역할을 관리합니다.',
    title: '갠역 관리',
    personal: '개인역할',
    shared: '나눔역할',
    choose: '편집할 역할',
    name: '이름 변경',
    color: '색상 변경',
    icon: '아이콘 변경',
    give: '나눔역할 지급',
    remove: '나눔역할 제거',
    giveAction: '추가',
    removeAction: '제거',
    chooseAgain: '다시 선택',
    shareSelection: (userId, roleId, removing) =>
      `선택한 회원: <@${userId}>\n나눔역할: <@&${roleId}>\n아래 ${removing ? '제거' : '추가'} 버튼을 눌러야 처리됩니다.`,
    ranking: '나눔역 순서',
    promote: '나눔역 순서 상승',
    shop: '갠역 상점',
    shopChoose: '상품 선택',
    shopBuy: '구매',
    shopConfirm: '구매 확인',
    welcome: '입장 환영 메시지',
    welcomePlaceholder: '{유저}님 {채널}에 어서오세요!',
    welcomeHelp:
      '{유저}: 새 나눔역 수령자 멘션\n{채널}: 전용 채널 이름(링크 아님)\n{역할}: 나눔역할 멘션·보유자 전체 알림',
    welcomeSaved:
      '입장 환영 메시지를 저장했습니다. 비워두면 환영 메시지를 보내지 않습니다.',
    welcomeNeedsChannel:
      '입장 환영 메시지를 저장했습니다. 대시보드 갠역 관리에서 전용 채널을 지정하면 새로 나눔역할을 받는 유저에게 전송됩니다.',
    quota: '나눔 한도 +1',
    channel: '전용 채널 개설',
    creation: '나눔역 개설',
    creationName: (name) => `${name} 나눔`,
    creationProduct:
      '나눔역이 없는 주인만 구매할 수 있습니다. 개인역할 이름에 「 나눔」을 붙인 역할을 나눔역 순서 가장 마지막에 만들고 자동 등록합니다. 주인에게 역할을 지급하지는 않습니다.',
    creationPurchased: (cost, roleId) =>
      `나눔역을 개설했습니다.\n사용 경험치: ${numberValue(cost)}xp\n등록된 나눔역할: <@&${roleId}>\n나눔역 순서 가장 마지막에 배치했습니다.`,
    shopHelp: '상품을 선택하고 구매를 진행해 주세요.',
    promotionProduct:
      '나눔역 순서를 한 칸 올립니다. 성공 후 12시간에 한 번 구매할 수 있습니다.',
    quotaProduct: (maximum) =>
      `나눔 인원 한도가 1명 늘어납니다. 반복 구매할 수 있으며 최대 ${numberValue(maximum)}명까지 가능합니다.`,
    channelProduct: (minimum) =>
      `나눔 인원 한도가 ${numberValue(minimum)}명 이상이어야 구매할 수 있습니다. 전용 채널 개설을 신청하면 관리자에게 알림이 전송되며, 관리자가 실제 채널을 개설합니다.`,
    shopPrice: (cost) => `${numberValue(cost)}xp`,
    shopPurchaseConfirm: (name, cost) =>
      `${name} 상품을 ${numberValue(cost)}xp에 구매할까요?`,
    quotaPurchased: (cost, maximum) =>
      `나눔 한도 +1 상품을 구매했습니다.\n사용 경험치: ${numberValue(cost)}xp\n나눔 인원 한도: ${numberValue(maximum)}명`,
    channelPurchased: (cost) =>
      `전용 채널 개설 상품을 구매했습니다.\n사용 경험치: ${numberValue(cost)}xp\n전용 채널 구매 상태를 반영했습니다. 관리자 개설 알림이 전송되며, 실패하면 자동 재시도합니다.`,
    channelNoticeTitle: '전용 채널 개설 요청',
    channelNotice: (userId, cost) =>
      `구매자: <@${userId}>\n사용 경험치: ${numberValue(cost)}xp\n구매 완료 · 관리자의 전용 채널 개설이 필요합니다.`,
    confirm: '순서 상승 확인',
    cancel: '취소',
    next: '다음',
    previous: '이전',
    nameInput: '새 역할 이름',
    primary: '첫 번째 색상 (#RRGGBB)',
    secondary: '두 번째 색상 (그라데이션 · 선택)',
    colorPlaceholder: '#RRGGBB',
    iconInput: 'PNG·JPEG·WebP · 256 KiB 이하',
    target: '나눔역할을 지급할 회원을 선택한 뒤 추가 버튼을 눌러 주세요.',
    removeTarget: '나눔역할을 제거할 회원 선택',
    noRecipients:
      '제거할 수 있는 나눔역할 보유자가 없습니다. 봇은 목록에서 제외됩니다.',
    recipientUsername: (username) => `디스코드 ID: ${username}`,
    removalPage: (page, pages, count) =>
      `현재 나눔역할 보유자 중 회원을 선택한 뒤 제거 버튼을 눌러 주세요. 봇은 목록에서 제외됩니다.\n${numberValue(page)} / ${numberValue(pages)}페이지 · ${numberValue(count)}명`,
    saved: '역할을 변경했습니다.',
    changedRole: (roleId) => `대상 역할: <@&${roleId}>`,
    nameChanged: (before, after) => `이름: ${before} → ${after}`,
    primaryChanged: (before, after) => `첫 번째 색상: ${before} → ${after}`,
    secondaryChanged: (before, after) => `두 번째 색상: ${before} → ${after}`,
    noSecondaryColor: '사용 안 함',
    iconChanged: (name) => `아이콘: ${name}로 변경`,
    unchanged: '이미 요청한 상태입니다.',
    given: '나눔역할을 지급했습니다.',
    removed: '나눔역할을 제거했습니다.',
    highest: '이미 가장 앞 순서입니다. 경험치를 차감하지 않았습니다.',
    emptyRanking: '등록된 나눔역할이 없습니다.',
    unregisteredOwner: '미등록 주인',
    help: '이름·색상·아이콘을 변경할 역할을 선택해 주세요. 색상을 두 개 입력하면 그라데이션이 적용됩니다.',
    details: (roleId, maxRecipients) =>
      `편집 중: <@&${roleId}>\n나눔 한도: ${numberValue(maxRecipients)}명`,
    promotionConfirm: (cost) =>
      `나눔역할 순서를 한 칸 올릴까요?\n성공하면 ${numberValue(cost)}xp를 사용하며, 12시간 뒤 다시 사용할 수 있습니다.`,
    promoted: (cost) =>
      `나눔역할 순서를 한 칸 올렸습니다. ${numberValue(cost)}xp를 사용했습니다.`,
    cooldown: (minutes) =>
      `순서 상승은 성공 후 12시간에 한 번 가능합니다. 약 ${numberValue(minutes)}분 뒤 다시 시도해 주세요.`,
    rankingEntry: ({ rank, userId, roleId }) =>
      `${rank}번: ${userId ? `<@${userId}>` : XP_KO.personalRoles.unregisteredOwner} - <@&${roleId}>`,
  }),
  quiz: Object.freeze({
    command: '퀴즈',
    description: '퀴즈에 도전하고 전부 정답이면 한 번만 보상을 받습니다.',
    cooldown: (seconds) =>
      `${XP_ERRORS_KO.QUIZ_COOLDOWN}\n남은 시간: ${Math.floor(seconds / 60)}분 ${seconds % 60}초`,
    remainingHints: (count) =>
      `남은 힌트 ${count}회 · 정답을 맞히면 다음 문제로 넘어가요.`,
    hintButton: (count) => `힌트 보기 · ${count}회 남음`,
    answerButton: '정답 입력',
    answerLabel: '정답',
    modalTitle: '퀴즈 정답 입력',
    hintTitle: '퀴즈 힌트',
    hintCountdown: (seconds) => `${seconds}초 뒤 자동으로 삭제됩니다.`,
    endingDefault: '퀴즈를 모두 완료했습니다!',
    retry: (count) =>
      `> 틀렸습니다. 다시 시도해보세요!\n> -# (남은 재도전 ${count})`,
    failed: '저런, 실패했습니다. 다시 시도해보세요! ㅠㅠ',
  }),
  numberValue,
  profileCommand: '프로필',
  profileDescription: '레벨, 활동 순위와 게임 전적을 한 장으로 확인합니다.',
  profileTargetOption: '목표레벨',
  profileTargetDescription: '목표 레벨입니다. 기본값은 바로 다음 레벨입니다.',
  profileDaysDescription:
    '활동·게임 전적 기간(1~30일)입니다. 생략하면 활동 7일·게임 전체를 표시합니다.',
  profileViewMemberDescription:
    '프로필을 확인할 회원입니다. 생략하면 본인 프로필을 표시합니다.',
  santaReview: Object.freeze({
    title: '산타 미니게임 의심 패턴 감지',
    disclaimer:
      '자동화가 확정된 것은 아닙니다. 리플레이를 확인해 주세요. 보상 취소나 자동 제재는 하지 않았습니다.',
    member: '회원',
    time: '생존 시간',
    seconds: '초',
    attempts: '누적 도전 횟수',
    signals: '검토할 패턴',
    replay: '관리자 리플레이',
    open: '리플레이 열기',
    reasons: Object.freeze({
      REGULAR_INPUT:
        '30초 이상에 걸쳐 입력 변경 간격의 95% 이상이 동일합니다(키보드 입력 40회 이상).',
      REPEATED_SEQUENCE:
        '동일한 방향·간격 조합이 30초 이상에 걸쳐 8회 이상 반복됩니다.',
      REPEATED_TRACE:
        '같은 회원의 서로 다른 게임에서 동일한 입력 기록이 3회 이상 제출되었습니다.',
    }),
  }),
  profileCard: Object.freeze({
    title: 'Recording...',
    subtitle: '오늘의 일탈, 경험치로 기록 중',
    admin: 'Admin',
    female: '여자',
    male: '남자',
    unknownGender: '미확인',
    tiers: Object.freeze({
      common: 'Common',
      uncommon: 'Uncommon',
      rare: 'Rare',
      epic: 'Epic',
      legendary: 'Legendary',
      god: 'God',
    }),
    noHiddenRole: '히든 역할 없음',
    hiddenRoles: '보유 히든 역할',
    level: '레벨 진행도',
    currentXp: '보유 경험치',
    remainingXp: '목표까지 필요한 경험치',
    completed: '목표 달성',
    rank: '서버 순위',
    giftedXp: '선물한 경험치',
    lifetime: '전체 활동',
    lifetimeRow: '전체',
    periodRow: (days) => `최근 ${days}일`,
    messages: '메시지 수',
    voice: '누적 음성 시간',
    period: (days) => `최근 ${days}일 활동`,
    games: '전체 게임 전적',
    rounds: '총 플레이',
    wagered: '사용한 XP',
    net: '순이익',
    rate: '이익률',
    footer: 'OFF THE RECORD',
    brand: '오프레코드',
    system: '개인 활동 기록',
    nickname: '서버 닉네임',
    representative: '대표 히든 역할',
    messageRank: '서버 메시지 순위',
    voiceRank: '서버 음성 순위',
    displayTime: '표시 시점 기준',
    timestamp: (timestamp) => {
      if (!Number.isFinite(timestamp))
        throw new RangeError('Profile timestamp must be finite.');
      const parts = Object.fromEntries(
        profileTimeFormat
          .formatToParts(timestamp)
          .map(({ type, value }) => [type, value]),
      );
      return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} KST`;
    },
    targetLevel: (level) => `목표 레벨  Lv.${numberValue(level)}`,
    voiceDuration: (hours, minutes) =>
      `${numberValue(hours)}시간 ${numberValue(minutes)}분`,
  }),
  profileGamesButton: '상세 게임 전적',
  profileGiftsButton: '선물 상세 기록',
  profileGiftsTitle: '선물 상세 기록',
  profileGiftsOwner: (userId) => `<@${userId}>님의 선물 기록`,
  profileGiftsRecipient: '받은 사람',
  profileGiftsXp: '선물한 경험치',
  profileGiftsEmpty: '아직 선물한 경험치가 없어요.',
  profileGiftsTotal: (value) => `총 경험치 ${wholeXpNumber(value)}xp`,
  profileGiftsFooter:
    '수수료 차감 전 기준 · 도입 전 기록은 남아 있는 선물 로그 기준',
  profileGiftsPage: (page, pages) =>
    `${numberValue(page)} / ${numberValue(pages)} 페이지`,
  profileGiftsPrevious: '이전',
  profileGiftsNext: '다음',
  casinoBanCommand: '카지노금지',
  casinoBanDescription:
    '카지노 이용을 금지하거나 남은기간·조기 해제를 확인합니다.',
  casinoDaysOption: '기간',
  casinoDaysDescription:
    '금지 기간(일)입니다. 기본 1일이며 1일은 24시간입니다.',
  casinoTargetOption: '대상',
  casinoTargetDescription:
    '본인은 누구나 지정할 수 있고, 다른 회원은 카지노 금지 관리자만 지정할 수 있습니다.',
  casinoActionOption: '옵션',
  casinoActionDescription:
    '본인의 남은기간을 조회하거나 경험치를 지불하여 해제합니다.',
  casinoRemaining: '남은기간',
  casinoRelease: '해제',
  casinoContactAdmin: '관리자 문의',
  casinoTime: (remainingMs) => {
    const seconds = Math.ceil(remainingMs / 1000);
    return `${numberValue(Math.floor(seconds / 3600))}시간 ${numberValue(Math.floor(seconds / 60) % 60)}분 ${numberValue(seconds % 60)}초`;
  },
  casinoStatus: (status) =>
    `카지노 금지 남은기간: ${status.remainingMs === null ? '관리자 문의' : XP_KO.casinoTime(status.remainingMs)}${status.state !== 'active' ? '\n역할 처리가 진행 중입니다.' : ''}`,
  casinoGranted: (result, roleId) =>
    result.state === 'removed'
      ? '이미 해제된 요청입니다. 새로 부여하려면 명령어를 다시 실행해 주세요.'
      : `${userMention(result.userId)}에게 ${roleMention(roleId)}${result.state === 'active' ? '을 부여했습니다' : ' 부여 요청을 접수했습니다. 역할 부여를 자동으로 재시도합니다.'}\n종료: <t:${Math.floor(result.expiresAt / 1000)}:F>`,
  casinoReleasePreview: (amountXp) =>
    `조기 해제 예상 비용: **${numberValue(amountXp)} xp**\n보유 경험치의 50%와 10,000 xp 중 더 큰 값을 기준으로 하되, 보유 경험치까지만 차감합니다. 확인 시 차감되며 레벨이 내려갈 수 있습니다. 비용이 바뀌면 다시 확인해야 합니다.`,
  casinoReleaseConfirm: '확인하고 해제',
  casinoReleaseCancelled:
    '카지노 금지 해제를 취소했습니다. 경험치는 차감되지 않았습니다.',
  casinoReleased: (result) =>
    `${numberValue(result.amountXp)} xp를 지불했습니다.\n${result.pending ? '역할 해제가 지연되어 자동 재시도 중입니다. 추가 차감은 없습니다. 계속 지연되면 관리자에게 문의해 주세요.' : '카지노 금지가 해제되었습니다.'}`,
  autoReplyJun: '준',
  logMessageLabel: '원본 메시지',
  logMessageLinkText: '메시지로 이동',
  logMessageIdLabel: '메시지 번호',
  compactDetailsLabel: '상세 정보',
  detailLine: (...entries) =>
    entries.map(([label, value]) => `**${label}:** ${value}`).join(' · '),
  defaultShopCategory: '열람권',
  rolePermissions: Object.freeze({
    CreateInstantInvite: '초대 만들기',
    KickMembers: '멤버 추방',
    BanMembers: '멤버 차단',
    Administrator: '관리자',
    ManageChannels: '채널 관리',
    ManageGuild: '서버 관리',
    AddReactions: '반응 추가',
    ViewAuditLog: '감사 로그 보기',
    PrioritySpeaker: '우선 발언권',
    Stream: '영상',
    ViewChannel: '채널 보기',
    SendMessages: '메시지 보내기',
    SendTTSMessages: '음성 변환 메시지 보내기',
    ManageMessages: '메시지 관리',
    EmbedLinks: '링크 임베드',
    AttachFiles: '파일 첨부',
    ReadMessageHistory: '메시지 기록 보기',
    MentionEveryone: '전체 멘션',
    UseExternalEmojis: '외부 이모지 사용',
    ViewGuildInsights: '서버 인사이트 보기',
    Connect: '음성 채널 연결',
    Speak: '말하기',
    MuteMembers: '멤버 음소거',
    DeafenMembers: '멤버 헤드셋 음소거',
    MoveMembers: '멤버 이동',
    UseVAD: '음성 감지 사용',
    ChangeNickname: '별명 변경',
    ManageNicknames: '별명 관리',
    ManageRoles: '역할 관리',
    ManageWebhooks: '웹후크 관리',
    ManageGuildExpressions: '이모지·스티커·사운드 관리',
    UseApplicationCommands: '앱 명령어 사용',
    RequestToSpeak: '발언 요청',
    ManageEvents: '이벤트 관리',
    ManageThreads: '스레드 관리',
    CreatePublicThreads: '공개 스레드 만들기',
    CreatePrivateThreads: '비공개 스레드 만들기',
    UseExternalStickers: '외부 스티커 사용',
    SendMessagesInThreads: '스레드에서 메시지 보내기',
    UseEmbeddedActivities: '활동 사용',
    ModerateMembers: '멤버 타임아웃',
    ViewCreatorMonetizationAnalytics: '수익 창출 분석 보기',
    UseSoundboard: '사운드보드 사용',
    CreateGuildExpressions: '이모지·스티커·사운드 만들기',
    CreateEvents: '이벤트 만들기',
    UseExternalSounds: '외부 사운드 사용',
    SendVoiceMessages: '음성 메시지 보내기',
    SetVoiceChannelStatus: '음성 채널 상태 설정',
    SendPolls: '투표 만들기',
    UseExternalApps: '외부 앱 사용',
    PinMessages: '메시지 고정',
    BypassSlowmode: '저속 모드 무시',
  }),
  shopHelp:
    '활동으로 모은 경험치로 나만의 영구 역할을 만나 보세요. 경험치를 사용하면 레벨도 내려갈 수 있어요.',
  departedMember: '탈퇴한 사용자',
  rankCommand: '랭크',
  rankDescription: '경험치, 레벨, 순위와 누적 활동을 확인합니다.',
  levelCommand: '레벨',
  levelDescription: '목표 레벨까지 필요한 경험치와 진행도를 확인합니다.',
  levelTargetOption: '목표',
  levelTargetDescription:
    '목표 레벨입니다. 생략하면 대상의 다음 레벨을 확인합니다.',
  levelMemberDescription:
    '진행도를 확인할 회원입니다. 생략하면 본인을 조회합니다.',
  levelCurrentXpLabel: '현재 경험치',
  levelTargetXpLabel: '목표 경험치',
  levelRemainingXpLabel: '남은 경험치',
  levelProgressLabel: '진행률',
  levelTargetCompleted: '이미 목표 레벨을 달성했습니다.',
  levelTipMessages: Object.freeze({
    casinoText:
      '🎰 카지노 출석률은 이미 만렙! 레벨도 올리고 싶다면 카지노는 잠깐 쉬고, 채팅이나 음챗으로 경험치를 차곡차곡 모아보세요.',
    voiceText:
      '🎧 음성 채널에 자리 하나 잡아볼까요? 혼자 있어도, 잠수방에 있어도 경험치가 쌓여요! 단, 본인 음소거·헤드셋 음소거 중에는 획득량이 {감소율}% 줄어들어요.',
    chatText:
      '💬 키보드에도 출근 도장을 찍어주세요! 채팅으로 경험치를 모을 수 있어요. 단, 도배는 경험치 파밍이 아니라 관리자 소환술입니다.',
    steadyText:
      '🌱 채팅도 음챗도 꾸준히, 아주 좋은 페이스예요! 매일 출석도 잊지 마세요. 다음 레벨이 기다리고 있어요!',
  }),
  levelTipsText: ({
    kinds,
    voiceMuteReductionPercent,
    settings = XP_KO.levelTipMessages,
  }) => {
    const tips = {
      casino: settings.casinoText,
      voice: settings.voiceText.replaceAll(
        '{감소율}',
        numberValue(voiceMuteReductionPercent),
      ),
      chat: settings.chatText,
      steady: settings.steadyText,
    };
    return kinds.map((kind) => tips[kind]).join('\n');
  },
  levelTargetTitle: (name) => `${escapeMarkdown(name)}님의 레벨 목표`,
  levelTargetGauge: ({ currentLevel, targetLevel, progress, completed }) => {
    const filled = completed ? 20 : Math.min(19, Math.floor(progress * 20));
    return `${numberValue(currentLevel)}레벨 \`${'▰'.repeat(filled)}${'▱'.repeat(20 - filled)}\` ${numberValue(targetLevel)}레벨`;
  },
  levelTargetPercent: ({ progress, completed }) =>
    `${new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 2 }).format(
      completed ? 100 : Math.min(99.99, Math.round(progress * 10000) / 100),
    )}%`,
  leaderboardCommand: '순위',
  leaderboardDescription: '경험치와 출석 상위 열 명의 순위를 확인합니다.',
  statsCommand: '통계',
  statsDescription: '최근 활동과 서버 게임 전적 통계를 확인합니다.',
  statsAllOption: '전체',
  statsAllDescription:
    '월별 요약과 최근 상세 기록을 합친 전체 통계를 확인합니다.',
  historyHelp:
    '전체 통계 = 월별 요약 + 최근 30일 상세 기록 · 이전 개별 내역은 보관하지 않습니다.',
  attendanceCommand: '출석',
  attendanceDescription: '오늘의 출석 경험치를 받습니다.',
  memberOption: '대상',
  profileMemberDescription: '활동 정보를 확인할 회원을 선택합니다.',
  statsMemberDescription:
    '통계를 확인할 회원을 선택합니다. 기본값은 서버 전체입니다.',
  daysOption: '기간',
  daysDescription:
    '한국 시간 기준 오늘을 포함한 조회 기간입니다. 1일부터 30일까지 선택합니다.',
  xpLabel: '경험치',
  xpUnit: 'xp',
  levelLabel: '레벨',
  rankLabel: '순위',
  nextLevelLabel: '다음 레벨',
  messagesLabel: '메시지 수',
  voiceLabel: '누적 음성 시간',
  earnedXpLabel: '획득 경험치',
  participantsLabel: '활동 회원 수',
  serverName: '서버',
  unranked: '순위 없음',
  leaderboardTitle: '경험치 순위',
  emptyLeaderboard: '아직 기록된 활동이 없습니다.',
  attendanceAlready: '오늘은 이미 출석했습니다.',
  attendanceTitle: '내 출석 현황',
  attendanceTotalLabel: '누적 출석',
  attendanceStreakLabel: '연속 출석',
  attendanceCard: Object.freeze({
    title: '출석 기록',
    month: (year, month) => `${year}년 ${month}월`,
    dayUnit: '일',
    currentMonth: '이번 달',
    total: '누적 출석',
    best: '최고 연속',
    days: (value) => `${numberValue(value)}일`,
    count: (value) => `${numberValue(value)}회`,
    progressLabel: '최고 기록까지',
    progress: (streak, best) => `${numberValue(streak)} / ${numberValue(best)}`,
    record: '기록 달성',
    weekdays: Object.freeze(['일', '월', '화', '수', '목', '금', '토']),
  }),
  attendanceTotalTitle: '누적 출석 순위',
  attendanceStreakTitle: '연속 출석 순위',
  ownRankLabel: '내 순위',
  xpRankingButton: '경험치 순위',
  attendanceTotalButton: '누적 출석 순위',
  attendanceStreakButton: '연속 출석 순위',
  trackingUnavailable:
    '아직 이 서버의 활동 기록을 준비하고 있습니다. 잠시 후 다시 시도해 주세요.',
  commandFailure: '명령어를 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.',
  commandQueueProcessing: '요청을 처리하고 있습니다.',
  commandQueueWaiting: '요청이 많아 순서대로 처리하고 있어요.',
  dashboardCommand: '대시보드',
  dashboardDescription: '오프레코드 대시보드 웹페이지를 엽니다.',
  dashboardIntro: '아래 버튼을 눌러 오프레코드 대시보드를 열어 주세요.',
  dashboardButton: '대시보드 열기',
  webShopButton: '웹 상점 열기',
  shopCommand: '상점',
  shopDescription: '경험치로 영구 역할 상품을 구매합니다.',
  giftCommand: '경험치선물',
  giftDescription:
    '보내는 경험치에서 선물 차감분을 제외하고 다른 회원에게 전달합니다.',
  addCommand: '경험치추가',
  removeCommand: '경험치제거',
  adjustDescription:
    '(Admin) 회원의 경험치를 변경합니다. 사유는 선택 입력입니다.',
  raffleCommand: '경험치추첨',
  raffleDescription:
    '시간제 경험치 추첨을 시작합니다. 기본 5분 뒤 당첨자 1명을 뽑습니다.',
  raffleParticipantsLabel: '참여 인원',
  raffleLabels: Object.freeze({
    actor: '실행자',
    prize: '획득 경험치',
    winners: '당첨 인원',
    used: '사용 경험치',
    fee: '추첨 차감분',
    role: '대상 역할',
    levels: '레벨 범위',
    ends: '종료',
    winner: '당첨자',
  }),
  raffleAllRoles: '전체',
  raffleUnlimitedLevel: '제한 없음',
  raffleNoDeduction: '실행자 경험치 차감 없음',
  raffleWinnerNotification: (userId, amount) =>
    `<@${userId}> 추첨에 당첨되어 ${numberValue(amount)}xp를 받았습니다!`,
  raffleEligibilityHelp:
    '역할과 레벨 조건을 모두 충족해야 하며, 실행자는 당첨 대상에서 제외됩니다.',
  raffleParticipationHelp: (useButton) =>
    useButton
      ? '참여 버튼을 눌러 신청하세요. 추첨 시 조건을 다시 확인합니다.'
      : '참여 버튼 없이 종료 시 조건에 맞는 전체 서버원 중 추첨합니다.',
  raffleFinishHelp:
    '실행자 또는 추첨 관리자는 추첨 실행 버튼으로 지금 종료할 수 있습니다.',
  raffleParticipantsValue: (count) => {
    if (!Number.isSafeInteger(count) || count < 0)
      throw new TypeError(
        'Raffle participant count must be a nonnegative safe integer.',
      );
    return `${numberValue(count)}명`;
  },
  ordersCommand: '내구매',
  ordersDescription: '본인의 최근 역할 상품 구매 내역을 확인합니다.',
  logTitles: Object.freeze({
    purchase: '🛍️ 역할 구매 완료',
    refund: '↩️ 역할 구매 경험치 반환',
    raffle: '🎉 경험치 추첨 결과',
    cancelled: '🚫 경험치 추첨 취소',
    gift: '🎁 경험치 선물',
    xp: '🛠️ 관리자 경험치 조정',
    forumReward: '🏆 포럼 반응 보상 지급',
    forumRevoke: '🧹 포럼 반응 보상 회수',
    quizReward: '퀴즈 전체 정답 보상',
    quizCompleted: '퀴즈 완수',
    santaReward: '산타 미니게임 성공 보상',
    personalRolePurchase: '갠역 상점 구매 완료',
    personalRoleRefund: '갠역 상점 구매 취소',
    personalRoleManage: '갠역 관리 내역',
  }),
  logFields: Object.freeze({
    actorId: '실행자',
    userId: '대상 회원',
    winnerId: '당첨자',
    title: '상품명',
    roleId: '역할',
    orderId: '주문 번호',
    raffleId: '추첨 번호',
    amountXp: '경험치',
    refundXp: '돌려받은 경험치',
    feeXp: '차감분',
    receivedXp: '전달된 경험치',
    deltaXp: '실제 변경 경험치',
    operation: '처리 방식',
    memberCount: '대상 회원 수',
    reason: '사유',
    forfeited: '초기화 이전 경험치 복원 없음',
    forumId: '포럼',
    threshold: '달성 단계(반응 수)',
    reactionCount: '현재 최다 반응 수',
    recoveredXp: '회수한 경험치',
    shortfallXp: '보유량 부족으로 회수하지 못한 경험치',
    roleIds: '회수 검토 역할',
    rewardRoleIds: '보상 역할',
    attempts: '도전 횟수',
    personalRoleProduct: '구매 항목',
    personalRoleAction: '관리 작업',
    personalRoleState: '처리 결과',
    personalRoleFields: '변경 항목',
    personalRolePreviousName: '변경 전 이름',
    personalRoleName: '변경 후 이름',
    personalRoleColors: '변경 후 색상',
    personalRoleIcon: '아이콘',
    maxRecipients: '나눔 인원 한도',
    dedicatedChannelId: '전용 채널',
  }),
  logPersonalRoleProducts: Object.freeze({
    promotion: '나눔역 순서 상승',
    quota: '나눔 인원 한도 추가',
    channel: '전용 채널 개설',
    creation: '나눔역 개설',
  }),
  logPersonalRoleActions: Object.freeze({
    'personalroles.edit': '역할 꾸미기',
    'personalroles.give': '나눔역 지급',
    'personalroles.remove': '나눔역 회수',
    'personalroles.welcome.edit': '환영메시지 설정',
  }),
  logPersonalRoleStates: Object.freeze({
    completed: '완료',
    refunded: '경험치 반환 완료',
    refund_forfeited: '초기화로 경험치 반환 없음',
    enabled: '사용',
    disabled: '사용 안 함',
    updated: '변경',
    removed: '삭제',
  }),
  logPersonalRoleFields: Object.freeze({
    name: '이름',
    colors: '색상',
    icon: '아이콘',
  }),
  logOperations: Object.freeze({ add: '추가', remove: '제거', set: '설정' }),
  logReasons: Object.freeze({
    ROLE_UNAVAILABLE: '역할을 지급할 수 없어 사용 경험치를 반환했습니다.',
    MANUAL_REFUND: '관리자가 사용 경험치를 반환했습니다.',
    SERVER_CHANGED: '봇의 대상 서버가 변경되었습니다.',
    ANNOUNCEMENT_FAILED: '추첨 참여 안내를 게시하지 못했습니다.',
    NO_CANDIDATES: '조건에 맞는 참여자가 없습니다.',
    FORUM_IMAGES_REMOVED: '포스트 원문의 사진이 모두 삭제되었습니다.',
    FORUM_MEDIA_REMOVED: '포스트 원문의 사진과 동영상이 모두 삭제되었습니다.',
    FORUM_POST_DELETED: '포스트가 삭제되었습니다.',
    QUIZ_ROLE_QUEUED: '역할 보상은 작업 대기열에서 순서대로 적용됩니다.',
    SANTA_ROLE_QUEUED: '역할 보상은 작업 대기열에서 순서대로 적용됩니다.',
  }),
  forumNoticeRewards: (xp, roleIds) =>
    [
      ...(xp > 0 ? [`${wholeXpNumber(xp)}xp`] : []),
      ...(roleIds.length
        ? [roleIds.map((id) => roleMention(id)).join(', ')]
        : []),
    ].join('와 '),
  forumRewardNotice: (userId, count, xp, roleIds) =>
    `${userMention(userId)}, 반응 ${numberValue(count)}개 보상 ${XP_KO.forumNoticeRewards(xp, roleIds)} 지급해드렸습니다!`,
  forumRevokeNotice: (reason, xp, roleIds) =>
    `${['IMAGES_REMOVED', 'MEDIA_REMOVED'].includes(reason) ? '포스트 파일 삭제로' : '포스트 삭제로'} 인해, 지급되었던 보상 ${XP_KO.forumNoticeRewards(xp, roleIds)} 회수하였습니다.`,
  amountOption: '경험치',
  amountDescription:
    '사용하거나 지급·조정할 경험치입니다. 양의 정수를 입력하세요.',
  allInAmountDescription:
    '"올인" 입력 시 사용 가능한 경험치를 최대 한도까지 사용합니다.',
  reasonOption: '사유',
  reasonDescription:
    '관리 기록에 남길 변경 사유입니다. 생략하면 사유 미입력으로 기록합니다.',
  adjustReasonOmitted: '사유 미입력',
  winnersOption: '인원',
  winnersDescription: '중복 없이 추첨할 당첨 인원입니다.',
  roleOption: '역할',
  roleDescription: '이 역할을 현재 보유한 회원만 추첨합니다.',
  choiceOption: '선택',
  choiceDescription:
    '맞힐 결과를 선택합니다. 획득 경험치는 사용한 경험치를 포함합니다.',
  games: Object.freeze({
    rps: {
      command: '가위바위보',
      description:
        '봇과 경험치를 걸고 가위바위보를 합니다. 비기면 묻고 더블을 선택할 수 있습니다.',
    },
    slots: {
      command: '슬롯',
      description: '슬롯을 돌립니다. 기본 장기 총 지급률은 94%입니다.',
    },
    wheel: {
      command: '돌림판',
      description: '돌림판을 돌립니다. 기본 장기 총 지급률은 94%입니다.',
    },
    oddEven: {
      command: '홀짝',
      description:
        '서버원과 경험치를 걸고 비공개 홀짝 선택을 맞히는 대결을 시작합니다.',
    },
    dice: {
      command: '주사위',
      description:
        '서버원과 주사위 대결을 시작합니다. 무승부에서는 묻고 더블을 선택할 수 있습니다.',
    },
  }),
  gameChoices: Object.freeze({ odd: '홀', even: '짝' }),
  gameTestNotice: '오너 전용 비공개 테스트 · 실제 경험치로 정산됩니다.',
  gameNpc: '테스트 봇',
  gameNpcWin: '테스트 봇 승리!',
  rps: Object.freeze({
    title: '가위바위보',
    player: '도전자',
    hands: Object.freeze({ rock: '바위', scissors: '가위', paper: '보' }),
    states: Object.freeze({
      choosing: '너의 선택은?',
      revealing: '가위! 바위! 보!',
      draw: '또 똑같잖아?!',
      win: '내가 이겼다!',
      lose: '졌다...',
      drawEnd: '이번 승부는 여기까지!',
    }),
    stake: '지금 걸린 경험치',
    fee: '대전료 선차감',
    payout: '획득한 경험치',
    net: '경험치 변동',
    possible: '승리하면',
    selection: (hand) => `내 선택 · ${hand}`,
    versus: (left, right) => `${left} 대 ${right}!`,
    eitherStop: '또는 포기',
    shouts: Object.freeze(['가위!', '바위!', '보!!']),
    multiplier: (value) => `승리 시 ${numberValue(value)}배`,
    round: (value) =>
      value === 1
        ? '승부'
        : value === 2
          ? '묻고 더블'
          : `묻고 더블 ${wholeXpNumber(value - 1)}차`,
    choose: '아래에서 하나를 골라!',
    double: '묻고 더블',
    stop: '포기',
    drawHelp:
      '묻고 더블: 현재 걸린 경험치만큼 추가해 다시 선택합니다. 남은 경험치가 부족하면 가능한 만큼만 추가하며, 추가 차감분은 없습니다.\n포기: 현재 걸린 경험치를 반환하고 최초 차감분만 유지합니다.',
    timeout: (deadline) =>
      `<t:${Math.floor(deadline / 1000)}:R>까지 선택하지 않으면 취소하고 최초 차감분까지 반환합니다.`,
    feeHelp: '처음 사용한 경험치의 6% 차감 · 경험치는 정수 반올림',
    cancelled: (refund) =>
      `가위바위보가 취소되었습니다. 최초 차감분을 포함해 ${wholeXpNumber(refund)} xp를 반환했습니다.`,
    completed: (balance) =>
      `정산 완료 · 잔여 경험치 ${wholeXpNumber(balance)} xp`,
    insufficientDouble:
      '남은 경험치가 없으면 추가 차감 없이 현재 걸린 경험치로 계속합니다.',
  }),
  pvpVersus: '대',
  pvpCancel: '대결 취소',
  pvpRoll: '주사위 굴리기',
  pvpRolling: '주사위 굴리는 중',
  pvpDouble: '묻고 더블',
  pvpDraw: '무승부',
  pvpResult: '결과',
  pvpCancelled: '대결 취소',
  pvpDecisionLabel: '무승부 선택',
  pvpDeadlineLabel: '참여 기한',
  pvpNetLabel: '경험치 변동',
  pvpBalanceLabel: '잔여 경험치',
  pvpBalanceUnknown: '기존 대결의 잔여 경험치 기록이 없습니다.',
  pvpBalance(userId, xp) {
    return `${userMention(userId)}: ${xp === undefined ? XP_KO.pvpBalanceUnknown : `${wholeXpNumber(xp)} ${XP_KO.xpUnit}`}`;
  },
  pvpDoubleSelected: '묻고 더블 선택 완료',
  pvpChoiceWaiting: '선택 대기',
  pvpWaitingAck: '대결방이 열렸습니다. 상대의 참여를 기다립니다.',
  pvpDecisionAck: '선택을 반영했습니다. 공개 대결 메시지를 확인해 주세요.',
  pvpCompletedAck:
    '대결이 종료되어 정산을 완료했습니다. 공개 결과를 확인해 주세요.',
  pvpCancelledAck: '대결이 취소되었습니다. 환급 결과를 확인해 주세요.',
  pvpDeliveryPending:
    '대결 메시지를 표시하지 못해 자동 재시도 중입니다. 미참여 대결은 기한 만료 시 전액 환급되며, 완료된 정산은 유지됩니다.',
  pvpXpValue: (value) => XP_KO.xpValue(value),
  pvpSelectHelp: (amount) =>
    `${XP_KO.pvpXpValue(amount)}를 예치했습니다.\n홀 또는 짝을 선택해 주세요. 상대에게는 선택 내용이 공개되지 않습니다.`,
  pvpWaitingHelp: (userId, amount, game) =>
    `${userMention(userId)}님이 **${XP_KO.pvpXpValue(amount)}**를 걸었습니다.\n${game === 'dice' ? '같은 경험치를 걸고 주사위를 굴려 큰 숫자를 낸 사람이 승리합니다.' : '같은 경험치를 걸고 호스트의 비공개 홀짝 선택을 맞혀 보세요.'}`,
  pvpWinFee: (fee) => `승리금 수수료 ${numberValue(fee)}% · 승자 원금은 제외`,
  pvpDrawFee: (fee) => `무승부 수수료 ${numberValue(fee)}% · 양쪽 동일 반환`,
  pvpStake: (amount) => `최종 내기 ${XP_KO.pvpXpValue(amount)}`,
  pvpWaitDeadline: (deadline) =>
    `<t:${Math.floor(deadline / 1000)}:R>까지 상대가 참여하지 않으면 취소·전액 환급됩니다.`,
  pvpDrawDeadline: (deadline, fee) =>
    `<t:${Math.floor(deadline / 1000)}:R>까지 양쪽 모두 묻고 더블을 선택하지 않으면 ${numberValue(fee)}% 차감 후 동일 반환됩니다.`,
  pvpDrawHelp: (amount, fee) =>
    `양쪽 모두 묻고 더블을 선택하면 최대 ${XP_KO.pvpXpValue(amount * 2)}로 다시 굴립니다. 자금이 부족하면 적은 사람의 가능한 금액에 맞춥니다.\n한쪽이 무승부를 선택하면 예치금에서 ${numberValue(fee)}%를 차감하고 동일하게 반환합니다.`,
  pvpDiceFaces: (creator, opponent) => `🎲 ${creator} 대 🎲 ${opponent}`,
  pvpAnswer: (answer) => `정답은 **${answer}**입니다.`,
  pvpWinner: (userId) => `🏆 ${userMention(userId)} 승리!`,
  pvpNet: (userId, amount) =>
    `${userMention(userId)} ${Math.round(amount) > 0 ? '+' : ''}${XP_KO.pvpXpValue(amount)}`,
  pvpRefund: (userId, amount) =>
    `${userMention(userId)} 환급 ${XP_KO.pvpXpValue(amount)}`,
  pvpCancelReasons: Object.freeze({
    CASINO_BANNED: '참여자가 카지노 금지 상태가 되어 대결을 취소했습니다.',
    TIMEOUT: '참여 기한이 만료되었습니다.',
    MEMBER_CHANGED: '참여자의 서버 가입 상태가 변경되었습니다.',
    DISABLED: '게임이 비활성화되었습니다.',
    HOST_CANCELLED: '호스트가 대결을 취소했습니다.',
    leave: '참여자가 서버를 나가 대결을 취소했습니다.',
    rejoin: '참여자가 다시 가입해 대결을 취소했습니다.',
  }),
  gameOutcomes: Object.freeze({
    cherry: '체리',
    lemon: '레몬',
    seven: '세븐',
    lose: '꽝',
    pair: '같은 그림 두 개',
    triple: '같은 그림 세 개',
    blank: '꽝',
    one: '일반 보상',
    two: '추가 보상',
    eight: '특별 보상',
    odd: '홀',
    even: '짝',
  }),
  gameSpinning: '돌리는 중…',
  wheelLegacyNames: {
    one: ['첫 번째 칸', '첫 번째 구간'],
    two: ['두 번째 칸', '두 번째 구간'],
    eight: ['행운의 칸', '특별 구간'],
  },
  gameBetLabel: '참여 경험치',
  gamePayoutLabel: '획득 경험치 (사용분 포함)',
  gameNetLabel: '경험치 변동',
  gameBalanceLabel: '보유 경험치',
  gameSymbolsLabel: '최종 이모지',
  slotOddsButton: '확률·보상표',
  slotOddsTitle: '슬롯 확률·보상표',
  wheelOddsButton: '확률표',
  wheelBlankLabel: '꽝',
  wheelStopLabel: '스톱!',
  wheelSpinSong: ['띠리디리 띳디~', '띠리디리 띠띠~'],
  wheelOddsTitle: '돌림판 확률표',
  wheelJackpotName: '잭팟',
  wheelOddsJackpotMultipliers: (multipliers) =>
    `${XP_KO.wheelJackpotName}: ${multipliers.map((value) => `×${numberValue(value)}`).join(' · ')}`,
  gameExpectedRtpLabel: '기대수익률',
  gameExpectedRtp: (value) => {
    if (!Number.isFinite(value) || value < 0)
      throw new TypeError('Invalid game return rate.');
    return `${XP_KO.gameExpectedRtpLabel}: ${numberValue(Math.round(value))}%`;
  },
  gameRecordsCommand: '게임전적',
  gameRecordsDescription:
    '본인 또는 선택한 회원의 게임별 사용 자금·순이익·이익률을 확인합니다.',
  gameRecordsMemberDescription:
    '전적을 확인할 회원입니다. 선택하지 않으면 본인을 조회합니다.',
  gameRecordsTotalLabel: '전체 게임 전적',
  gameRecordsPeriodLabel: (days) => `최근 ${days}일 게임 전적`,
  gameRecordsPeriodHelp: `${gameRecordsRateHelp} · 오늘 포함 · 한국 시간 기준`,
  gameRecordsPveLabel: 'PVE',
  gameRecordsPvpLabel: 'PVP',
  gameRecordsDivider: '─'.repeat(24),
  gameRecordsCountLabel: '총 플레이 횟수',
  gameRecordsCountUnit: '회',
  gameRecordsWageredLabel: '사용한 총 자금',
  gameRecordsNetLabel: '순이익',
  gameRecordsRateLabel: '이익률',
  gameRecordsHelp: `${gameRecordsRateHelp} · 월별 요약 + 최근 30일 상세 기록`,
  statsGameRecordsHelp: `${gameRecordsRateHelp} · 조회 기간·회원 합산 · 대전 횟수는 회원별 참여 기준`,
  gameRecordValue: (record) => {
    if (!Number.isSafeInteger(record.roundCount) || record.roundCount < 0)
      throw new TypeError('Invalid game round count.');
    const count = numberValue(record.roundCount);
    const net = `${Math.round(record.netXp) > 0 ? '+' : ''}${XP_KO.xpValue(record.netXp)}`;
    const rate = new Intl.NumberFormat('ko-KR', {
      maximumFractionDigits: 2,
      signDisplay: 'exceptZero',
    }).format(record.profitRate);
    return [
      XP_KO.detailLine(
        [XP_KO.gameRecordsCountLabel, `${count}${XP_KO.gameRecordsCountUnit}`],
        [XP_KO.gameRecordsWageredLabel, XP_KO.xpValue(record.wageredXp)],
      ),
      XP_KO.detailLine(
        [XP_KO.gameRecordsNetLabel, net],
        [XP_KO.gameRecordsRateLabel, `${rate}%`],
      ),
    ].join('\n');
  },
  slotTableHeaders: [
    '모양',
    '칸별 등장 확률',
    '2개 일치 보상',
    '3개 일치 보상',
  ],
  slotRewardMultiplier: (value, probability) => `${value}배 (${probability})`,
  slotTitle: (amount, result) =>
    `🎰 ${XP_KO.games.slots.command} | ${XP_KO.xpValue(amount).replace(' ', '')} | ${result}`,
  wheelTitle: (amount, result) =>
    `🎡 ${XP_KO.games.wheel.command} | ${XP_KO.xpValue(amount).replace(' ', '')}${result ? ` | ${result}` : ''}`,
  slotBlankOddsLabel: '꽝 확률',
  gameCompactResult: (result) => {
    const outcome = `결과: ${result.outcomeLabel ?? XP_KO.gameOutcomes[result.outcome] ?? result.outcome}`;
    const title =
      result.game === 'slots'
        ? XP_KO.slotTitle(
            result.amountXp,
            `×${numberValue(result.multiplierMilli / 1000)}`,
          )
        : result.game === 'wheel'
          ? XP_KO.wheelTitle(result.amountXp, outcome)
          : outcome;
    return `${title}\n${XP_KO.detailLine(
      [XP_KO.gameNetLabel, XP_KO.xpValue(result.netXp)],
      [XP_KO.gameBalanceLabel, XP_KO.xpValue(result.profile.xp)],
    )}`;
  },
  gameAnimationInterrupted:
    '연출이 중단되었지만 결과 확정과 경험치 처리는 완료되었습니다.',
  orderStates: Object.freeze({
    pending: '지급 대기',
    processing: '지급 중',
    completed: '구매 완료',
    review: '관리자 확인 필요',
    refunded: '경험치 반환 완료',
    refund_forfeited: '초기화 이전 주문 · 경험치 복원 없음',
  }),
  shopTitle: '오프레코드 경험치 상점',
  shopIntro: '상품을 선택하면 설명과 구매 조건을 확인할 수 있습니다.',
  shopEmpty: '현재 판매 중인 상품이 없습니다.',
  shopNoAvailable: '현재 구매 가능한 상품이 없습니다.',
  shopClosed: '현재 상점이 닫혀 있습니다.',
  shopOptionPrice: (value) => XP_KO.xpValue(value).replace(' ', ''),
  shopPlaceholder: '상품을 선택하세요',
  shopBought: '구매 완료',
  shopOwned: '보유 중',
  shopPending: '지급 중',
  shopUnowned: '구매 가능',
  shopRoleUnavailable: '역할 지급 불가',
  shopRoleMissing: '구매 완료 · 역할 확인 필요',
  shopMissingRole: '확인할 수 없는 역할',
  buyButton: '구매',
  confirmButton: '최종 확인',
  cancelButton: '취소',
  refreshButton: '상점 새로고침',
  shopPageButton: (page) => `페이지 ${numberValue(page)}`,
  moreOrdersButton: '이전 구매 내역',
  confirmPurchase:
    '아래 조건으로 구매하시겠습니까? 확인하면 경험치가 차감됩니다.',
  roleLabel: '지급 역할',
  priceLabel: '필요 경험치',
  balanceLabel: '보유 경험치',
  afterBalanceLabel: '구매 후 예상 경험치',
  afterLevelLabel: '구매 후 예상 레벨',
  statusLabel: '상태',
  ordersTitle: '최근 구매 내역',
  ordersEmpty: '구매 내역이 없습니다.',
  raffleTitle: '경험치 추첨 확인',
  raffleConfirm: '후보와 지급 한도를 확인했습니다. 추첨 실행',
  xpValue: (value) => {
    if (!Number.isFinite(value)) throw new TypeError('XP must be finite.');
    return `${numberValue(Math.round(value))} ${XP_KO.xpUnit}`;
  },
  slotMatchCount: (count) => `${numberValue(count)}개 일치`,
  slotJackpot: '잭팟',
  slotPartialReturn: '일부 반환',
  orderResult: (order) =>
    `주문 #${order.id} · ${XP_KO.orderStates[order.state] ?? XP_KO.commandFailure}`,
  orderEntry: (order) =>
    `#${order.id} ${order.product.title} · ${XP_KO.xpValue(order.amountXp)} · ${XP_KO.orderStates[order.state] ?? XP_KO.commandFailure}`,
  giftFeeRateUnknown: '비율 확인 불가',
  giftResult: (result) => {
    const { feePercent } = result;
    if (
      feePercent !== undefined &&
      (!Number.isFinite(feePercent) || feePercent < 0 || feePercent > 100)
    )
      throw new TypeError('Gift fee percentage must be between 0 and 100.');
    const rate =
      feePercent === undefined
        ? XP_KO.giftFeeRateUnknown
        : `${new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 2 }).format(feePercent)}%`;
    return `### ${userMention(result.userId)}님에게 ${wholeXpNumber(result.receivedXp)}${XP_KO.xpUnit}를 선물했습니다. (보낸 ${wholeXpNumber(result.amountXp)}${XP_KO.xpUnit} · 수수료(${rate}) 차감 ${wholeXpNumber(result.feeXp)}${XP_KO.xpUnit})`;
  },
  adjustResult: (result) =>
    `### ${userMention(result.userId)}님의 경험치를 ${result.operation === 'set' ? '지정' : result.operation === 'add' ? '추가' : '제거'}했습니다. ${XP_KO.xpValue(result.amountXp)} · 사유: ${result.reason}`,
  gameResult: (result) =>
    `결과: ${result.outcomeLabel ?? XP_KO.gameOutcomes[result.outcome] ?? result.outcome}\n참여 경험치 ${XP_KO.xpValue(result.amountXp)} · 획득 경험치(사용분 포함) ${XP_KO.xpValue(result.payoutXp)} · 경험치 변동 ${XP_KO.xpValue(result.netXp)}\n적용 장기 기대 지급률 ${numberValue(result.rtp)}% · 보유 경험치 ${XP_KO.xpValue(result.profile.xp)}`,
  rafflePreview: (result) =>
    `현재 후보 ${numberValue(result.candidateCount)}명 중 ${numberValue(result.winners)}명\n1인당 ${XP_KO.xpValue(result.amountXp)} · 총 ${XP_KO.xpValue(result.totalXp)}\n확인 후 실행 시 현재 가입 상태와 역할을 다시 검증합니다.`,
  raffleResult: (result) =>
    `추첨 지급이 완료되었습니다. 총 ${XP_KO.xpValue(result.totalXp)}\n${result.winners.map((winner) => `${memberName(winner)} · ${XP_KO.xpValue(winner.amountXp)}`).join('\n')}`,
  componentExpired: '이 화면은 만료되었습니다. 명령어를 다시 실행해 주세요.',
  componentOtherUser: '다른 회원의 화면입니다. 본인의 명령어를 실행해 주세요.',
  profileTitle: (name) => `${name}님의 활동 정보`,
  rankValue: (rank) => `${numberValue(rank)}위`,
  remainingXp: (xp) => `${XP_KO.xpValue(xp)} 남음`,
  voiceTime: (milliseconds) =>
    `${numberValue(Number((milliseconds / 3600000).toFixed(2)), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}시간`,
  leaderboardEntry: (member) =>
    `${XP_KO.rankValue(member.rank)} ${userMention(member.userId)} | 경험치 ${XP_KO.xpValue(member.xp)} | 레벨 ${numberValue(member.level)}`,
  statsTitle: (name, days) =>
    `${name} 활동 통계: ${days === null ? '전체 기간' : `최근 ${numberValue(days)}일`}`,
  attendanceAward: (xp) =>
    `출석이 완료되었습니다. 경험치 ${XP_KO.xpValue(xp)}를 받았습니다.`,
  attendanceCount: (days, rank) =>
    `${numberValue(days)}일 · ${rank === null ? '순위 없음' : XP_KO.rankValue(rank)}`,
  attendanceEntry: (member, kind) =>
    `${XP_KO.rankValue(kind === 'total' ? member.totalRank : member.streakRank)} ${userMention(member.userId)} | ${numberValue(kind === 'total' ? member.total : member.streak)}일`,
  errors: XP_ERRORS_KO,
});
