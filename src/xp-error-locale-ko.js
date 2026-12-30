export const XP_ERRORS_KO = Object.freeze({
  SANCTION_FORBIDDEN: '이 명령어를 사용할 수 있는 역할이 없습니다.',
  SANCTION_BOT_PERMISSION:
    '봇에게 해당 제재 권한(추방·차단·멤버 타임아웃)이 없습니다. 해당 권한을 허용해 주세요.',
  SANCTION_TARGET_CHANGED:
    '대상이 탈퇴하거나 다시 가입해 이전 추방·타임아웃 요청을 적용하지 않았습니다. 현재 회원을 확인한 뒤 새 명령어로 실행해 주세요.',
  SANCTION_ROLE_MISSING:
    '명령어 허용 또는 구두경고 조회 역할 중 삭제된 역할이 있습니다. 해당 역할을 선택 해제해 주세요.',
  SANCTION_INVALID:
    '경고 개수는 1~1,000개의 정수, 사유는 1~500자로 입력해 주세요.',
  SANCTION_REASON_INVALID:
    '사유는 생략하거나 공백이 아닌 1~500자로 입력해 주세요.',
  SANCTION_TIMEOUT_INVALID:
    '시간을 1일 1시간 10분처럼 입력해 주세요. 일·시간·분은 정수이며, 합계는 1분 이상 28일 이하여야 합니다.',
  SANCTION_DEDUCT_EXCESS:
    '차감할 개수가 현재 경고보다 많습니다. /제재기록으로 현재 경고를 확인해 주세요.',
  SANCTION_COUNT_LIMIT: '경고 합계는 1,000,000개를 넘을 수 없습니다.',
  SANCTION_TARGET_PROTECTED:
    '서버 소유자, 봇 본인 또는 봇보다 높거나 같은 역할의 사용자는 제재할 수 없습니다. 관리자 권한 사용자는 타임아웃할 수 없습니다.',
  SANCTION_DELIVERY_FAILED:
    'Discord 제재를 완료하지 못했습니다. 봇의 추방·차단·타임아웃 권한과 역할 순서를 확인해 주세요. 제재 기록은 유지되며 대시보드에서 재시도할 수 있습니다.',
  SANCTION_RETRY_INVALID:
    '재시도할 실패 기록을 찾을 수 없습니다. 목록을 새로고침해 주세요.',
  SANCTION_FAILED: '제재를 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.',
  PERSONAL_ROLE_OWNER_ONLY:
    '갠역주인 전용 명령어입니다. 등록은 관리자에게 문의해 주세요.',
  PERSONAL_ROLE_ACCESS:
    '갠역관리 이용 역할이 필요합니다. 관리자에게 문의해 주세요.',
  PERSONAL_ROLE_CHANNEL:
    '갠역관리 사용 채널이 아니거나 선택한 채널에서 봇이 메시지를 보낼 수 없습니다.',
  PERSONAL_ROLE_WELCOME_DISABLED:
    '전용 채널을 보유한 갠역 주인만 입장 환영 메시지를 설정할 수 있습니다.',
  PERSONAL_ROLE_WELCOME_INVALID:
    '입장 환영 메시지는 유저·나눔역할 멘션과 채널 이름으로 치환한 결과까지 2,000자 이내여야 합니다.',
  PERSONAL_ROLE_WELCOME_CANCELLED:
    '나눔역할 또는 전용 채널 설정이 변경되어 환영 메시지 전송을 취소했습니다.',
  PERSONAL_ROLE_WELCOME_MENTION:
    '나눔역할 전체 알림을 보내려면 역할을 멘션 가능하게 설정하거나 봇에 모든 역할 멘션 권한을 부여해 주세요.',
  PERSONAL_ROLE_CONFLICT:
    '다른 기능에서 사용하는 역할, 관리자·기준 역할 또는 중복 역할은 갠역으로 등록할 수 없습니다.',
  PERSONAL_ROLE_BOUNDARIES:
    '나눔역할은 지정된 위·아래 기준 역할 사이에 있어야 합니다. 관리자에게 역할 순서를 확인해 달라고 요청해 주세요.',
  PERSONAL_ROLE_STALE:
    '설정이나 역할 순서가 바뀌었습니다. /갠역관리를 다시 열어 주세요.',
  PERSONAL_ROLE_OTHER_SHOP:
    '다른 유저의 갠역 상점에서는 구매할 수 없습니다. /갠역관리로 본인의 갠역 상점을 열어 주세요.',
  PERSONAL_ROLE_OTHER_CONTROL:
    '다른 유저의 갠역 관리 메뉴는 조작할 수 없습니다. /갠역관리로 본인의 메뉴를 열어 주세요.',
  PERSONAL_ROLE_BUSY:
    '다른 갠역 변경을 처리 중입니다. 잠시 후 다시 시도해 주세요.',
  PERSONAL_ROLE_NO_SHARED: '등록된 나눔역할이 없습니다.',
  PERSONAL_ROLE_SHARED_OWNED:
    '이미 등록된 나눔역할이 있습니다. 경험치를 차감하지 않았습니다.',
  PERSONAL_ROLE_CREATION_NAME:
    '개인역할 이름에 「 나눔」을 붙인 이름이 100자를 초과합니다. 개인역할 이름을 줄인 뒤 다시 시도해 주세요.',
  PERSONAL_ROLE_CREATION_REFUNDED:
    '나눔역 개설을 완료하지 못해 경험치를 환불했습니다. 봇의 역할 관리 권한과 역할 순서를 확인한 뒤 다시 시도해 주세요.',
  PERSONAL_ROLE_CREATION_REFUND_FORFEITED:
    '나눔역 개설을 완료하지 못했습니다. 구매 이후 경험치가 초기화되어 차감된 경험치를 복구하지 않았습니다. 관리자에게 문의해 주세요.',
  PERSONAL_ROLE_PRODUCT: '갠역 상점 상품을 다시 선택해 주세요.',
  PERSONAL_ROLE_PRODUCT_DISABLED: '현재 판매 중지된 갠역 상점 상품입니다.',
  PERSONAL_ROLE_MAXIMUM:
    '설정된 나눔 인원 구매 상한에 도달했습니다. 경험치를 차감하지 않았습니다.',
  PERSONAL_ROLE_CHANNEL_OWNED:
    '이미 전용 채널을 구매하거나 보유 중입니다. 경험치를 차감하지 않았습니다.',
  PERSONAL_ROLE_CHANNEL_MINIMUM:
    '전용 채널 개설에 필요한 최소 나눔 인원 한도를 충족하지 못했습니다. 상점에 안내된 조건을 확인해 주세요. 경험치를 차감하지 않았습니다.',
  PERSONAL_ROLE_NOTICE_CHANNEL:
    '전용 채널 개설 알림을 보낼 수 없습니다. 봇의 채널 보기·메시지 보내기·링크 첨부 권한을 확인해 주세요.',
  PERSONAL_ROLE_LIMIT:
    '나눔 인원 한도에 도달했습니다. 기존 보유자의 역할을 제거한 뒤 다시 시도해 주세요.',
  PERSONAL_ROLE_NAME: '역할 이름을 1~100자로 입력해 주세요.',
  PERSONAL_ROLE_COLOR:
    '색상은 #RRGGBB 형식으로 입력해 주세요. 두 번째 색상은 비워도 됩니다.',
  PERSONAL_ROLE_GRADIENT:
    '현재 서버는 그라데이션 역할 색상을 지원하지 않습니다. 서버의 향상된 역할 색상 기능을 확인해 주세요.',
  PERSONAL_ROLE_ICON_FEATURE:
    '현재 서버는 역할 아이콘을 지원하지 않습니다. 서버의 역할 아이콘 기능을 확인해 주세요.',
  PERSONAL_ROLE_ICON:
    '역할 아이콘은 256 KiB 이하 PNG·JPEG·WebP 파일을 올려 주세요.',
  PERSONAL_ROLE_PENDING:
    '이전 나눔역 개설 또는 순서 상승의 처리 결과를 확인해야 합니다. 중복 생성·차감을 막기 위해 잠시 제한했으며, 관리자가 대시보드 갠역 관리에서 확인할 수 있습니다.',
  SANTA_REPLAY_INVALID:
    '리플레이 입력 기록이 올바르지 않습니다. 새로고침 후 다시 도전해 주세요.',
  SANTA_REPLAY_EXPIRED:
    '리플레이가 없거나 30일 보관 기간이 지나 만료되었습니다.',
  SANTA_ROLE_CONFLICT:
    '산타 첫 성공 보상 역할은 레벨·포럼·퀴즈 보상, 상점 상품 또는 관리자 역할과 함께 사용할 수 없습니다.',
  SANTA_ROLE_UNAVAILABLE:
    '산타 보상 역할을 확인하지 못했습니다. 경험치 보상은 중복 지급되지 않으며, 잠시 후 기록 저장을 다시 시도해 주세요.',
  SANTA_RULES_CHANGED:
    '게임 규칙이 변경되었습니다. 브라우저에서 강력 새로고침(Windows: Ctrl+Shift+R, Mac: Cmd+Shift+R) 후 다시 시작해 주세요.',
  SANTA_RUN_EXPIRED:
    '게임 기록 등록 시간이 만료되었거나 다른 게임을 시작했습니다. 다시 도전해 주세요.',
  SANTA_SCORE_INVALID:
    '생존 시간을 확인할 수 없거나 이미 다른 기록으로 제출한 게임입니다.',
  SANTA_QUIZ_REQUIRED:
    '미니게임을 시작하려면 서버에서 /퀴즈를 끝까지 완수해 주세요. 보상 지급 여부와 관계없이 퀴즈 완수가 필요합니다.',
  QUIZ_DISABLED: '퀴즈가 비활성화되어 있거나 등록된 문제가 없습니다.',
  QUIZ_UNAVAILABLE:
    '퀴즈 힌트를 준비하지 못했습니다. 잠시 후 다시 시도해 주세요.',
  QUIZ_STALE:
    '종료되었거나 이전 문제의 화면입니다. 최신 화면을 사용하거나 /퀴즈로 다시 시작해 주세요.',
  QUIZ_CHANGED: '퀴즈 설정이 변경되었습니다. /퀴즈로 다시 시작해 주세요.',
  QUIZ_BUSY: '이전 퀴즈 요청을 처리 중입니다. 잠시 후 다시 눌러 주세요.',
  QUIZ_COOLDOWN: '퀴즈는 1분에 한 번씩만 사용할 수 있습니다.',
  QUIZ_ANSWER: '정답을 1~100자로 입력해 주세요.',
  QUIZ_HINT_USED: '이 문제의 힌트는 이미 사용했습니다.',
  QUIZ_HINT_LIMIT: '이번 퀴즈에서 사용할 수 있는 힌트를 모두 사용했습니다.',
  QUIZ_NO_HINT: '이 문제에는 등록된 힌트가 없습니다.',
  QUIZ_HINT_EXPIRED: '힌트 삭제 가능 시간이 만료되었습니다.',
  QUIZ_ROLE_CONFLICT:
    '퀴즈 보상 역할은 레벨·포럼 보상, 상점 상품 또는 관리자 역할과 함께 사용할 수 없습니다.',
  INVALID_EMOJI_UPLOAD:
    '이모지 이름은 영문·숫자·밑줄 2~32자, 이미지는 256 KiB 이하 PNG·JPEG·GIF·WebP 파일이어야 합니다.',
  EMOJI_NAME_CONFLICT:
    '같은 이름의 봇 이모지가 이미 있습니다. 목록에서 사용하거나 다른 이름을 지정해 주세요.',
  EMOJI_UPLOAD_PENDING:
    '다른 이모지를 업로드 중입니다. 잠시 후 다시 시도해 주세요.',
  EMOJI_UPLOAD_REJECTED:
    'Discord에서 이모지 등록을 거절했습니다. 이미지 파일과 봇 이모지 개수 제한을 확인하고 잠시 후 다시 시도해 주세요.',
  EMOJI_UPLOAD_UNCERTAIN:
    '이모지 업로드 완료 여부를 확인하지 못했습니다. 중복 업로드를 막기 위해 먼저 목록을 새로고침해 확인해 주세요.',
  INVALID_EMBED:
    '임베드 입력이 올바르지 않습니다. 이름·URL·필수 항목과 Discord 글자 수 제한을 확인해 주세요.',
  EMBED_NOT_FOUND: '저장된 임베드 또는 게시물을 찾을 수 없습니다.',
  EMBED_NAME_CONFLICT:
    '같은 이름이 이미 있습니다. 다른 고유 이름을 지정해 주세요.',
  EMBED_CONFLICT:
    '다른 변경사항이 먼저 저장되었습니다. 새로 불러온 뒤 다시 시도해 주세요.',
  EMBED_IN_USE:
    '이 임베드를 사용하는 게시물이 있습니다. 먼저 게시물을 다른 임베드로 바꾸거나 삭제해 주세요.',
  EMBED_DELIVERY_FAILED:
    'Discord 메시지를 갱신하지 못했습니다. 채널과 봇 권한을 확인한 뒤 재시도해 주세요.',
  EMBED_UNCERTAIN:
    '게시 완료 여부를 확인하지 못했습니다. Discord 채널에 이미 게시되었는지 확인한 뒤 재시도해 주세요.',
  PROFILE_BUSY: '프로필 생성 요청이 많습니다. 잠시 후 다시 시도해 주세요.',
  COMMAND_QUEUE_FULL:
    '이미지·게임 요청 대기열이 가득 찼어요. 이 요청은 실행하지 않았습니다. 잠시 후 다시 시도해 주세요.',
  COMMAND_QUEUE_TIMEOUT:
    '요청이 많아 30초 안에 시작하지 못했어요. 이 요청은 실행하지 않았습니다. 잠시 후 다시 시도해 주세요.',
  COMMAND_QUEUE_CLOSED:
    '봇의 종료 또는 서버 전환으로 대기 중인 요청을 실행하지 않았어요. 잠시 후 다시 시도해 주세요.',
  COMMAND_QUEUE_CHANGED:
    '대기 중 게임의 활성화 설정이 바뀌어 요청을 실행하지 않았어요. 명령어를 다시 실행해 주세요.',
  PROFILE_ROLES_MISSING:
    '히든 역할 구간의 기준 역할을 찾을 수 없습니다. 관리자에게 문의해 주세요.',
  PROFILE_TIERS_MISSING:
    '프로필 티어 구분선의 역할 또는 순서를 확인할 수 없습니다. 관리자에게 문의해 주세요.',
  PROFILE_UNAVAILABLE: '프로필 이미지 생성기가 준비되지 않았습니다.',
  INVALID_PROFILE_PERIOD: '프로필 기간은 1일에서 30일 사이로 선택해 주세요.',
  INVALID_PROFILE_COMPONENT:
    '유효하지 않은 프로필 버튼입니다. /프로필을 다시 실행해 주세요.',
  INVALID_STATS_OPTIONS: '전체 통계와 기간 옵션은 함께 지정할 수 없습니다.',
  AUDIT_BUSY: '관리 기록 검색이 진행 중입니다. 잠시 후 다시 시도해 주세요.',
  AUDIT_TIMEOUT:
    '관리 기록 검색 시간이 초과되었습니다. 기간을 줄이거나 검색 조건을 좁혀 주세요.',
  CASINO_BANNED:
    '카지노 금지 역할을 보유 중이거나 역할 처리가 진행 중이므로 카지노 게임을 이용할 수 없습니다.',
  INVALID_CASINO_DAYS: '기간은 1일 이상의 정수로 입력해 주세요.',
  INVALID_CASINO_OPTIONS:
    '기간·대상은 부여할 때만 사용할 수 있습니다. 남은기간·해제는 옵션만 선택해 주세요.',
  CASINO_BAN_NOT_FOUND: '현재 카지노 금지 상태가 아닙니다.',
  CASINO_BAN_ALREADY:
    '이미 카지노 금지 상태입니다. 기존 기간을 줄이거나 덮어쓸 수 없습니다.',
  CASINO_BAN_PENDING:
    '역할 부여·해제 또는 기간 만료 처리가 진행 중입니다. 잠시 후 다시 확인해 주세요.',
  CASINO_BAN_ROLE:
    '카지노 금지 역할 처리를 확인하지 못했습니다. 봇의 역할 관리 권한과 역할 순서를 확인해 주세요.',
  CASINO_BAN_ROLE_CONFLICT:
    '카지노 금지 역할은 관리자 역할로 사용할 수 없습니다.',
  CASINO_QUOTE_STALE:
    '확인 화면이 만료되었거나 경험치·금지 상태가 변경되었습니다. /카지노금지 옵션:해제로 비용을 다시 확인해 주세요.',
  LEVEL_ROLE_CONFLICT:
    '레벨 역할은 상점 상품이나 관리자·추첨 관리자 역할과 함께 사용할 수 없습니다. 진행 중인 역할 회수도 완료해야 합니다.',
  FORUM_ROLE_CONFLICT:
    '포럼 반응 보상 역할은 레벨 역할, 상점 상품, 관리자·추첨 관리자 역할과 함께 사용할 수 없습니다.',
  FORUM_CHANNEL:
    '선택한 포럼을 찾을 수 없거나 봇에게 채널 보기·메시지 기록 보기 권한이 없습니다.',
  LEVEL_ROLE_STALE: '레벨 또는 설정이 변경되어 역할 동기화를 다시 시도합니다.',
  STALE_MEMBER: '서버 가입 상태가 변경되었습니다. 잠시 후 다시 시도해 주세요.',
  STALE_REQUEST:
    '30일이 지났거나 경험치 이전 전의 요청은 다시 실행할 수 없습니다. 대시보드를 새로고침하거나 봇 명령어를 새로 실행해 주세요.',
  MIGRATION_PENDING:
    '경험치 이전이 진행 중입니다. 오너의 이전 완료 승인 후 이용할 수 있습니다.',
  INVALID_RANKING:
    '선택한 순위를 확인할 수 없습니다. 명령어를 다시 실행해 주세요.',
  INVALID_LEVEL_TARGET:
    '목표 레벨은 0 이상의 정수로 입력해 주세요. 현재 레벨 공식과 경험치 처리 범위 안에서 계산할 수 있는 목표만 조회할 수 있습니다.',
  FORBIDDEN: '이 작업을 실행할 권한이 없습니다.',
  BOT_PAUSED:
    '현재 봇 기능이 일시정지되어 경험치를 획득하거나 사용할 수 없습니다. 오너가 직접 실행한 작업은 예외입니다.',
  BOT_PAUSE_BUSY:
    '봇의 일시정지 상태를 변경하고 있습니다. 잠시 후 다시 확인해 주세요.',
  INVALID_GUILD: '올바른 Discord 서버 ID를 입력해 주세요.',
  GUILD_UNAVAILABLE:
    '봇이 해당 서버에 가입되어 있는지와 서버 접근 권한을 확인해 주세요.',
  GUILD_OWNER_REQUIRED: '오너가 대상 서버에 가입되어 있어야 합니다.',
  GUILD_UNCHANGED: '이미 대상 서버로 사용 중입니다.',
  GUILD_SWITCH_STALE:
    '대상 서버가 먼저 변경되었습니다. 현재 서버를 새로 확인해 주세요.',
  GUILD_SWITCH_BUSY: '서버를 변경하고 있습니다. 잠시 후 다시 확인해 주세요.',
  SETTINGS_CONFLICT:
    '다른 관리자가 설정을 변경했습니다. 새로 조회한 뒤 다시 저장해 주세요.',
  INVALID_SETTINGS: '설정값이 올바르지 않습니다.',
  LOG_CHANNEL:
    '로그 채널을 사용할 수 없습니다. 현재 서버의 텍스트·공지 채널인지와 봇의 채널 보기·메시지 보내기·링크 첨부 권한을 확인해 주세요.',
  INVALID_MEMBER: '서버 회원 정보를 확인할 수 없습니다.',
  REWARD_ROLE_EXCLUDED:
    '경험치 지급 불가 역할을 보유하여 활동 경험치와 출석을 이용할 수 없습니다. 출석 기록과 보상은 반영되지 않았습니다.',
  MEMBER_ROLES_UNAVAILABLE:
    '경험치 지급 대상인지 확인할 역할 정보를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.',
  INVALID_TRANSACTION: '경험치 처리 정보가 올바르지 않습니다.',
  TRANSACTION_CONFLICT: '같은 요청으로 서로 다른 처리를 실행할 수 없습니다.',
  INVALID_BALANCE: '보유 경험치가 부족하거나 처리 가능한 범위를 벗어났습니다.',
  INVALID_ADJUST_ROLE:
    '대상 역할을 찾을 수 없습니다. 역할 목록을 새로고침해 주세요.',
  EMPTY_ADJUST_ROLE:
    '선택한 역할을 가진 회원이 없습니다. 봇은 조정 대상에서 제외됩니다.',
  ROLE_ADJUST_CHANGED:
    '대상 회원이 변경되었습니다. 아무도 조정하지 않았습니다. 대상 인원을 다시 확인해 주세요.',
  INVALID_JOB: '작업 정보가 올바르지 않습니다.',
  JOB_CONFLICT: '작업 상태가 변경되었습니다. 다시 조회해 주세요.',
  UNAVAILABLE: '현재 처리를 준비 중입니다. 잠시 후 다시 시도해 주세요.',
  INVALID_ACTION: '지원하지 않는 작업입니다.',
  INVALID_KEY: '중복 방지 요청 정보가 올바르지 않습니다.',
  INVALID_CURSOR: '목록 위치가 올바르지 않습니다. 새로 조회해 주세요.',
  INVALID_PRODUCT: '상품 정보가 올바르지 않습니다.',
  INVALID_CATEGORY: '상품 카테고리를 확인해 주세요.',
  CATEGORY_NOT_EMPTY:
    '상품이 남아 있는 카테고리는 삭제할 수 없습니다. 상품을 다른 카테고리로 이동한 뒤 다시 시도해 주세요.',
  INVALID_ROLE_PERMISSIONS:
    '역할 권한 정보를 확인할 수 없습니다. 역할 목록을 다시 불러와 주세요.',
  INVALID_ROLE_POSITION:
    '서버 역할 순서를 확인할 수 없습니다. 역할 목록을 다시 불러와 주세요.',
  PRODUCT_CONFLICT:
    '상품 조건이 변경되었습니다. 현재 필요 경험치와 역할을 다시 확인해 주세요.',
  PRODUCT_UNAVAILABLE: '현재 구매할 수 없는 상품입니다.',
  ROLE_LOCKED: '주문이 생성된 상품의 지급 역할은 변경할 수 없습니다.',
  DUPLICATE_ROLE: '이미 상품에 등록된 역할입니다. 다른 역할을 선택해 주세요.',
  UNSAFE_ROLE:
    '관리자·위험 권한·역할 위치 등의 이유로 사용할 수 없는 역할입니다.',
  ADMIN_ROLE_PRODUCT:
    '상점 상품에 등록된 역할은 관리자 역할로 지정할 수 없습니다. 관리자용 역할과 상품 지급 역할을 따로 사용해 주세요.',
  ADMIN_ROLE_MISSING:
    '서버에서 찾을 수 없는 역할입니다. 역할 목록을 새로고침한 후 다시 선택해 주세요.',
  ROLE_OWNED: '이미 해당 역할을 보유하고 있습니다.',
  ALREADY_PURCHASED:
    '이미 구매한 영구 역할입니다. 역할 복원이 필요하면 관리자에게 문의해 주세요.',
  ORDER_PENDING: '이미 지급 중이거나 관리자 확인이 필요한 주문이 있습니다.',
  INVALID_ORDER: '주문 정보를 확인할 수 없습니다.',
  ORDER_CONFLICT: '주문 상태가 변경되었습니다. 다시 조회해 주세요.',
  ROLE_NOT_GRANTED: '현재 역할 지급이 확인되지 않아 완료할 수 없습니다.',
  ROLE_ALREADY_GRANTED:
    '현재 역할을 보유 중이므로 사용 경험치를 반환할 수 없습니다.',
  DISABLED: '현재 비활성화된 기능입니다.',
  RPS_DISCORD_ONLY:
    '가위바위보는 디스코드의 /가위바위보 명령어로 이용해 주세요.',
  RPS_NOT_FOUND: '가위바위보 게임을 찾을 수 없습니다.',
  RPS_CLOSED: '이미 종료되었거나 현재 단계에서 사용할 수 없는 게임입니다.',
  RPS_CANCELLED:
    '이미지 표시 오류로 게임을 취소하고 사용 경험치와 최초 차감분을 반환했습니다.',
  INVALID_BET: '최소·최대 참여 범위 안의 정수 경험치를 입력해 주세요.',
  PVP_DISCORD_ONLY:
    '홀짝과 주사위는 서버원끼리 대결하는 게임입니다. 디스코드 봇 명령어로 시작해 주세요.',
  PVP_NOT_FOUND: '대결을 찾을 수 없습니다.',
  PVP_CLOSED: '이미 종료되었거나 현재 단계에서 사용할 수 없는 대결입니다.',
  PVP_STALE_ROUND:
    '이전 재대결의 버튼입니다. 최신 대결 메시지에서 선택해 주세요.',
  PVP_OWNER_ONLY: '대결을 시작한 사람만 사용할 수 있습니다.',
  PVP_PARTICIPANT_ONLY: '이 대결에 참여한 두 사람만 선택할 수 있습니다.',
  PVP_SELF: '본인이 만든 대결에는 상대방으로 참여할 수 없습니다.',
  PVP_ALREADY_CHOSEN:
    '이미 묻고 더블을 선택했습니다. 상대방의 선택을 기다려 주세요.',
  PVP_CHANNEL: '봇이 이 채널에서 대결 메시지를 보내거나 수정할 수 없습니다.',
  PVP_DICE_IMAGE_PERMISSION:
    '주사위 연출을 표시하려면 봇에 이 채널의 파일 첨부 권한이 필요합니다. 경험치는 예치되지 않았습니다.',
  INVALID_CHOICE: '맞힐 결과를 올바르게 선택해 주세요.',
  PAYOUT_LIMIT:
    '획득 가능한 경험치가 지급 상한을 초과합니다. 참여 경험치를 줄여 주세요.',
  GAME_RESTRICTED: '현재 역할이나 채널에서는 이 게임을 이용할 수 없습니다.',
  GAME_IMAGE_PERMISSION:
    '게임 화면을 표시하려면 봇에 이 채널의 링크 첨부·파일 첨부 권한이 필요합니다. 경험치는 사용되지 않았습니다.',
  GAME_TABLE_IMAGE_PERMISSION:
    '확률·보상표를 표시하려면 봇에 이 채널의 링크 첨부·파일 첨부 권한이 필요합니다.',
  GAME_TABLE_EMBED_PERMISSION:
    '확률표를 표시하려면 봇에 이 채널의 링크 첨부 권한이 필요합니다.',
  GAME_IN_PROGRESS:
    '진행 중인 게임이 있습니다. 슬롯·돌림판·홀짝·주사위는 한 번에 하나만 진행할 수 있습니다. 결과 표시가 끝난 뒤 다시 실행해 주세요.',
  GAME_FUNDS_RESERVED:
    '진행 중인 게임의 참여 경험치는 결과가 나올 때까지 다른 거래에 사용할 수 없습니다.',
  GAME_TIMEOUT:
    '게임 준비가 지연되어 취소되었습니다. 경험치는 사용되지 않았습니다. 다시 실행해 주세요.',
  INVALID_RANDOM: '추첨을 완료하지 못했습니다. 다시 시도해 주세요.',
  INVALID_GAME_ROUND: '해당 게임 결과의 확률 정보를 찾을 수 없습니다.',
  INVALID_GAME_RECORDS:
    '게임전적을 집계하지 못했습니다. 관리자에게 알려 주세요.',
  INVALID_RAFFLE:
    '추첨 경험치·시간·역할·레벨 범위와 적용 후 획득 경험치를 확인해 주세요.',
  RAFFLE_CLOSED: '종료되었거나 아직 참여할 수 없는 추첨입니다.',
  RAFFLE_COMMAND_UPDATED:
    '추첨 명령어가 변경되었습니다. 기존 입력을 지우고 /경험치추첨 명령어를 다시 선택해 주세요.',
  RAFFLE_INELIGIBLE:
    '실행자는 참여할 수 없으며, 현재 역할과 레벨 조건을 모두 충족해야 합니다.',
  RAFFLE_CHANNEL:
    '봇이 이 채널을 보고 메시지와 임베드를 게시할 수 있도록 권한을 확인해 주세요.',
  NOT_ENOUGH_CANDIDATES: '현재 추첨 조건을 충족하는 회원이 부족합니다.',
  RAFFLE_CONFLICT: '이미 실행했거나 변경된 추첨입니다. 결과를 확인해 주세요.',
  PREVIEW_EXPIRED: '추첨 확인 화면이 만료되었습니다. 다시 준비해 주세요.',
  UNREPRESENTABLE_RTP:
    '선택한 지급률은 현재 표에서 경험치의 소수 셋째 자리 단위로 정확히 표현할 수 없습니다. 소수 첫째 자리 지급률을 사용해 주세요.',
  NICKNAME_UNMANAGEABLE:
    '봇 권한 또는 역할 위치 때문에 별명을 변경할 수 없습니다.',
  NICKNAME_NOT_CHANGED: '별명 변경 결과를 확인하지 못했습니다.',
});
