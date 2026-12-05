import { escapeMarkdown, userMention } from 'discord.js';
import { XP_ERRORS_KO } from './xp-error-locale-ko.js';

const memberName = (member) =>
  escapeMarkdown(member.displayName ?? XP_KO.departedMember);

export const XP_KO = Object.freeze({
  defaultShopCategory: '열람권',
  shopHelp:
    '활동으로 모은 경험치로 나만의 영구 역할을 만나 보세요. 경험치를 사용하면 레벨도 내려갈 수 있어요.',
  departedMember: '탈퇴한 사용자',
  rankCommand: '랭크',
  rankDescription: '경험치, 레벨, 순위와 누적 활동을 확인합니다.',
  leaderboardCommand: '순위',
  leaderboardDescription: '경험치와 출석 상위 열 명의 순위를 확인합니다.',
  statsCommand: '통계',
  statsDescription: '최근 메시지와 음성 활동 통계를 확인합니다.',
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
  attendanceTotalTitle: '누적 출석 순위',
  attendanceStreakTitle: '연속 출석 순위',
  ownRankLabel: '내 순위',
  xpRankingButton: '경험치 순위',
  attendanceTotalButton: '누적 출석 순위',
  attendanceStreakButton: '연속 출석 순위',
  trackingUnavailable:
    '아직 이 서버의 활동 기록을 준비하고 있습니다. 잠시 후 다시 시도해 주세요.',
  commandFailure: '명령어를 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.',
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
  ordersCommand: '내구매',
  ordersDescription: '본인의 최근 역할 상품 구매 내역을 확인합니다.',
  reviewCommand: '구매관리',
  reviewDescription:
    '(Admin) 현재 역할 상태를 확인하여 지급 재시도·완료·사용 경험치 반환을 처리합니다.',
  amountOption: '경험치',
  amountDescription:
    '사용하거나 지급·조정할 경험치입니다. 양의 정수를 입력하세요.',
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
  orderOption: '주문번호',
  orderDescription: '처리할 주문의 번호입니다.',
  actionOption: '처리',
  actionDescription: '현재 역할 상태를 확인한 후 처리합니다.',
  games: Object.freeze({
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
      description: '홀짝을 맞힙니다. 기본 장기 총 지급률은 94%입니다.',
    },
    dice: {
      command: '주사위',
      description: '주사위 숫자를 맞힙니다. 기본 장기 총 지급률은 94%입니다.',
    },
  }),
  gameChoices: Object.freeze({ odd: '홀', even: '짝' }),
  gameOutcomes: Object.freeze({
    lose: '꽝',
    pair: '같은 그림 두 개',
    triple: '같은 그림 세 개',
    blank: '꽝',
    one: '첫 번째 칸',
    two: '두 번째 칸',
    eight: '행운의 칸',
    odd: '홀',
    even: '짝',
  }),
  orderStates: Object.freeze({
    pending: '지급 대기',
    processing: '지급 중',
    completed: '구매 완료',
    review: '관리자 확인 필요',
    refunded: '경험치 반환 완료',
    refund_forfeited: '초기화 이전 주문 · 경험치 복원 없음',
  }),
  reviewActions: Object.freeze({
    retry: '재시도',
    complete: '완료',
    refund: '사용 경험치 반환',
  }),
  shopTitle: '오프레코드 경험치 상점',
  shopIntro: '상품을 선택하면 설명과 구매 조건을 확인할 수 있습니다.',
  shopEmpty: '현재 판매 중인 상품이 없습니다.',
  shopPlaceholder: '상품을 선택하세요',
  shopBought: '구매 완료',
  shopOwned: '보유 중',
  shopPending: '지급 중',
  shopUnowned: '구매 가능',
  shopRoleMissing: '구매 완료 · 역할 확인 필요',
  shopMissingRole: '확인할 수 없는 역할',
  buyButton: '구매',
  confirmButton: '최종 확인',
  cancelButton: '취소',
  refreshButton: '상점 새로고침',
  nextButton: '다음 상품 묶음',
  firstButton: '처음 상품 묶음',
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
  xpValue: (value) => `${value} ${XP_KO.xpUnit}`,
  orderResult: (order) =>
    `주문 #${order.id} · ${XP_KO.orderStates[order.state] ?? XP_KO.commandFailure}`,
  orderEntry: (order) =>
    `#${order.id} ${order.product.title} · ${XP_KO.xpValue(order.amountXp)} · ${XP_KO.orderStates[order.state] ?? XP_KO.commandFailure}`,
  giftResult: (result) =>
    `${memberName(result)}님에게 ${XP_KO.xpValue(result.receivedXp)}를 선물했습니다. 보낸 경험치 ${XP_KO.xpValue(result.amountXp)} · 선물 차감 경험치 ${XP_KO.xpValue(result.feeXp)}`,
  adjustResult: (result) =>
    `${memberName(result)}님의 경험치를 ${result.operation === 'set' ? '지정' : result.operation === 'add' ? '추가' : '제거'}했습니다. ${XP_KO.xpValue(result.amountXp)} · 사유: ${result.reason}`,
  gameResult: (result) =>
    `결과: ${XP_KO.gameOutcomes[result.outcome] ?? result.outcome}\n참여 경험치 ${XP_KO.xpValue(result.amountXp)} · 획득 경험치(사용분 포함) ${XP_KO.xpValue(result.payoutXp)} · 경험치 변동 ${XP_KO.xpValue(result.netXp)}\n적용 장기 기대 지급률 ${result.rtp}% · 보유 경험치 ${XP_KO.xpValue(result.profile.xp)}`,
  rafflePreview: (result) =>
    `현재 후보 ${result.candidateCount}명 중 ${result.winners}명\n1인당 ${XP_KO.xpValue(result.amountXp)} · 총 ${XP_KO.xpValue(result.totalXp)}\n확인 후 실행 시 현재 가입 상태와 역할을 다시 검증합니다.`,
  raffleResult: (result) =>
    `추첨 지급이 완료되었습니다. 총 ${XP_KO.xpValue(result.totalXp)}\n${result.winners.map((winner) => `${memberName(winner)} · ${XP_KO.xpValue(winner.amountXp)}`).join('\n')}`,
  componentExpired: '이 화면은 만료되었습니다. 명령어를 다시 실행해 주세요.',
  componentOtherUser: '다른 회원의 화면입니다. 본인의 명령어를 실행해 주세요.',
  profileTitle: (name) => `${name}님의 활동 정보`,
  rankValue: (rank) => `${rank}위`,
  remainingXp: (xp) => `${XP_KO.xpValue(xp)} 남음`,
  voiceTime: (milliseconds) => `${(milliseconds / 3600000).toFixed(2)}시간`,
  leaderboardEntry: (member) =>
    `${member.rank}위 ${userMention(member.userId)} | 경험치 ${XP_KO.xpValue(member.xp)} | 레벨 ${member.level}`,
  statsTitle: (name, days) => `${name} 활동 통계: 최근 ${days}일`,
  attendanceAward: (xp) =>
    `출석이 완료되었습니다. 경험치 ${XP_KO.xpValue(xp)}를 받았습니다.`,
  attendanceCount: (days, rank) =>
    `${days}일 · ${rank === null ? '순위 없음' : `${rank}위`}`,
  attendanceEntry: (member, kind) =>
    `${kind === 'total' ? member.totalRank : member.streakRank}위 ${userMention(member.userId)} | ${kind === 'total' ? member.total : member.streak}일`,
  errors: XP_ERRORS_KO,
});
