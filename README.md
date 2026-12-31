# Off Record Bot

Off Record is a single-server Discord XP bot with attendance, rankings, gifts,
a role shop, games, owner-delegated administration and a dashboard API.
The bot runs as a persistent Node.js 24 Gateway process with SQLite.
Cloudflare Workers provide the public API gateway and standalone dashboard
asset hosting. The shared dashboard UI lives in the sibling site repository.

The old webhook application, client-header collection endpoints, crawler and
user-approval commands have been removed from this repository. Local source
removal does not delete independently deployed applications, remote secrets/KV
data, historic Discord attachments or existing private local credential files.

## Warning and server sanctions

`/경고` and `/경고차감` require a target, a positive integer count (1–1,000)
and a reason (1–500 characters). Both accept optional `종류` choices `경고`
(the default when omitted) and `구두경고`. Totals and deductions are isolated
by type; deduction cannot exceed that type's current count. Verbal warnings never
contribute to automatic bans or convert into ordinary warnings.
`/추방` and `/차단` require a target and accept an optional `사유`.
Supplied reasons are trimmed, must contain 1–500 characters, and remain unchanged
in durable records and Discord delivery retries. Omissions retain the existing
internal system reason, preserving idempotency and historical records. Both
commands return public native embeds with inline target/outcome fields, the full
escaped supplied reason (or **사유 없음**) and any explicit delivery failure.
Success is green; pending, failed and cancelled outcomes are orange. Reply
failures direct users to `/제재기록` rather than suggesting another sanction.
No schema migration, additional lookup, timer or dashboard publishing is needed;
register the updated guild options after deploying the backend.
`/제재기록` replaces `/경고확인`, retaining
its configured `commandRoles.check` authorization. `/제재기록` defaults to the invoking
member and shows only the ordinary warning count and up to ten recent non-verbal
events in a green ephemeral embed. Inline target/current-count fields accompany
dated history fields; each event shows its recorded date/time and the footer shows
the query date/time, consistently formatted in Korean using Asia/Seoul (KST).
The footer labels the timezone `(KST)`. Ordinary recorded entries omit the
redundant status label, while actual delivery states such as failures stay visible.
Empty history remains explicit. Verbal grants and deductions are filtered before the history
limit, so they cannot displace ordinary records. Verbal counts and events remain
available in the administrator dashboard and hidden from `/제재기록` by default.
The separate `sanctions.verbalCheckRoles` multi-role list allows matching actors
to see verbal totals and verbal grant/deduction events in `/제재기록`.
An empty list allows nobody; owner/administrator status is not an implicit bypass,
and the ordinary command-role gate still applies. Non-matching actors retain the
non-verbal view with filtering before the recent-history limit. Both views
remain private, dated, and limited to ten recent events; dashboard history still
uses 50-record cursor pagination. Legacy settings gain an empty list on read
without rewriting saved JSON or incrementing its version.
Other results
are public without mention notifications. Warning grants use a green embed with
inline target/current-count fields, a full reason and any automatic-ban outcome.
The current count shows `count / threshold (+amount)` only for ordinary warnings
with automatic bans enabled; verbal warnings and disabled thresholds omit the
denominator and explain the policy in the footer. Native embed fields preserve
the two-column layout rather than flattening it into a compact description.
Deduction replies retain their existing format.
Failed grant responses explicitly state that the warning was saved, directing
ordinary warnings to `/제재기록` and verbal warnings to administrator dashboard
records rather than suggesting another grant.
Each command independently checks its
configured role list; an empty list deliberately allows every server member,
including kicking, banning and timeouts. Discord bot permissions and hierarchy still apply.

`/타임아웃` requires `대상` and a string `시간`, such as `1일 1시간 10분`.
Integer days/hours/minutes may be omitted, but the total must be 1 minute through
28 days; seconds, duplicate units and malformed input are rejected. Input is
normalized to `x일 x시간 x분` in public result embeds, private record embeds and
dashboard history. Timeouts require the bot's Moderate Members permission and
a moderatable member, including owner/administrator/hierarchy protections.
They do not change warning counts or XP. A new request replaces the current
timeout; duplicate deliveries and retries retain the originally recorded expiry.
Expired or superseded requests are cancelled, and rejoined targets are protected.
Per-member delivery ordering prevents an older in-flight timeout from overwriting
a newer request. Failed delivery remains explicit and retryable. No new timers
or whole-guild member reads are added.

Schema 33 adds immutable timeout durations and rebuilds only the event table to
permit the new kind, preserving IDs, inputs, states, counts, indexes and XP.
Legacy settings initialize only missing timeout-role lists on read without a
stored JSON rewrite or version change. Register the updated guild command list
after backend deployment and before publishing the matching dashboard.
Counts survive leaving/rejoining; the dashboard ranking includes only currently
active members with either positive count, ordered by ordinary count descending
and user ID ascending. Interaction IDs deduplicate warning changes, including type,
and sanctions. Failed Discord delivery preserves warning counts and records an
explicit failure; administrators can retry it from the history table.
`GET /api/sanctions/history?userId=...` returns only that member's warning and
deduction and timeout events, including both warning types, with the same cursor pagination
and `sanctions.manage` authorization. It uses the existing member-history index.

The **서버 운영 → 제재 설정** page controls the automatic-ban threshold
(0 disables it) and five role lists under `sanctions.manage`. New warnings at or
above the enabled threshold enqueue an automatic ban. Each settings save can
optionally enqueue current members already over the threshold; this choice is
not persisted as a future policy. Pending bans are processed one at a time by
the existing worker and cancelled if deduction/threshold changes make them
unnecessary. Ban actions preserve message history. No full-member scans or new
timers are introduced. Register the new guild slash commands when deploying.

## Personal and shared role management

`/갠역관리` opens ephemeral messages and requires dashboard registration, not a separate
eligibility role. Role `1522533166554943628` is not required. Commands, buttons
and modal submissions check the current registration; removing it revokes
access, including existing controls. Delegate `personalroles.manage` for the dashboard's
standalone **서버 운영 → 갠역 관리** page. Register a human guild member's personal role and,
optionally, shared role with a 0–1000 recipient limit. Registration does not
grant or remove roles. Empty allowed-channel settings permit every guild
channel; an allowed parent channel also permits its threads. The dashboard uses
multi-channel checkboxes and a nickname-based registration table with explicit
editing. Its personal-role choices exclude the shared-role interval.
Panels, selection lists, shop confirmations, successful results and errors are
visible only to the invoker, while controls remain bound to the registered owner.
Private component messages update in place. Buttons, menus and modal submissions
from older public panels open a new ephemeral response without modifying the
public message; previously posted messages are not retroactively hidden.
Command errors edit the existing private reply rather than sending and deleting
another response. Native Discord input/upload modals and their submitted results
remain private. These flows add no Discord API calls.

Owners can edit either role's name, one color or two-color gradient, and a
PNG/JPEG/WebP icon. Icon removal is not exposed, including through older
controls. Gradients and icons require the
corresponding Discord guild features. Uploads are restricted to bounded Discord
CDN attachments, at most 256 KiB, with image-signature validation.
Name modals prefill the current role name, and color modals prefill the current
primary/secondary colors as `#RRGGBB`, retaining those values as placeholders.
Both use the Gateway role cache without a network request before opening.
Each opening uses interaction-scoped modal and text-field identifiers to avoid
reusing client-side drafts. Defaults are rebuilt from the role's current state,
not the last input; the bot does not persist edit-modal drafts. Existing open
forms without scoped identifiers can still be submitted.
Private edit results identify the affected role and list changed names/colors
with their before/after values, or the new icon filename. Unchanged inputs are
reported explicitly; the comparison uses the current role cache, not modal drafts,
and adds no Discord reads.
Roles without a secondary color keep that field empty; clearing a prefilled
optional second color removes the gradient.
Shared-role giving/removal counts all actual holders, including the owner,
manual grants and bots. Owners do not receive the role automatically, but can
give it to themselves within the same total quota or remove it. Bot mutations are serialized. Membership is
fetched only when the owner acts; there is no new periodic Discord polling.
Giving retains Discord's native user picker. Removal lists only current human
holders including the owner when applicable, using nickname labels and user-ID descriptions,
with 25 entries per page. Opening or paging that list adds an action-time guild
member fetch and role lookup. Holder lookups use fresh uncached REST pages of up
to 1,000 members rather than Gateway full-member requests, avoiding repeated
Gateway request rate limits. Every page is required before returning a quota count;
failed or nonadvancing pages never produce partial successful results.
Submission rechecks actual ownership before
removing anything. Empty lists provide an explicit message, and manual grants
above the configured recipient quota remain removable.
Administrator changes can still race with a manual quota count.
Failure diagnostics identify the control action and processing stage; native
Gateway rate-limit errors retain their identity and retry delay without recording
request payloads or error messages.

Shared roles must remain exclusively between upper marker
`1575755637856403456` and lower marker `1559964813814272020`.
Promotion swaps with the immediately preceding role inside that range.
Its default cost is 25,000 XP, configurable in the dashboard, with a successful
promotion cooldown of exactly 12 hours per owner. The highest role and definite
API failures consume neither XP nor cooldown. Uncertain API outcomes retain a
durable pending charge rather than retrying the movement: administrators must
inspect the real role order and complete or refund the operation on the same
page. Interrupted operations become review items on restart. Refunds never
restore XP erased by an account reset. Rankings contain clickable owner/role
mentions without notifications.
Personal-only owners can also open the shared-role ranking.

The base management embed no longer contains promotion instructions or a
standalone promotion button; promotion is offered only through the personal shop.
**갠역 상점** offers promotion, **나눔 한도 +1** (default 100,000 XP),
and **전용 채널 개설** (default 500,000 XP). Configure each product's
availability and prices on the personal-role dashboard. Quota purchases
increase the registered limit by exactly one, up to the configured purchase
cap (default 15, configurable from 1 to 1,000); they require a
registered shared role. Dedicated-channel purchases set the registration's
channel flag and cannot be repeated while it is set. Administrators can edit
this flag for existing channels. Actual channel creation remains manual.
New dedicated-channel purchases require a registered recipient quota of at least
5 by default. Configure `shop.channelMinRecipients` from 1 to 1,000 on the
dashboard; both the shop and confirmation embeds show the current minimum.
This checks the quota, not the current recipient count, and never removes
existing channel ownership. The condition is checked before any XP debit or
notice enqueue. Older settings acquire 5 on reads; older clients preserve
an already configured minimum on saves. No schema change is required.
XP debit, settings-version increment, audit, receipt, and channel-notice enqueue
are atomic. Confirmation-bound request keys prevent double charging on repeated
clicks while allowing another quota purchase from a new confirmation.
Channel purchases post a new message in the purchase channel mentioning only
administrator role `1448364184684200097`, with only that role allowed to notify.
Schema 34 adds only an indexed durable
notice queue. Delivery verifies the channel and bot permissions (two fresh
Discord reads and one message POST), supports threads, uses an enforced stable
nonce, and retries with bounded backoff across restarts without buying again.
The request embed shows the buyer and spent XP, without their personal role.
No polling query runs when the queue is empty; the existing worker checks pending
notices. Sent notices use the existing bounded 30-day cleanup; pending notices
are preserved. Existing tables, product orders and other balances are untouched.
Deploy schema-36 backend before this dashboard; no command re-registration
is necessary for this update.
Owners marked O, including administrator-registered channels, can use the
**입장 환영 메시지** modal. Its placeholder is
`{유저}님 {채널}에 어서오세요!`; saved text is prefilled and empty text disables
welcomes. Administrators assign each owner's dedicated channel and template
on the personal-role dashboard. Only the owner's template is editable through
the command; a missing destination is explicitly reported.
Authoritative member-role observations detect new shared-role grants from bot
commands and manual Discord assignments without another full member fetch.
Initial startup observations do not welcome existing holders. Real joins with
initial shared roles are eligible. Schema 35 adds only an indexed durable
welcome queue; pending entries survive restarts and terminal entries use the
existing 30-day cleanup. Role removals, disabled templates or changed channel
registrations cancel obsolete queued deliveries with an audit record.
The existing worker sends at most one welcome per second, including ticks
triggered by purchases, and retries with increasing bounded intervals using
a stable enforced nonce. Each attempted delivery uses two fresh channel/bot
permission reads and one message POST. Text messages do not require EmbedLinks.
`{유저}` mentions the recipient; `{채널}` uses an escaped channel name, not
a channel link. `{역할}` mentions the registered shared role and allows
notifications to all its holders. The modal describes all three tokens and
preserves the saved default. Role notifications require a mentionable role or
the bot's MentionEveryone permission; missing permission is logged and retried.
Only the recipient and, when `{역할}` is present, that shared role may notify;
other users, roles and everyone remain blocked. Tokens are replaced in one pass
so channel names containing token-like text remain literal.
Channel destinations are verified with the existing single channel-list read
on dashboard saves, not one lookup per owner. Legacy reads do not rewrite JSON;
old-client saves preserve omitted welcome fields.
Changing the purchase cap never reduces existing owner quotas. Older shop
settings and drafts acquire the default; legacy settings saves preserve a
previously configured cap. Other users interacting with any personal-management
control receive private guidance to open their own menu, without a public error
or mutation. Buttons, selectors and message-originated modal results update
the original message; content-only steps are shown in an embed.
Navigation buttons return to management or the shop in that same message.
Shared-role recipient selection only previews the target and role. The owner
must press the blue **추가** or red **제거** button to apply it; buttons are disabled
until a recipient is selected. Confirmation rechecks current authorization and
role ownership, and other users receive private errors without changing roles.
Removal options retain server display names and show Discord usernames instead
of numeric IDs. Numeric identifiers remain internal selection values; usernames
reuse the existing fresh member-list response without another lookup.
The ordering button is labeled **나눔역 순서** and entries use **1번, 2번** rather
than competitive ranks.
The **나눔역 개설** product defaults to 100,000xp with a dashboard-configurable
price and sale flag. Only owners without a registered shared role may buy it;
quota upgrades also require a shared role. Creation makes
`{personal role name} 나눔` with zero permissions, places it last between the
existing boundary roles, and automatically registers it without granting it to
the owner. Names exceeding Discord's 100-character limit fail before charging.
Schema 36 adds a durable creation receipt table without rewriting existing rows.
Charges and receipts are atomic; retries cannot create another role or charge
again. Definitive failures delete the new unregistered role and return the XP,
respecting account resets. Ambiguous outcomes remain in dashboard review.
Administrators can confirm a matching created role or return the XP; an unknown
role ID is never blindly deleted. Creation, placement and verification use the
existing role reads, not a full member fetch. Terminal receipts use 30-day cleanup.
Slash commands and message-less modal submissions create replies as before.
Dedicated-channel
notifications remain separate new messages to deliver role notifications.

Schema 29 adds only `xp_personal_role_moves` and its pending, cooldown and
terminal-history indexes. Existing tables and balances are unchanged.
Terminal records use the existing bounded 30-day history cleanup; unresolved
records remain available for review. Registered roles cannot also be shop,
reward or administrator roles. Action-time work adds fresh Discord member/role
requests and settings/audit writes; promotions additionally write a debit and
durable outcome, while icons download at most 256 KiB without image decoding.
Deploy the backend and re-register guild slash commands before publishing the
dashboard. Review endpoints are `GET /api/personalroles/moves` and
`POST /api/personalroles/review` with `{requestId,resolution:"complete"|"refund"}`.

## Santa survival leaderboard and first-success rewards

The separate AEM mini-game uses member-authenticated `POST /api/santa/runs`
with `{key,rulesVersion:4}` and `POST /api/santa/results` with
`{key,elapsedMs,rulesVersion:4,replay:{ticks,input}}`. Missing/old rules return `SANTA_RULES_CHANGED`
with hard-refresh guidance rather than adding scores from the old game.
The three-minute release resets only Santa runs/bests, once, after a protected
database backup; it does not migrate or delete XP/quiz data. No request may
choose its user or guild. Schema 24 adds one current/recent run and one personal
best per guild/member, with indexed expiry and ranking lookups; XP, rewards and
quiz data are unchanged. Starts prune at most 100 expired runs.

Runs expire after 24 hours and a new start supersedes that member's previous
tab. Identical retries preserve the original start time or accepted score;
changed result replays and scores beyond server wall time (with 1 second clock
tolerance) are rejected. This is lightweight event validation, not authoritative
anti-cheat: a modified browser can still submit a plausible forged record.

Finish responses contain at most 20 active members' personal bests, descending
by milliseconds, plus the caller's own best/rank even outside that list.
Exact ties share a rank and retain stable first-achieved/user ordering.
Existing member-name enrichment supplies server nicknames without per-row
Discord requests. Each round adds two API requests, live membership checks and
small transactional SQLite writes, but no per-frame traffic or game simulation.
Schema 28 issues a stable server-generated uint32 random seed on each start.
Every completed round, including failures, stores gzip-compressed changes to the
actual fixed-60-Hz keyboard/mobile input and its seed for 30 days. The simulation
ends successfully at 36,000 ticks (ten minutes); the first-success threshold
remains two minutes. The result route alone allows a 1 MiB JSON body, bounded
gzip expansion to 576,000 bytes and at most one 16-byte input record per tick.
Logical input hashes preserve idempotency across different gzip encodings.
An indexed minute cleanup deletes at most 100 expired replay rows per pass,
without deleting personal bests or lifetime reward claims.

`GET /api/santa/replays/:id` requires live same-guild membership and `quiz.manage`
(including the owner); replay URLs use `/events/santa#replay=<id>` and never
start rounds, submit scores or grant rewards. Missing/expired replays return 410.
Shared quiz reward history links to each member's highest personal-best round,
not the first rewarded round; ties retain the first-achieved best. Payout amounts,
timestamps and lifetime claims are unchanged. Missing or expired best replays
are not replaced with lower scores. Historical runs cannot be reconstructed.
Regular keyboard input intervals, repeated keyboard sequences and a third
identical substantial input trace enqueue a no-ping summary and administrator
replay link in guild `1448354755012333713`, channel `1448365460973289494`.
These conservative signals are not proof of automation and do not cancel
rewards or punish players. Replay validation is not authoritative collision
simulation; the browser viewer explicitly flags a result that fails to reproduce.
Reports use the existing durable quiz-log queue/retries but an independent fixed
channel, atomically with replay storage. Recording adds bounded end-of-round
compression, transfer/storage and indexed analysis, not ongoing uploads.
Deploy schema 28 and both API body-limit layers before publishing the version-4
client and its new allowlisted replay module.
Schema 25 adds `xp_santa_rewards` without altering XP, settings or rankings.
Each member's first new result at or above 120,000 ms after the update receives
1,225 XP and role `1583495223873376358`. Existing winners may earn it on a new
success; historical finished-run replays are not retroactively rewarded.
The result, lifetime reward claim, XP ledger (`santa_reward`) and role job
commit in the same transaction. Identical retries return the same award, and
subsequent successful runs report `already` without paying again.
The two-minute threshold update preserves all existing runs, rankings and
reward claims; only the success/reward cutoff changes. Rule version 3 rejects
old three-minute clients before they can submit mismatched results.
The existing role queue retries initial delivery failures. A durable delivery
acknowledgment prevents later member events, restarts or wins from restoring a
role manually removed after successful delivery. This role is reserved from
level/forum/quiz automation, shop products and administrator-role settings.
The result exposes the actual role name and pending state; only explicit status
checks re-read it. Role metadata uses the existing cache and no gameplay polling
or per-member leaderboard Discord requests are added.
The existing per-user, IP and edge limits still apply. Deploy this API before
publishing the game widget; do not replace the canonical dashboard login URL.

## Quizzes

`/퀴즈` creates a public, ordered quiz with owner-bound answer modals. Question
embeds omit titles; questions, hints, endings and failures are visible to the
channel, but only the initiating member can advance the attempt or request hints.
Answer entry remains a modal visible only to that member. Configure its enable
switch, up to 20 question/answer/optional-hint entries, shared hint allowance,
hint lifetime, XP and up to five reward roles under dashboard command settings.
Each question may include one optional HTTP(S) image URL of up to 2,048 characters.
It appears as the question embed's main image and is replaced or cleared on the
next question; endings use only their own configured image. Existing image-free
settings and sessions remain compatible. Use publicly accessible direct image
links; expiring links may stop displaying. URLs count toward the existing
24,000-byte settings limit. The bot stores only the URL, without fetching or
uploading image files or adding Discord API calls.
Delegate `quiz.manage` to allow configuration. Quizzes are disabled by default.
Disabled quizzes are absent from the guild slash-command list; enabling restores
only `/퀴즈`, without bulk-replacing other commands. Configuration saves and
runtime startup request synchronization through the existing worker. Failures
are diagnosed and retried after at least 30 seconds (respecting longer provider
rate limits); newer changes do not wait for an obsolete retry. No steady-state
Discord command polling is performed. Guild switches and manual registration use
the destination guild's saved setting. Discord clients may briefly cache an old
list, so the disabled-command execution guard remains in place.
Correct answers advance the same message. Each question allows three submissions:
the initial answer and two retries. Wrong answers retain the question and image
and append a quoted notice with remaining retries. The third wrong answer ends
the entire attempt without rewards, replacing all embed text, images and controls
with the configured Korean failure notice. Retry counts persist across restarts
and reset only when advancing to the next question. Controls and modals include
the retry revision so replayed submissions cannot consume another retry.
Discord cannot open a new modal in response to a modal submission; the member
uses the existing answer button to retry. Attempts expire after 30 minutes.
Starting again or changing settings invalidates the previous attempt.
Starts are limited to once every minute per guild/member, including after
completion, settings changes, member leave/rejoin or process restarts. Rejected
starts privately report the remaining time without changing or cancelling the
current attempt or extending the cooldown. Duplicate request IDs remain idempotent.

Dashboard **Ending** settings replace the former score result with a title-free
embed: up to 4,096 body characters and one optional HTTP(S) image URL. At least
body text or an image is required; the complete configuration remains limited to
24,000 bytes. Existing settings and session snapshots use a default completion
message until configured. Rewards, immutable claims and reward logs are unchanged.

Answers use Unicode NFKC, case-insensitive comparison and collapsed whitespace.
Hints are public, available once per question, and consume the attempt-wide
allowance permanently. Their numeric countdown updates at most once per second
and deletion is retried after Discord failures. Interaction tokens are encrypted
with a key derived from the bot token; pending cleanup survives normal restarts.
Deletion cannot be guaranteed after prolonged downtime, an uncertain initial
send without a returned message ID, token expiry (14-minute safety limit), or a
bot-token rotation. Countdowns and deletion may be delayed by API rate limits.

An all-correct attempt earns the configured XP and roles once per guild/member,
not once per attempt or configuration revision. XP, the immutable reward claim,
and pending role delivery are committed atomically. Each role is delivered once;
failed initial deliveries retry across restarts, but successful or already-held
roles are marked delivered. Removing a delivered role manually does not restore
it, including after restarts, configuration changes or leaving/rejoining.
Leaving/rejoining does not permit another reward. Historical earned roles remain
reserved and cannot also be shop, level, forum or administrator roles. No-reward
quizzes do not consume
the future reward entitlement. Correct answers and hints are excluded from
settings audit records; never put secrets in quiz content.

Dashboard **Quiz > Ending > 완주한 회원에게 엔딩 바로 표시** optionally
shows the current ending when an already-qualified member invokes `/퀴즈`.
`showEndingForCompleted` defaults to `false`; absent legacy values also mean off,
without rewriting settings or upgrading the schema. When enabled, the same-guild
full-completion flag is checked before start cooldown and again after normal live
membership verification. Ending-only replies bypass the start cooldown, have no
question controls, and do not start/cancel sessions, increment attempts, pay
rewards, or add completion records/logs. Turning it off restores ordinary starts
and cooldowns. Disabled quizzes and paused bots remain unavailable.

Select a **quiz/minigame reward log** channel in log settings to enqueue a non-pinging
Discord log in the same completion transaction. Every all-correct quiz completion
produces a **퀴즈 완수** log and history row, including practice and repeated
completions with no newly paid rewards. Failed or partial attempts do not.
Role tags identify queued
role rewards, not a guarantee that asynchronous delivery has already finished.
Santa first-success rewards use the same configured `quiz` channel, delivery
queue and retry worker, with a distinct title and event key. Enqueueing is atomic
with the reward; identical retries and subsequent wins never produce another
log. Existing Santa claims appear in history but are not retroactively logged.
`GET /api/quiz/rewards` requires `quiz.manage` and returns immutable snapshots newest
first from quiz completions and Santa reward claims, with `kind: "quiz" | "santa"`.
Even quiz IDs and odd Santa IDs provide a unique numeric cursor; pagination
orders by award time and then ID, not by the independent source row IDs.
Santa claims carry the fixed 1,225 XP and role entitlement; history reads do
not write duplicate payout records.
Schema 26 adds a per-member Santa attempt counter initialized to zero for
existing members. Each distinct new server-started run increments it atomically
once, including runs after the member's reward. Idempotent starts and result
retries do not increment it. No historical attempts are estimated.
Santa history shows the current cumulative count; its first-payout log records
the count at award time.
Schema 27 adds cumulative quiz attempts and durable completion snapshots.
Distinct accepted quiz starts count from this deployment onward, including starts
after completion; retries, cooldown failures and rejected starts do not.
Both history kinds show current cumulative attempts; logs snapshot attempts at
completion/payout. Quiz snapshots contain only actually newly paid XP and queued
role entitlements, so repeats show zero XP/no roles without consuming future
reward eligibility when the quiz has no configured reward.
The endpoint uses `before`/`limit` pagination (maximum 50), with optional
`kind=quiz|santa`, literal cached nickname/ID substring `q`,
inclusive UTC ISO `from`/`to`, and `rewarded=yes|no` filters.
Role-only entitlements count as rewarded. All filtering precedes pagination.
Historical records remain readable while the command or log channel is disabled.

Santa starts and owned result submissions require a fully correct quiz completion
in the same guild, including for administrators. `GET /api/me` exposes
`quizCompleted`; unqualified requests fail with `SANTA_QUIZ_REQUIRED` (403).
Later quiz failures or settings edits do not revoke eligibility. Migration
recognizes existing quiz reward claims and retained fully correct sessions,
preserves historical paid history IDs, and invents neither attempts nor logs.
Deleted historical no-reward sessions cannot be reconstructed; those members
must complete again. Existing Santa scores, rewards and role delivery remain intact.
Deploy schema 27 before publishing the matching frontend.

Schema 20 adds quiz sessions, one-time reward claims and hint-cleanup records
without changing existing balances. A deliberate full experience reset clears
these personal records; ordinary member lifecycle events do not clear claims.
Schema 21 adds an index over existing per-member quiz start timestamps for the
restart-safe cooldown, without changing quiz records, settings or balances.
Schema 22 adds a default-zero per-question retry counter to existing sessions.
Schema 23 tracks pending quiz role deliveries separately from reward history.
Existing claims default to no pending roles, preventing historical rewards or
stale role jobs from restoring roles removed by administrators.
Deploy the backend and dashboard and re-register guild slash commands before use.

## Managed embeds

The dashboard's server-management embed page has builder and post-management
tabs. The owner delegates `embeds.manage` through role/permission management;
it authorizes both tabs and their API endpoints. Templates and posted messages
have separate unique internal names, never included in Discord message bodies.
The builder supports author links/icons, title/link, description, images,
thumbnail, footer/icon, timestamp, 25 fields, save-as and versioned overwrites.
Preview rendering stays in the browser. HTTPS image previews load directly
from their supplied URLs without referrers; unsupported Markdown is approximate.

Schema 18 adds templates, tracked posts and persistent mutation receipts.
Migration preserves existing data. The offline experience-reset workflow also
preserves these tables and their configuration audit records.
Deploy the backend and API/dashboard Workers before serving the updated UI.
Only embed API requests accept up to 128 KiB; other JSON limits stay 32 KiB.

Posting supports ordinary server text and announcement channels where the bot
can view, send and embed. Mentions never trigger notifications. Editing a
template queues updates to every linked post while preserving message IDs;
saving a copy leaves existing posts unchanged. Delivery is serial, with a
two-second gap between attempts. The manager reports pending/failed work and
supports retries, switching templates, renaming records and deleting messages.
A referenced template cannot be deleted. Deleted Discord messages are not
silently recreated. Existing unrelated bot messages cannot be imported.

Interrupted or uncertain first sends require manual Discord inspection before
retry, because a message may already exist. Delete any untracked duplicate
manually before retrying. Such uncertain records cannot be automatically removed
without a known message ID. Successful deletes, including already-missing
messages/channels, remove the tracking record. Persistent mutation receipts
prevent repeated dashboard submissions from creating duplicate tracked posts.

## Dependency safety

Required development tools use Mocha 12, c8 12 and Sinon 22.
Scoped overrides select patched `glob` 15 and `minimatch` 11
only for Mocha and test-exclude: their upstream ranges still include vulnerable
major versions. The existing glob discovery, include/exclude and coverage
workflows are regression-tested with these overrides. Revisit them when the
upstream packages adopt patched ranges.
The full bot dependency graph, including development tools, and the minimal XP
runtime graph pass `npm audit` with no published advisories at the time of the
check. This is not a guarantee of application security. Install without
lifecycle scripts when restoring development dependencies.

---

## Project structure

```text
src/xp-bot.js                 Discord Gateway and guild command registration
src/xp-api.js                 Authenticated loopback dashboard API
src/xp-worker.js              Public API Worker and edge protection
src/xp-dashboard-worker.js    Standalone dashboard asset Worker
src/xp*.js                   XP, economy, games, persistence and UI modules
deploy/xp/                   Oracle services, runtime packages and API Worker
deploy/dashboard/            Standalone dashboard Worker configuration
scripts/                     Installation, backup and dashboard asset packaging
test/xp*.test.js             Off Record regression tests
```

## Local setup

Development tooling requires Node.js 22.12 or newer; use Node.js 24 for the
Gateway runtime. Install dependencies without lifecycle scripts:

```sh
npm ci --ignore-scripts
cp .env.example .env
```

Configure `XP_DISCORD_TOKEN`, `XP_APPLICATION_ID`, `XP_GUILD_ID` and
`XP_OWNER_ID` privately in `.env`, following [Discord Setup](#discord-setup).
For local development set `XP_DATABASE_PATH=storage/xp.sqlite`.
Missing or invalid owner configuration deliberately prevents startup.
Never commit private environment files, credentials or databases.

```sh
npm run xp:check
npm run register
npm start
```

`npm start` and `npm run register` are equivalent to `npm run xp:start` and
`npm run xp:register`. Registration replaces commands only for the configured
XP application and its active guild. It makes a real Discord API change.
Do not run a second Gateway against the production bot/database while the
production service is active.

## Deployment and validation

`npm run publish` deploys only the API Worker using
`deploy/xp/wrangler.toml`. It does not install or restart the Oracle bot.
Review the live allowed frontend origins before publishing; preserve them
with an explicit variable override until a dashboard migration is ready.
Use [the gateway deployment instructions](#workersdev-gateway-current-deployment)
and [Ubuntu Service](#ubuntu-service) for production changes.
Build the standalone frontend with `npm run dashboard:build` and deploy it
separately using `deploy/dashboard/wrangler.toml`.

```sh
npm test
npm run lint
npm run publish -- --dry-run
npx --no-install wrangler deploy --dry-run --config deploy/dashboard/wrangler.toml
```

## XP Gateway Bot

### Owner bot settings and XP pause

The owner-only **봇 설정** dashboard page (`#/owner/guild`) includes confirmed
pause/resume controls and the existing target-server form. Pause state is stored
in SQLite per guild and survives runtime restarts. Only the privately configured
owner can change it; it cannot be delegated through administrator roles.
Resume before switching the target server.

Pause first drains admitted economy operations, resolves outstanding role orders
against Discord (completed if already delivered, refunded otherwise), cancels
pending PVP matches and timed raffles, and refunds their reservations using the
existing reset-version/forfeiture rules. If Discord verification fails, the pause
does not commit. The resulting cancellations, refunds and pause audit entry
commit together. Retry an uncertain request with its original expected version;
a stale retry never overwrites a newer state change.

While paused, non-owners cannot earn message/voice/attendance XP, purchase, play,
gift, enter/start/finish raffles or perform administrator XP adjustments. The
ledger also enforces the restriction. Owner activity and owner-initiated actions,
including adjustments/gifts/raffle payouts to other members, remain allowed.
Read-only records/rankings/catalogues and authorized configuration remain
available. Automatic leave/rejoin balance resets are skipped during the pause,
not replayed on resume. Voice fractions and elapsed paused time are discarded;
delayed messages from before the latest transition cannot earn XP after resume.
Cancelled transactions do not restart on resume.

Authenticated `GET /api/bot` and `/api/me` expose the status for the dashboard
warning. `GET/POST /api/owner/bot` provide owner controls with optimistic versions.
The dashboard refreshes the warning every 30 seconds while visible and on focus;
backend enforcement is immediate. Deploy the matching runtime/API before the UI.
Implementing or deploying these controls does not itself pause the bot.

The XP bot uses a persistent Node.js 24 Gateway process. Only the Gateway,
optional loopback JSON API and durable background jobs run on the XP VM.
No browser, Chromium or crawler runs there. The minimal deployment manifest
is in `deploy/xp`.

### Diagnostic Audit Explorer

The existing guild-scoped `xp_audit` history also persists structured
`diagnostic.*` records. Schema v16 retains audit originals for 180 days and
archives older counts by month/action/severity/source. Configuration, migration
and lifecycle metadata remain original records. Historical journal messages are not imported, and
diagnostic fields that were never collected cannot be reconstructed.

The owner and delegated `audit.view` administrators can read
`GET /api/audit`. It supports `limit=1..100` (default 50), `before` keyset
pagination, literal `q` searches (maximum 200 characters), exact `actorId`
(Discord ID or `system`), `action`, `source`, `level` and inclusive `from`/`to`
UTC ISO timestamps. Unknown/duplicate parameters and invalid ranges are rejected.
Search covers action, actor ID, cached guild nickname and full stored details
across the guild's retained history. Each response includes `items`, filtered
`total`, `limit`, guild-scoped `actions`, `nextCursor` and separate monthly
`archived` counts. Without `from`, the API defaults to the last 30 days.
File-backed audit queries run in one read-only worker, with a two-second deadline
and explicit busy/timeout errors; other bot/API work does not wait on the scan.
Successful audit reads do not create audit entries.

Authenticated members can read `GET /api/ledger` with `limit=1..100` (default
50), `before`, literal `q` (up to 200 characters), exact `kind` and inclusive
`from`/`to` UTC ISO timestamps. Unknown/duplicate filters, invalid dates/ranges
and attempts to select another user are rejected. Rows, filtered `total`, kind
options and separate monthly summaries are always scoped to the authenticated
member and current guild. Counts exclude the cursor and archived summaries.
The existing member index supports paging; two additional member-scoped queries
compute counts and kind options. Reads do not change balances or retention.

`GET /api/me.profileTheme` reports the tier, representative hidden-role color
and role name using the same lightweight identity rules as `/프로필`, without
importing profile renderers. It reuses the cached role catalog on existing member
reads, with no image rendering or extra polling. Only the profile administrator
role selects God; dashboard ownership does not. Missing profile boundaries or
dividers produce a logged warning and explicit theme error metadata, preserving
dashboard access rather than silently inventing the member's tier.

Dashboard sidebar icons are generated from the same profile emblem SVG geometry.
Run `npm run dashboard:build -- --generate-profile-emblems` to regenerate the
checked-in frontend icon module. Normal asset builds require exact equality with
the canonical renderer and package it as the tenth allowlisted public asset.
This is build-time work only; the bot API does not render or serve dashboard icons.

Levels distinguish normal completion (`info`), expected input/permission/expired
state notices (`notice`), operational interruptions (`warning`) and unexpected
failures or failed response delivery (`error`). `level=problems` selects only
warnings and errors. Sources include `audit`, `interaction`, `api`, `gateway`,
`game`, `pvp`, `nickname`, `levelrole`, `order`, `raffle`, `log` and `runtime`.
Background actors use `system`; affected member/job/match IDs remain in details.

Interaction diagnostics retain command/component family, receipt and elapsed
times, acknowledgement latency and age, deferred/replied state, phase, tracking
and client readiness, safe Discord/HTTP/transport codes and bounded callsite/
cause chains. Acknowledgements aged 2.5 seconds or more receive a warning.
Primary and failed error replies share a trace ID and related audit ID. API
failures retain the public `X-Request-Id`, authenticated actor, normalized route,
status and timing. Expected unauthenticated 4xx traffic is excluded except OAuth
callback failures; timeouts and server failures are retained. Gateway lifecycle
records include shard/close codes without raw session or close-reason data.

The diagnostic writer uses strict field allowlists: no raw exception messages,
request bodies, cookies, headers, OAuth codes, query strings, webhook/interaction
tokens or full private filesystem paths. Known `XpError` wrappers preserve
upstream causes for safe extraction. Persistence failures emit an explicit safe
stderr record and never replace the original response or financial outcome.
Game settlement, reservation, animation and worker retry behavior is unchanged.

### Casino restrictions

The fixed role `1580968574577803284` blocks slots, wheel, parity and dice,
including PVP joins/decisions and dashboard game requests. Granting it cancels
unsettled games; PVP escrow uses the existing refund rules. Settled games are
not reversed. The role cannot be sold, automated as a reward, or delegated as
an administrator role.

`/카지노금지 [기간:N]` applies a self-restriction for N rolling 24-hour days
(default/minimum 1). An explicit `대상` pointing to the caller is also allowed.
The owner and members with a role selected in **명령어 설정 → 카지노 금지 →
카지노 금지 관리자 역할** may target another member. The independently delegated
`casinoban.manage` permission only controls dashboard settings and list access;
it does not authorize targeting other members. Command administrator roles default
to empty and cannot be sold or assigned as automatic rewards. Native Discord
administrator permissions alone do not authorize the bot command. Existing
restrictions cannot be shortened or overwritten by repeating the grant command.

Grant results and `/카지노금지 옵션:남은기간` replies are public; early-release
quotes, confirmations and payment results remain private.
Successful grants mention the target member and restriction role, followed by
the expiry date and time in a Discord timestamp. Mentions do not send notifications.
Pending grants retain an explicit retry warning rather than claiming success.
Remaining time shows hours, minutes and seconds.
Roles assigned directly in Discord are indefinite and show `관리자 문의`.
Administrators may remove the role directly in Discord at any time.
`/카지노금지 옵션:해제` previews the larger of 50% of the current balance and
10,000 XP, capped at the current balance; confirmation is private, owner-bound,
expires after ten minutes and
must be renewed if the price changes. The percentage cost rounds to the nearest
whole XP, with half an XP rounding up. Confirmations display the exact integer charge.
Balances below 10,000 XP pay their entire balance, including a zero-cost release
for a zero balance. For example, 5,000 / 11,000 / 21,000 XP balances preview and
pay 5,000 / 10,000 / 10,500 XP respectively. Cancel invalidates the quote.

Schema v15 persists restrictions, quotes and role-work retries across restarts.
Offline experience resets preserve restrictions, discard the affected guild's
release quotes and require pending role changes to finish before reset planning.
Expiry is checked on the existing one-second worker, one member per tick; queues,
Discord availability and rate limits may delay role removal. Removal is free at
expiry. Paid release debits exactly once and persists removal work before calling
Discord; an API failure is explicitly shown as pending, retried with backoff and
never charges again. Restrictions remain enforced until removal is verified.
The dashboard's **명령어 설정 → 카지노 금지** tab is grouped with gift and raffle
settings while retaining independent permissions and existing URLs.
The casino restriction list is paginated and shows current holders,
remaining time (as of the fetch), pending role changes and retry warnings.
Startup reuses the existing member fetch; Gateway events reconcile manual changes
without periodic full-guild polling. Re-register guild commands after deployment.

### XP Rules

| Activity | XP |
| --- | --- |
| Message | 4 by default, with a 1-second per-user award cooldown |
| Voice | 20 by default per completed 5-minute interval |
| Attendance | 500 by default, once per Korean calendar day (UTC+9) |
| Self mute or self deafen | Configurable reduction, 50% by default, applied once |
| Server mute or server deafen | No reduction |

Cumulative default level threshold: `max(0, floor(((10 * level)^2 - 5) / 3 + 1))`.
The entire `10 * level` term is squared, and fractional thresholds are rounded
down to match the reference table: levels 1-5 require cumulative XP of
32, 132, 299, 532 and 832. Therefore, 520 XP is level 3 and 588 XP is level 4.
Level numbering starts at 0. XP rewards, payments and fees round to whole XP;
signed ledger deltas round halfway away from zero. Fees round first, and
recipients receive the integer remainder.
Storage retains milli-XP units for compatibility, but current balances and new
payments are multiples of 1,000 milli-XP. Schema 17 rounds existing balances once
using `rounding` ledger adjustments, including inactive members. Historical ledger
entries and monthly summaries retain their original precision; reconciliation
includes the adjustment rather than rewriting financial history. Level changes
caused by rounding use the existing nickname/role synchronization queue.
Voice rewards round once per completed reward interval, consistently whether
intervals are processed individually or in a batch. XP statistics round their
final totals, averages and medians to whole XP.
Percentages and multipliers retain their existing precision. All distinct
messages count in statistics, including messages inside the award cooldown.
Bots and webhooks are ignored.

Human-readable numbers use three-digit comma grouping throughout bot messages
and the dashboard, including XP, levels, ranks, attendance, activity counts,
voice hours and game multipliers. Slot probability images include the comma
glyph as well. IDs, component payloads, Discord timestamps, URLs, user-written
text, raw diagnostic JSON and editable numeric inputs retain their original
representation. Formatting does not change numeric API values or calculations.

Voice XP is awarded even when a human is alone in a channel; no second member
is required. The same configurable self-mute reduction applies to solo and
shared channels. Every voice channel is eligible, including the server's
designated AFK channel, private one-person channels and ordinary idle rooms.
Channel-level exclusions are no longer supported; existing role exclusions,
bot pause settings and configured reward rates still apply. State changes weight the
elapsed parts of each interval: 2 minutes unmuted plus 3 minutes self-muted
earns 14 XP. Moving channels preserves interval progress; disconnecting from
voice discards an incomplete interval. Voice statistics include connected time,
including muted or role-excluded time. XP is booked on the day
it is settled; voice duration is split at Korean midnight.

The dashboard's **서버 운영 → 활동 경험치** page uses versioned
`GET/PUT /api/settings/activity` settings:
`messageXp`, `voiceXp`, `voiceMuteReductionPercent`, `messageCooldownMs`, `excludedRoleIds`, and
`levelFormula: { quadratic: 100, linear: 0, constant: -2, divisor: 3 }`.
Rewards are integers from 0 to 1,000,000; zero disables the reward but not
activity statistics. The message cooldown is 0-86,400,000 milliseconds,
edited in seconds with 0.001-second precision. The voice interval stays fixed
at five minutes, with existing eligibility unchanged.
Before a voice reward update, mature intervals are settled at the previous
rate; pending partial intervals retain their time and use the new rate at
their next payout.

`voiceMuteReductionPercent` defaults to 50 and accepts integers from 0 to 100.
Zero removes the self-mute reduction; 100 disables voice XP for self-muted or
self-deafened time. Server mute/deafen remains unaffected, and combined self
flags apply the reduction only once. Saving settles elapsed time with the old
reduction before applying the new reduction to future time, without losing
partial intervals. Session multipliers retain their baseline state weights
(0, 0.5 or 1), including at 0%/100%, so rate changes cannot confuse muted
members with unmuted or ineligible members. Existing settings expose the
default without rewriting rows or changing the database schema.

`excludedRoleIds` defaults to an empty list and accepts up to 100 distinct
Discord role IDs. Holding any selected role blocks message/voice XP and
attendance itself: no attendance record, streak update, reward or consumed day.
This role policy also applies to the owner; it does not restrict gifts,
administrator adjustments, shops, games or raffle payouts. Message counts and
voice-duration statistics remain available. Excluded humans still count towards
voice-channel occupancy for other members.
Member roles are initialized at bootstrap or from message/voice member snapshots,
and refreshed by Gateway member events and trusted member reads.
Message/voice caches cannot overwrite newer authoritative role snapshots.
With exclusions configured, unavailable role
information withholds automatic XP and attendance reports an explicit error.
Stale REST observations cannot overwrite newer role events. Role/policy changes
settle mature eligible voice intervals first, discard partial intervals only for
members whose eligibility changes, and never replay excluded voice time or
observed delayed messages. Old saved activity settings read as an empty exclusion
list without rewriting rows, bumping versions or migrating the schema.

Custom cumulative thresholds use
`max(0, floor((quadratic * level^2 + linear * level + constant) / divisor))`.
All coefficients are bounded integers: quadratic/divisor 1-1,000,000,
linear 0-1,000,000, constant -1,000,000-0. Level 1 must require positive XP,
and thresholds must strictly increase. Exact integer arithmetic resolves
level boundaries; no user-entered code or expression evaluation is used.
Changes preserve XP balances and ledger history, immediately recalculate
profiles/rankings/shop previews/raffle eligibility, and schedule the existing
resumable nickname sweep. Reward-only changes do not schedule a full sweep.
The public shop response includes `levelFormula` for consistent purchase
previews. Unconfigured guilds retain the original defaults without creating
settings rows or changing the database schema.
Owners can edit the section; other administrators require explicitly delegated
`activity.manage`. Deploy the matching backend before publishing the new
dashboard route or granting its new permission.

Leaving the server removes the member from ranking. XP reset is enabled by
default: leaving and rejoining reset the balance to zero. Disabling
`lifecycle.resetOnLeave` preserves the inactive balance and restores access to
it on rejoin. Enabling reset while a member is absent resets that preserved
balance on rejoin. Previously reset XP is never restored by disabling reset.
Historical activity and attendance records remain, preventing same-day
leave/rejoin attendance farming. Tied XP balances share a rank.

Attendance replies include cumulative attendance, the current streak and both
personal ranks, even when today's reward has already been claimed. An attached
calendar card shows Korean-calendar check-in dates for the current month,
monthly and lifetime totals, and the historical longest consecutive streak.
Check marks distinguish completed days from upcoming days; today's check-in
has a separate highlight. The card renders original icons and licensed Noto
Sans KR glyphs without needing a runtime font installation, and its attachment
description includes the check-in dates and streaks as text. Streaks remain
current through the following Korean calendar day and expire after a
missed day. Attendance and XP ranking buttons show up to ten active members,
sharing tied ranks, plus the requesting member's own rank outside the list.
Members with no current streak do not receive a streak rank.
Schema version 3 backfills persistent per-member attendance summaries. SQLite
triggers keep summaries consistent with inserts, edits, deletes and rollbacks.
Normal ranking refreshes scan member summaries, not every historical check-in;
historical-date reads retain their exact original semantics.

### Persistence, Permissions and Economy

The store applies a versioned SQLite migration on startup. Back up the database
before the first upgrade. Existing balances become opening ledger entries;
historical transactions are not fabricated, and attendance history is reused.
Unsafe legacy balances and schemas newer than this application are rejected.
An older application is not a supported rollback path for the upgraded database;
restore a matching code/database backup together.

An approved legacy-bot migration has a separate offline reset tool:
`node scripts/reset-experience.mjs MODE DATABASE PROTECTED_DIRECTORY`.
The separately approved modes are `plan`, `reset`, `verify`, `transfer` and
`verify-transfer`; do not run the transfer or final verification without their
own stage approvals. Stage 7 adds `prepare-resume`, which requires the protected
stage-6 proof, verified epoch-aware dashboard deployment and a fresh pre-stage-7
backup. It seeds nickname bases, preserves role-excluded nicknames, enables the
existing nickname policy and releases the migration startup gate atomically.
It does not lift the global bot pause or start the runtime. Drain and verify
nickname processing under that pause before resuming through `XpBotControl`;
do not bypass its voice-session boundary handling with a direct settings write.
Preparation is one-shot: a repeated invocation refuses the already changed state.
Run it as root with the existing server-local environment, never by copying that
environment into an archive. Each destructive stage needs separate operator
approval. The tool requires the systemd runtime to be stopped, root-only frozen
snapshots, a matching fresh backup and verified installed guard hashes. It
preserves other guilds, settings, products, membership identity and configuration
audits. Current-guild personal histories and logins are cleared atomically;
reset versions advance exactly once. Reset mode does **not** transfer XP.
Transfer mode sets the exact frozen balances in one transaction, including
zero-value migration ledger entries; its execution marker and unique per-member
operation keys prevent double credits. Neither mode resumes the bot.
The migration audit blocks runtime startup until separately approved completion.
After resumption, old dashboard requests and Discord components are rejected;
new dashboard keys use the epoch returned by `/api/me`. Publish the matching
dashboard assets before resuming. Rebuild nickname base names from the approved
source prefix before enabling nicknames; old caches can contain the old level
prefix and must not be reused unchanged. Never restore the backup automatically.

Message, voice and attendance credits, adjustments, gifts, purchases, games,
raffles, resets and refunds use the same transactional ledger path.
Balance, ledger and level-change job writes
commit together. Replayed transaction keys return the original result, while
different request contents under the same key are rejected. Membership
generations cancel stale work; reset versions prevent a late refund from
recreating reset XP. A forfeited refund records a zero-value ledger entry.
With reset disabled, a valid refund can credit a preserved inactive balance
without reactivating the member.

Versioned settings cover activity XP, attendance, lifecycle, access, gifts, nicknames, level-range roles,
shop availability, all four games and raffle limits. Updates require the
expected version and save an audit record atomically. Owner
The owner configured privately with `XP_OWNER_ID` alone controls delegation; delegated roles receive only
explicitly selected capabilities, combined across their current roles.
Discord Administrator permission alone does not grant application access.
The owner may explicitly delegate an existing high/Administrator role; sale-role
safety restrictions are not incorrectly applied to this trusted decision.
Any role referenced by a product is rejected for delegation, and delegated
roles cannot be sold. Purchase role IDs come from fresh Discord membership,
never browser input. Reward changes affect only future check-ins.

Gifts charge the sender the requested amount; the receiver gets that amount
minus `floor(amount * feePercent / 100)`. The default fee is 15%, configurable
from 0-100%. Deliberately splitting small transfers to avoid rounded fees is
allowed. Gifts cannot target self, bots or inactive/nonmembers.
Gift confirmations use a level-three Markdown heading and a native Discord user
mention for the recipient, with only that recipient allowlisted for mention
notifications. Single-member adjustment confirmations use the same heading
and target-only mention policy. Other replies retain their no-ping policy.
Gift whole-XP amounts use
commas and the applied dashboard fee percentage captured in each new receipt,
with no space before `xp`:
`### <@USER_ID>님에게 4,250xp를 선물했습니다. (보낸 5,000xp · 수수료(15%) 차감 750xp)`.
Retries retain that rate
even after settings change. Legacy receipts without rate metadata explicitly
show that the rate is unavailable rather than substituting current settings.

#### All-in experience input

The amount option on `/슬롯`, `/돌림판`, `/홀짝`, `/주사위`, `/경험치선물`
and `/경험치추첨` accepts positive whole numbers or `올인`, `all in` and `all`.
English aliases are case-insensitive; surrounding whitespace is ignored.
All-in resolves the available whole-XP wallet balance when the transaction
starts. Funds reserved for an unrevealed PVE game are not spent.
PVP escrow and funded raffle reservations are already debited and
are not subtracted a second time.

- Games use `min(available whole XP, configured maxBetXp)`. A 10,000 XP
  maximum uses 5,000 from a 5,000 XP wallet or 10,000 from a 15,000 XP wallet.
  Existing minimum-stake, payout, access and one-active-game checks still apply.
  Dice double-down rules are unchanged; the configured maximum applies only
  to the initial stake.
- Gifts use the available whole XP up to the existing 1,000,000,000 XP
  transaction ceiling. Included fees and their rounding rules are unchanged.
- Raffles use `min(available whole XP, configured maxAmountXp)`, with the
  existing included fee. An authorized unfunded raffle also uses its
  organizer's available balance as the amount basis, but does not debit it;
  its permissions and fee-free payout remain unchanged.
- An unavailable balance or an amount below the game's minimum is rejected,
  never rounded upward or silently replaced with a minimum.
- Explicit numeric amounts are not clamped. Excessive amounts still fail.
  Raw request bodies remain the idempotency fingerprint, and retries return
  the original amount/fee without recomputing from a changed wallet.
  PVE stakes are fixed before animation and settled only at reveal.

The existing gift and PVE HTTP routes accept the same amount values. No new
dashboard execution pages are added. Administrator XP adjustment options remain
integer-only. Re-register guild commands after deploying this change: the six
amount options are now Discord strings with all-in help. Cached integer options
under both the current and former option name remain accepted during rollout.
No database migration or production dependency changes are required.

Role products have versioned titles, descriptions, prices and roles without
automatic expiry. Discord uses a native scrollable select menu, grouped beyond
25 options, followed by an explicit confirmation. Its option labels use
`상품명 · 100xp`, reserving room for the price within Discord's 100 UTF-16-unit
limit; option descriptions contain only the product description and are omitted
when empty. The bot menu excludes current role holders, pending/processing/review
orders, unavailable roles and disabled products before pagination. Products
remain listed when the member lacks sufficient XP, but purchase stays disabled.
The bot-only `shop.menu` read orders all eligible products by current Discord
role hierarchy (highest first, lower snowflake first for position ties), then
paginates 25 choices. Role-based cursors keep pages navigable when an earlier
product becomes owned or pending; existing sort-order cursors are accepted for
old bot components. New menus use **페이지 1**, **페이지 2**, etc. buttons with the
current page highlighted and disabled. Up to five numbered buttons appear in a
moving window for larger catalogs, keeping Discord row/component limits valid.
Selection, purchase confirmation and cancellation preserve the selected page.
Cancellation uses a separate component action so its ID never duplicates the
current-page button; Discord requires unique custom IDs across the whole message.
If filtering removes the last page, stale numbered buttons open the last
remaining page. Empty/closed menus show an explicit explanation.
The web/API `shop.list` keeps the configured category-local product order and
its existing purchase-state display. Detailed bot embeds and final purchase
confirmation remain unchanged. Web and bot purchases use
the same service. Current role holders see purchase completion and cannot be
charged again, regardless of how the role was obtained. If the role is removed
or lost on departure, a new purchase at the current price is allowed after
rejoining. Historical orders/entitlements remain as audit records, not a
permanent repurchase ban. Pending, processing and review orders still block
another purchase for the same role. New bot confirmations carry distinct
attempt keys so a later repurchase works on the same message; duplicate clicks
on one confirmation replay the same order without another charge.
Shop lists include current `roleName` from one cached roles lookup per page.
Buyer screens hide product versions, but purchase requests still send them
and stale versions are rejected.
Any order permanently locks its product's role, even after refund.
Roles blocked by the current permission policy, managed roles, above-bot roles
and delegated administrator roles cannot be sold.
Schema 30 adds nullable `xp_products.removed_at`. The saved-product editor's
**상품 제거** action calls `DELETE /api/products/:id` with `{version,key}` and
requires `shop.manage`. Removal atomically disables and hides the product from
both shops, management lists and reorder snapshots, increments its version and
records an idempotent audit entry. Existing orders, purchase snapshots,
entitlements, granted roles and XP remain unchanged; already charged pending
orders still finish normally. Removed products cannot be edited or purchased.
Removal preserves the historical role reservation rather than repurposing it.

Each registered product reserves its role within the guild, including disabled
products. Creation and role changes reject another product's role inside the
same write transaction, while editing a product may retain its own role.
Legacy disabled duplicate-role records are not deleted or rewritten; retaining
their existing role remains editable, but two products cannot be active for it.
`GET /api/roles` includes `productRegistered` on every paginated role, computed
from all guild products rather than only the visible shop page.
Product cards show role names, not IDs or versions. Dashboard drag-and-drop
ordering saves immediately through `POST /api/products/reorder` with the full
guild product ID/version/category snapshot, including disabled products. The transaction
rejects missing, added or stale products before updating anything, normalizes
sort positions independently from zero within each category, increments changed
product versions and records one audit entry.
An idempotency key makes retries safe. Sorting does not change product roles,
prices, purchase snapshots or XP balances. Dropping into another category
changes membership in that same audited/idempotent transaction. Legacy ordering
requests without category IDs retain each product's current category.

#### Owner-only role permission policy

The owner page **상품 권한 차단** manages the guild's versioned `rolepolicy`
settings. `GET /api/owner/role-policy` returns the current setting and a Korean
catalog of every distinct permission bit supported by the installed Discord
library; `PUT /api/settings/rolepolicy` saves `blockedPermissions` with the
expected version and an audit entry. `rolepolicy.manage` cannot be delegated,
and non-owner reads and writes are rejected even with a forged access grant.
The existing 15 blocked permissions remain the default until the owner saves.
An empty list is allowed. Administrator implies every permission: removing
only Administrator still blocks those roles if any other permission is blocked.
Managed roles, the guild role, hierarchy restrictions and dashboard/raffle
administrator exclusions remain independent of this list.

Cached roles retain raw permission bits and are reclassified against the
current saved policy on every read. Product saves, purchase transactions and
pending delivery recheck the current policy, including immediately before
Discord role dispatch. Both shop UIs disable unavailable-role purchases.
Newly blocked undelivered orders follow existing safe refund rules; already
granted roles are not revoked. This section uses the existing settings table
without a schema migration or changes to product/order history.

Schema v7 adds a required product category ID and backfills existing products to
the editable first/default category **열람권**. Shop settings include an editable plain-text
`intro` (up to 4,096 characters) and `categories` (`{id,name}` records). Names
are unique and 1–100 characters, and 1–100 categories may be configured.
Existing category IDs are retained when editing. Empty categories can be deleted;
at least one must remain. The settings transaction checks all nonremoved products,
including disabled products, before deleting categories and rejects occupied ones
with `CATEGORY_NOT_EMPTY`. Removed product rows and purchase snapshots remain untouched.
Settings updates use the existing `shop.manage` permission,
optimistic version checks and audit transaction. Product saves and moves
independently verify category membership inside their write transaction.
`GET /api/shop` includes `intro`, all configured `categories`, and category
IDs/names on products. Its optional `categoryId` filter is guild-scoped and
applied before cursor pagination. New dashboard products default to the highest
existing sort order in the selected category plus one (zero when that category
is empty), including disabled products and later pages. Changing a new product's
category updates this default; existing product editors retain their manually
chosen order. Management cards show product descriptions. The member shop
retains category headings without repeating category names on each product card.
Back up the database before migration; schema-v6 code cannot open a v7 database.
Schema v8 converts legacy global sort numbers to category-local positions once,
preserving each guild/category's relative product order (ties use product IDs).
Only changed products receive new sort numbers, versions and update timestamps;
roles, prices, categories, purchase snapshots, settings and XP records are
preserved. Back up before upgrading; schema-v7 code cannot open a v8 database.
Role delivery is attempted immediately after the charge commits, with bounded
transient retries and explicit review for ambiguous outcomes. There is no
one-second delivery guarantee and no blind refund. Administrators can retry,
confirm or refund review orders with an audit trail.

Slots and wheel default to 94% gross return to player, not a
94% win chance. Validated integer-weight tables, integer-XP PVE payouts, role/channel
restrictions and betting limits are configurable per game. Invalid
or unrepresentable probability/payout configurations are rejected, not silently
clipped. Raffles preview an expiring candidate snapshot, then revalidate
membership and settle unique winners atomically on explicit confirmation.

Slots use one `reels` rule: three independent draws from cherry, lemon and seven.
Each symbol has editable appearance weight, `pairMultiplierMilli` for exactly
two matches in any position, and `multiplierMilli` for three matches. A triple
pays only the triple reward, never both rewards.

| Symbol | Appearance | Exactly two matches | Three matches | Pair multiplier | Triple multiplier |
| --- | --- | --- | --- | --- | --- |
| Cherry | 60% | 43.2% | 21.6% | 0.5 | 1.6 |
| Lemon | 35.36% | 24.2463916032% | 4.4211654656% | 0.96 | 2.1 |
| Seven | 4.64% | 0.6159187968% | 0.0099897344% | 7.76 | 50 |

These defaults have exactly 94% gross RTP. Lower-probability matches always
pay more; seven triples have approximately 0.01% probability (one in 10,010),
paying 50,000 XP
on a 1,000 XP bet. Multipliers include the stake, so common pairs return
only part of it. Default minimum bet is 10 XP and maximum payout is
50,000 XP. New game payouts are rounded half-up to integer XP before
ledger settlement; existing balances and historical receipts are not rounded
or rewritten. Default bets divisible by 50 retain exact 94% RTP after rounding.
For example, a 10 XP bet has rounded RTP of 94.994492416%, not exactly 94%.
The dashboard separately previews actual rounded RTP for other bet amounts.

Legacy slot settings without pair multipliers are interpreted with these
unified defaults on read without rewriting settings rows. Enabled state,
role/channel restrictions and maximum bet remain; a minimum below 10 is
raised to 10 and the payout cap is raised only as needed to accommodate the
new jackpot at the maximum bet. Newly saved custom pair/triple rules remain
unchanged on subsequent reads. Historical round snapshots and idempotent
responses keep their original rules and settlements.
Wheel `items` mode supports 2–25 named Unicode or Discord-emoji items.
Manual probabilities use integer basis points (0.01%), must total 100%, and
may be zero to disable an outcome. Payouts are not automatically rescaled;
calculated RTP above 100% is rejected. Zero-probability items do not affect
the maximum possible payout check.

### Actual two-player games

Odd/even and dice are Discord-only PVP duels, not solo probability-table games.
`/홀짝` privately asks the creator to choose odd/even, then publicly invites one
other member to guess it. `/주사위` invites one other member, then rolls two
independent dice. Both participants escrow the same stake. Self-joining and
competing challengers cannot cause duplicate charges or settlements.
Each member may run only one game across slots, wheel, odd/even, dice and RPS.
Creating or joining a duel checks both persistent matches and in-flight solo
presentations before any debit. Waiting, private selection, draw decisions and
dice presentation all block another game for that member; other members remain
independent. Existing overlapping legacy matches can still finish normally.

Initial dice rolls and **묻고 더블** rerolls show a non-looping 2.94-second GIF
with two fixed square dice faces. Pips cycle through 1-6 at approximately 0.85x
the previous animation speed. Transitions progressively slow from 120 to 320 ms,
then hold the committed creator roll on the left and opponent roll on the right
for the final 590 ms before the result message replaces the GIF.
The artwork uses the persisted round's exact rolls, including ties and restart
recovery; generating or replaying it never consumes game RNG.
Dice draw and completion messages replace the GIF with a compact 256×83 static
PNG: roughly 58px dice faces and high-contrast white 38px digits, about 80% of
the previous result artwork's size.
Dice messages use a single Components V2 container with an embed-like accent.
Results appear in this order: title, participants, dice image, winner or draw
notice, XP changes, remaining balances and fee footer. Draw decisions replace
the XP summary while waiting for a choice, with buttons below the container.
Outcome and label/value details share one Text Display after the image rather
than separate padded components for each field.
Attachments and media-gallery items omit descriptions so Discord does not
show an ALT badge over the dice.
The V2 flag cannot be removed from a message, so waiting, rolling, draw,
completion and cancellation all use V2. Editing legacy dice messages explicitly
clears their old content and embeds. V2 publication nonces have a separate
namespace from legacy messages and retain distinct GIF/result phases.
Result-image retries use persisted rolls, never rerolling or repeating
settlement. Odd/even retains its existing embed presentation.
Dice creation also requires
the channel's Attach Files permission. Finance and RNG commit synchronously
before presentation; delivery never repeats a roll or payout. Pending animation
and its deadline survive restart. Failed uploads are logged and fall back to
the settled result; expired presentation leases cannot permanently block games.
The full configured draw-decision window starts after the rolling presentation,
not at RNG time, so animation and upload latency do not consume decision time.

Default winner fees are 15% for odd/even and 5% for dice, applied to the additional
winnings, not the winner's own stake. With stake `B`, the winner receives
`2B - fee(B)` and the loser receives zero. For example, 100 XP odd/even yields
net +85/-100 XP; 1,000 XP dice yields +950/-1,000 XP. Fees round to the nearest
whole XP before calculating payouts. Balances, fees and payouts are integers.
Draw fees round independently per participant, preserving equal integer refunds.
Completed duels show each participant's remaining spendable whole XP immediately
below the net-XP field. Both balances are captured after settlement and preserved
in the receipt, both historical round snapshots and the audit; later wallet changes
do not rewrite the displayed ending balances. Legacy receipts without balance
metadata explicitly indicate that the historical balance was not recorded.

On a dice tie, both players must choose **묻고 더블** to reroll. The next equal
stake is `min(2B, each participant's escrow plus whole available wallet XP)`.
The configured maximum applies to the initial stake only, not later **묻고 더블** rerolls.
Either choosing **무승부**, or reaching the decision deadline, returns equal
shares after deducting the default 5% of the total pot: each receives 95% of
their stake. Waiting/secret-selection timeouts instead refund the whole stake.
Both deadlines default to five minutes and are configurable from 10 to 3,600
seconds; fees and initial wager limits are also dashboard settings.

Matches, escrow, private choices, consent, deadlines and delivery retries survive
restarts. Final settlement creates one historical round per participant; tied
rerolls do not inflate personal play counts. A duel therefore contributes one
play to each personal record and two participant plays to the server aggregate.
Member departure/reset or game disable cancels and refunds ordinary pending matches.
Other rules retain their creation-time snapshot. Ordinary public bot messages
can be edited after interaction tokens expire, and delivery failures do not undo
settlement.

Schema v10 adds `xp_pvp_matches` and converts saved solo PVP settings while
preserving enabled state, initial wager limits and role/channel restrictions.
Existing financial rounds and receipts are not rewritten. Old solo API requests
cannot create new PVP rounds; exact already-committed retries retain their receipt.
Back up before upgrading, deploy the bot and dashboard together, hard-refresh
cached dashboard assets, and re-register commands to remove the old guess option.
Schema-v9 code cannot open a v10 database.
Schema v11 adds persistent dice presentation fields without changing existing
matches, settings, financial rounds or receipts. Back up before upgrading;
schema-v10 code cannot open a v11 database. Existing active matches also enforce
the new per-member game limit after restart.

### PvE rock paper scissors and private game testing (schema v37)

`/가위바위보` starts a button-driven PvE game. Each choice independently samples
win, loss or draw with probability 1/3 and derives a consistent opponent hand.
The initial maximum wager defaults to 10,000 XP; `winMultiplierMilli` defaults
to 2,000 (2x) and is configurable alongside the initial limit in the dashboard.
The game starts **disabled**, allowing the owner to test privately before release.

The fixed 6% initial fee is deducted from the submitted wager, using existing
whole-XP rounding. A 1,000 XP wager escrows 940 XP after a 60 XP fee: a default
win pays 1,880 XP, a loss pays zero, and **포기** after a draw returns 940 XP.
**묻고 더블** adds up to the current net stake, limited by available whole XP
and safe balance/payout capacity, without another fee. It returns to hand
selection. Like dice, the initial configured limit does not cap later doubles.
With no available XP, play can continue at the existing stake without another
debit. Repeated draws remain one historical game, including all contributions
and the initial fee when calculating net profit.

Choosing/draw decisions expire after five minutes. Cancellation, restart,
shutdown, member reset/departure or pre-settlement rendering/delivery failure
refund all contributions **including the initial fee**, exactly once.
Member reset rules still prevent payment into a replacement account epoch.
Committed wins/losses are final: a later delivery error is logged and never adds
another payout or refund. Persistent reservations protect both refund and maximum
winning-payout capacity while other XP operations continue.

Cards are 720x420 quality-40 WebP attachments, preserving the landscape profile
aspect ratio at 60% of its linear resolution and 36% of its raw pixel volume;
Discord's actual display size remains client-dependent. Each hand
uploads one three-frame animation: a 700-ms comic shout, a 1,500-ms hand reveal,
then a 2,200-ms final frame. At the result boundary, the existing final
content/button edit replaces the animation with a static WebP of its last frame,
so reopening a completed result cannot restart the animation. Discord can still
restart an animated attachment when remounting it during the initial reveal.
Both files are encoded sequentially in one worker from the same raw frames;
there is no extra SVG render or worker, but each reveal uploads one additional
static image. Choosing and post-double cards are static WebP. The badge reads
the initial contest, first double and numbered subsequent doubles.
The avatar is
centered except during hand reveal, which adds the compact fist/V/palm sticker.
VS is visually centered on the diagonal divider at -5 degrees. Win/loss headings
sit in the challenger-side header space without overlapping the avatar or crown;
shared hand and draw prompts keep their central placement.
Winner-only confetti and loser-only rain are static. Poses 4/7 are mirrored.
Numbered character crops come from the supplied nine-panel artwork, with panel
dividers, paper gaps, white fringe and artificial floor shadows removed;
regenerate from the original with
`node scripts/build-rps-art.mjs /path/to/banana.png`.
Guild and global animated avatars use the profile service's existing static
128-pixel PNG download and cache path, without an additional lookup, conversion
or request stage. Card attachments remain WebP.
Avatars and native rendering reuse the profile service's bounded queue. WebP
encoding uses sharp in a fresh child with only the Korean font, one encoder
thread and no sharp cache. Animation-and-still children also use one Node worker
pool thread and at most two glibc allocator arenas. The child exits before its
request resolves, releasing native memory before another command can render.
Ordinary profile PNG rendering
keeps its existing fonts/cache behavior. Frames are capped at three and at
32 MiB of raw pixels per job. Files omit attachment descriptions/ALT.
Settlement commits before revealing the opponent hand, so leaving or resetting
after seeing a losing hand cannot turn a committed loss into a cancellation.

All game commands remain registered when disabled. Nonowners receive an ephemeral
disabled error. The owner can still play, but all replies and game-table buttons
remain ephemeral. Disabled odd/even and dice use a private NPC opponent with
automatic NPC consent to dice doubles; no NPC member/account is created and no
channel-message publisher is called. **Tests use real owner XP and records.**
A test round remains private even if its setting is enabled before it finishes.
Enabled games retain their existing public behavior and access restrictions.

Game settings use keyboard-accessible tabs and preserve edits across switches.
Schema v37 adds RPS escrow and the PvP test-mode marker, preserving existing
game configuration and financial records. Back up the DB, deploy this backend
before the matching dashboard, rebuild standalone dashboard assets and
re-register slash commands. Schema-v36 binaries cannot reopen a v37 database;
do not roll back by replacing a live database with an older backup.

### Lifetime game records

Personal records retain the all-game total at the top and group per-game
statistics into **PVE** (slots, wheel and RPS) and **PVP** (odd/even and dice) in both
Discord and the dashboard. New PVP records use actual two-player settlement;
historical solo odd/even and dice records remain included without rewriting.
Discord renders the all-game total, PVE and PVP as full-width stacked sections,
with horizontal text dividers between them. Both displays show exact total and
per-game play counts from the existing lifetime `roundCount` aggregate, including
zero for unused games. Discord groups each record's four metrics into two
label/value rows: play count with total wagered XP, then net XP with profit rate.

The `/프로필` **상세 게임 전적** button shows the card owner's **lifetime** game
records in a new public message. Any current member can click it; the embed
identifies the owner without pinging them or editing the card. Invalid, bot,
departed or stale targets are rejected without falling back to the caller or
server totals. Reads do not change balances, game history or receipts.
Record presentation remains unchanged:
all-game totals first, then slots, wheel, odd/even and dice separately. Each
section shows play count, total wagered XP, net profit and profit rate. Net profit is gross
payout minus wagered XP; profit rate is `net profit / wagered XP * 100`, or 0%
when no XP has been wagered. This is not RTP or the probability of winning.
Net XP displays round to whole XP, with no signed zero; exact PVP fees remain in
the records and API. Profit rates use at most two decimal places.

`GET /api/games/records` exposes the same read-only aggregate for the authenticated
member without target-member, guild, date or pagination overrides. The dashboard's
**내 기록** displays it above purchase history. `GET /api/admin/summary` includes
`gameRecords` for the entire guild under existing `admin.view` authorization.
Server net profit uses the **players' perspective**, not house revenue.
The dashboard's **운영 요약** shows play count, total wagered XP, net profit and profit rate.
The same summary response includes `averageBalanceXp` and `medianBalanceXp`
for **current active members' XP balances**, alongside their count and total XP.
Zero-XP members are included; departed users and other guilds are excluded.
The median uses the middle sorted balance, or the average of the two middle
balances for an even member count. An empty population returns both as 0.
These distribution metrics use current balances, not lifetime game wagers.
Both are calculated in the same database snapshot as member count and total XP,
without rewriting member balances. The dashboard formats them with its standard
whole-XP display rounding and reports missing backend support
explicitly rather than estimating a median or fabricating zero.

The summary also returns `shopSpentXp`: all guild shop order charges minus
actual credited refunds, divided by 1000 after aggregation. Pending/processing
orders are already charged; forfeited refunds are not credited and remain in
the total. Previous membership generations, XP resets and departed members
remain included, while other guilds are excluded. No orders returns 0.
This reuses the existing read-only order-state aggregation without an extra
query, schema migration or background task. Deploy the backend before the
dashboard, which places **상점에 사용한 경험치** immediately after
**전체 보유 경험치** and removes the **대기 주문** card.

Aggregates read all committed `xp_game_rounds` directly, including legacy modes,
old settings, previous membership generations and departed users in guild totals.
Resetting XP or changing settings does not reset these records. Historical
fractional payouts remain exact in the underlying milli-XP aggregation; reported
XP totals round after aggregation, and net XP/rates derive from those totals. Replayed
idempotent wagers count once; rejected wagers, attendance, gifts, raffles and
offline dummy simulations are not game rounds. No migration or data rewrite
is needed. Deploy the backend and re-register guild commands before using the new
command. When the frontend is published before that backend, affected sections
show an explicit update-required notice while existing profile/order/summary
content remains available.

### Server game statistics

Without a `대상` member, `/통계` includes server game records below the compact
activity summary: all-game totals, followed by PVE (slots/wheel) and PVP
(odd/even/dice). Each record shows play count, total wagered XP, net profit and
profit rate. Records use the same selected period as activity: 1-30 Korean
calendar days including today, defaulting to seven. The first day's midnight is
inclusive and the following day's midnight is exclusive, using stored game-round
timestamps. Only recorded settlements count; pending bets and cancelled,
unplayed matches do not create records.

Server results sum all recorded participants, including departed members, and
exclude other guilds. PVP counts are participant entries, so a settled two-player
match counts twice in server totals. Net profit and ROI use the players'
perspective, not house revenue or expected RTP; fees and historical fractional
payouts retain their existing precision. Empty periods display zero counts,
amounts and rates. The footer states the period, aggregation and ROI basis.

Selecting a `대상` preserves activity-only personal statistics. Profile game details and
existing game-record HTTP responses remain lifetime aggregates; dashboard
administrator permissions are unchanged. These reads do not modify balances or
history, and no schema migration is required. Re-register guild commands after
deployment to update the `/통계` help text.

### Compact Discord summaries

User-facing bot summaries use bold `label: value` entries, grouping short
related entries with a middle dot instead of placing each label above its value.
Profiles use three summary rows, activity statistics two and attendance one.
Ranking lists keep all ten entries and show the caller's rank inline below the
list. Shops, PVE/PVP results and raffles use the same presentation; game records
retain their full-width total/PVE/PVP headings and dividers.

Long product descriptions remain intact. If appending compact metadata would
exceed Discord's 4,096-character description limit, metadata stays in a separate
compact field; original fields are retained if merging would exceed the
1,024-character field limit. Nothing is truncated or hidden to shrink a card.
Raffle eligibility, organizer exclusion, participation and early-draw guidance
remain visible in the footer, and persisted participant counts remain visible
for button-based active, completed and cancelled draws.

Images, attachments, probability tables, controls, mention restrictions,
financial snapshots and settlement/animation timing are unchanged. Dice retain
title, participants, image, outcome, XP changes, remaining balances and fee order.
Administrator log embeds and the web dashboard are outside this layout change.
No database migration, dependency change or slash-command re-registration is
required.

### Discord game presentation

Discord slots use three spin segments, fixing one reel after each segment.
Wheel commands upload one non-looping 432×432 GIF. The 356 px board spans
over 80% of the canvas; the arm and bubbles may cover its rim, but neither
bubble reaches a canvas corner. The GIF uses a 64-colour palette and, after
the first frame, encodes only changed pixels (unchanged pixels are transparent
over the kept previous frame). The wheel stays stationary
during a round: slice angles are proportional to the settled snapshot's item
probabilities. Blank items are split across three to six groups interleaved
with reward items; each item's combined angle still matches its probability.
When there are fewer than three reward items, those are split as well to
separate the blank groups. This changes only the drawing, not odds or payouts.
The whole layout is turned by a deterministic per-round angle derived from a
stored visual seed shared by the preview GIF and settled PNG. Labels are
turned 180° where they would otherwise read upside down. Zero-weight items have
no visible slice but remain in the probability table. A hand and forearm sweep
clockwise around the wheel at a constant speed (80 ms frames, at least four
turns); the **스톱!** bubble pops while the finger is still moving, then it
coasts for about 0.26 s and rests in the settled winning slice. The GIF uses 30
frames and lasts 2.36 s. The pointing gesture is always directed from eleven
o'clock towards five o'clock, with the arm extending towards the upper left.
There is no fixed top pointer. A white comic-style **스톱!** burst bubble with
black lettering and a curved, spiked black outline appears at the bottom right.
Its lower-right spike points towards an off-screen speaker.
The three bubble pop sizes are cached and reused across rounds.
Until the stop bubble pops, a rounded song bubble at one o'clock reads
**띠리디리 띳디~ / 띠리디리 띠띠~** with two music notes and bobs every three
frames. Its tail starts at the bubble's top centre (twelve o'clock) and flicks
towards the upper left. It is drawn over the arm wherever they overlap, its two
poses are cached as overlays, and it never appears in the settled frame.
The final embed replaces the GIF with a same-sized PNG of its last frame.
Settlement starts as soon as the GIF duration elapses, with no extra result
hold.
Slices show their multiplier (`꽝` for zero); exceptionally narrow slices omit
their label rather than enlarging the slice or overlapping adjacent labels.
Slots upload one non-looping, fixed-canvas GIF (224×80 pixels) during animation.
The final embed replaces it with one same-sized PNG of the settled colored cells
and explicitly removes the old GIF attachment. Both uploads use an
`attachment://` image reference so images appear inside the embed only.
Slot results omit the separate final-symbol text field. Slot and wheel results
show net XP change and remaining balance, not the bet and gross payout fields.
The text-only recovery path follows the same compact XP layout.
Settled slot titles use `🎰 슬롯 | 1000xp | ×0.96`: the actual bet and result
multiplier, without match counts, partial-return or jackpot labels. Animation
titles show the bet and spinning status without exposing the result early.
Wheel titles likewise include the settled round's actual bet:
`🎡 돌림판 | 1000xp | 돌리는 중…` during the spin and `🎡 돌림판 | 1000xp`
after settlement. Neither embed lists items. The settled embed shows a single
result using Discord's largest Markdown heading, between theoretical RTP and
the player with no extra blank lines. It shows the selected item's name
between two copies of its emoji, without appending a multiplier or punctuation.
Interrupted embeds and text-only recovery also retain the bet; recovery keeps
the settled item's custom name.

Settled slot results include a persistent **확률·보상표** button. Any current
server member may open it as a **new public message**, without editing the result,
placing another wager or changing XP. It validates the guild-scoped slot round
and reads **current dashboard settings each time the button is clicked**, including
when it belongs to an older result. Already-posted tables are not auto-edited.
The simple four-column PNG table lists symbol, per-cell appearance rate,
two-match reward and three-match reward. Each reward includes its match probability,
such as `0.5배 (43.2%)` for exactly two cherries in any position; triples are
excluded from the two-match probability. Both match probabilities follow the
current configured symbol weights, even when a reward is disabled. Probabilities
and multipliers are rounded to at most two decimal places; the default **5.91%** zero-payout probability is
shown separately above the table. Disabled rewards or positive rewards rounded
down to zero also count toward zero-payout probability at that round's bet.
Additional probability breakdowns, RTP explanations and snapshot footers are omitted.
Wheel results have a **확률표** button that opens a new public text embed with
each current item's emoji, name and appearance probability. It reads current
dashboard settings on every click, including from older results, rather than
the original round's snapshot. Probabilities use item weight divided by total
weight, with up to four decimal places so rare legacy items do not display as
zero. Zero-weight items remain listed at 0%. Configured items named `잭팟`
have their multipliers shown in the small footer as `잭팟: ×N`; without a
jackpot item the table has no footer. The table
does not list other payouts or an RTP breakdown, requires Embed Links but not
Attach Files, and does not change XP.
Any current server member may view it, including while games or the bot are
paused. Existing results are not retroactively given a button.
Animation frames have no table button. Financial settlements
and historical round snapshots remain unchanged.
The table reuses bundled slot symbols and a small raster glyph atlas generated
from Noto Sans KR (SIL OFL 1.1, license included in `src/xp-slot-table-art.js`).
It needs no production fonts, browser, runtime font downloads or new dependencies.
The table shares the original slot illustrations and has no artwork credit link.

The three 750 ms slot spin segments each contain a 450 ms sharp frame and two 150 ms
vertical glyph-only motion-blur frames. Total time until the settled frame is
exactly 2.25 seconds. Reels stop progressively at 0.75, 1.5 and 2.25 seconds; stopped
symbols, colored cells, transparency and the 224×80 canvas never blur or resize.
The final frame has no delay and does not loop. Slot attachment descriptions
are omitted to avoid Discord's ALT/alternative-text badge. Existing messages keep their old
attachment metadata; the change applies to new slot messages.
Discord may show its own low-resolution placeholder on the initial load;
the bot cannot suppress that client UI, including a brief placeholder during
the final PNG replacement. A non-looping GIF can restart when Discord redraws
a message or the user switches windows, so settled results must not retain it.
Existing GIF result messages are not retroactively changed. Slots show custom symbols in small rounded cells:
gray while waiting, green for paid matches and red for unmatched or unpaid
cells. A paid legacy pair has two green cells and one red cell; nonpaying
pairs in `reels` mode stay red. Slot headers have no ordinal cell labels.
The settled wheel list highlights the selected item; stock ordinal labels are
omitted while administrator-customized names are retained. Each new wheel round
still stores four random item IDs using visual RNG, independent of the paid
outcome; the first one is the finger's starting slice and
differs from that user's previous wheel round. The landing point inside the
winning slice and the chosen blank sub-slice vary by the stored visual seed.
The seed is persisted in the round snapshot and receipt, so settlement's
database ID cannot change the animation's layout or landing point. Older
receipts without a visual seed use their round ID. Equal
creation timestamps are resolved by the newer round ID. The settled outcome
may legitimately repeat according to its configured probability. Replays use
the stored path and names without drawing or charging again; older responses
without animation metadata retain their original deterministic presentation.
Stored six-frame paths remain valid and immutable; the GIF uses only their first
item. Wheel and slot images both require Embed Links and Attach Files; without
them the command is rejected before any XP is used. The stationary weighted
wheel is cached (up to eight layouts, keyed by rotation and items) and copied into each animation frame.
Only the arm and final annotation are drawn per frame. This replaces the
former four message edits with one upload.

The slot probability/reward-table embed shows **기대수익률** above its image,
rounded to a whole percent. It uses the theoretical weighted payout rate from
the settings current when the table button is clicked, not the configured target
or a historical player's realized profit rate. The wheel embed shows the same
whole-percent metric between its title and item list in every animation, final
and interrupted state, calculated from the settled round's snapshot item weights
and multipliers. The defaults display 94%. This display-only rounding does not
change wagers, payouts or the dashboard's detailed theoretical/rounded RTP preview.

The outcome and settings
are prepared once, but animation does not change actual XP, level, ledger entries,
game records or financial receipts. The stake and payout headroom are reserved
in memory while other transactions may use only unreserved funds. Animation
uses the immutable prepared result rather than rerolling or rereading settings.
At the reveal boundary, the wager and payout are committed atomically against
the current balance and original membership/reset generation. Nickname jobs wait
until the final response finishes, so level prefixes cannot reveal a result early.
API-only requests settle immediately because they have no animation. Interrupted animation
is logged and explicitly marked on the final result. Reel IDs are retained
in the round snapshot and idempotent request response. Legacy slots use a
separate visual RNG to shuffle six distinct losing patterns and vary paid
pair/triple layouts without consuming financial RNG or changing payouts.
Historical responses without reels use a stable round-ID-derived pattern.
The normal path uploads one animation GIF and one final PNG, not separate
uploads for spinning frames. If animation or attachment acknowledgement fails,
the final PNG is explicitly marked as interrupted.
Acknowledgement validates the returned Discord CDN embed image,
channel and round-specific GIF filename, not the attachment collection:
Discord may return an embedded upload with an empty attachment list.
The final edit uploads only the result PNG with an empty retention list,
so no animation attachment or direct CDN image remains in the result.
Animation failures
log their render, upload, acknowledgement or wait stage without response tokens.
Production slot/wheel GIF encoding yields to the event loop between pixel
frames, palette generation and encoding steps, including small row bands while
drawing a cold wheel background or final highlight, allowing unrelated interactions
to acknowledge while images are generated. Synchronous render entry points remain
available for byte-equivalence tests. Wheel rendering retains three palette
samples plus the current frame instead of thirty full RGBA frames (roughly
3 MiB instead of 21 MiB of frame pixels per animation). No additional renderer
process or network request is created, and animation bytes, timing, outcomes
and settlement boundaries remain unchanged. Aborted animations stop at the next
render step, before an expired presentation can reveal an unsettled wager.
The Discord runtime shares a single heavy-command admission queue across profile
and attendance cards, game commands, game-play components and slot odds images.
One request runs at a time, with at most ten waiting and a 30-second admission
deadline. The slot is
held through rendering, animation and final delivery, not while waiting for the
player's next button press. Admission happens after Discord acknowledgement but
before game execution or XP reservation/debit; overflow, expiry and shutdown do
not start the queued game. Availability and Discord data epochs are checked again
after admission. Text-only records, rankings, moderation, shop actions and PvP
cancellation bypass this queue.
If the game's enabled/disabled setting changes while waiting, the request must
be resubmitted so its public/private test visibility cannot change underneath it.
Existing game decision deadlines are not extended; expired buttons follow the
game's normal cancellation/settlement rules rather than executing a stale action.

After ten seconds in the queue, a request receives one ephemeral waiting notice.
For a deferred new response, the runtime first edits its original response to a
generic processing placeholder so Discord cannot inherit public visibility for
the first follow-up. Component updates never replace the existing game card with
that placeholder. These notices add no polling, rendering or financial writes;
only delayed requests add a follow-up and, for new responses, one placeholder edit.
Final image responses clear the placeholder. In-flight notice delivery completes
before execution or rejection, preventing late edits from replacing the result.
Notice failures are diagnosed without discarding the request. Runtime shutdown
rejects pending requests; guild switching cancels waiters before draining active
work. This bounds concurrent command-driven image work, not total process RSS or
background/API work, and does not change the service memory limit or guarantee
that unrelated leaks or native allocations cannot exhaust memory.
The existing one-second runtime tick records `EVENT_LOOP_DELAY` when a
100-ms-resolution event-loop sample reaches 350 ms, including process RSS.
These bounded diagnostics distinguish observed local stalls from interaction
age and gateway latency; they cannot retroactively identify every delayed event.
Quiz error-response failures are separately recorded and release member locks.
The runtime observes terminal interaction rejections without turning an expired
interaction or failed error reply into an unhandled-rejection process restart.
Missing slot embed/file
permissions are reported before the wager is settled; final text recovery
clears any incomplete frame and preserves the actual settled result.

Game execution is completion-scoped, not a configurable elapsed-time cooldown.
One user can run only one solo PVE game across slots and wheel until its
result response finishes. The shared bot/API guard expires after 10 seconds
if work stalls. Late member lookups cannot settle expired wagers, and late
completion cannot unlock a newer game. Failures release the guard; API-only
rounds finish at settlement/response generation. An expired or stopped presentation
cannot settle an uncommitted prepared result. A restart cancels uncharged,
in-memory preparations and reservations; committed financial receipts remain
durable and replay without another draw or payment. A failed final result edit
retains its committed settlement and uses the existing text recovery path.
Legacy cooldown fields are removed from settings reads without rewriting
saved rows; new settings writes no longer accept that retired field.

Rendering uses the pure-JavaScript `pngjs` and `gifenc` dependencies in development and
the minimal production runtime; no fonts, browser, rendering service or
runtime image downloads are needed.

### Original slot artwork

The cherry, lemon and seven symbols are original geometric illustrations in
`src/xp-slot-art.js`, not third-party emoji images. Their transparent 72×72 PNGs
are generated deterministically once at module load and reused by spinning GIFs,
settled PNGs and probability tables. The seven is drawn as geometry, not with
a system font. No external icon files or image services are required.

New slot messages and probability tables contain no source-credit text, links,
attachment descriptions or attribution footers. Existing Discord messages are
not retroactively edited. Wagering, payouts, symbol IDs, canvas sizes, match
colors and motion blur are unchanged. Slots use the three-step, 2.25-second
animation timeline described above. The separate probability-table font atlas retains
its bundled SIL OFL license.

### Managed embed emoji resolution

The embed-permission-gated `/api/embeds/metadata` endpoint supplies role names,
colors and available guild and application-owned emojis, with a `source` of
`guild` or `application`. Emoji reads share a bounded one-minute
cache and are invalidated on guild emoji changes and application upload attempts; role authorization caching
retains its existing five-second lifetime. Neither typing nor preview rendering
calls Discord. Template saves and queued message deliveries resolve `:name:`
aliases and infer animated `<a:name:ID>` syntax from that combined metadata. Stored
templates retain their original text. Code, URLs and unknown aliases stay literal;
ambiguous names and post-expansion Discord limits fail explicitly.
Metadata failures before an initial send do not become uncertain sends, and no
message is posted until resolution and validation succeed. Mentions remain disabled.
`POST /api/embeds/emojis` requires the same `embeds.manage` permission and accepts
`{key,name,image}`. The image is a canonical base64 data URI for PNG, JPEG, GIF
or WebP, capped at 256 KiB decoded; server validation checks file signatures,
name syntax (ASCII letters/digits/underscores, 2–32 characters), unknown fields
and application-name collisions before posting to Discord. Only this exact POST
route has a 352 KiB JSON cap in both API and edge Worker; existing caps elsewhere
are unchanged. Uploads are serialized, use the existing request-receipt table,
and record only emoji metadata in the audit log. Neither raw image bytes nor the
bot token are returned or persisted. An uncertain request retains a durable
pending receipt rather than retrying the external side effect; definite Discord
rejections are reported separately and may be retried. The browser refreshes
its local picker immediately after a successful upload. No extra polling,
image rendering, schema or dependency migration is needed.
Deploy the bot and API Worker before the dashboard for the larger upload cap.

### Compatible game deployment

For this cooldown-removal release, publish the dashboard first: its editor
omits the retired field and remains compatible with the previous backend's
partial settings merge. Reload older open editors after deployment.
For new `reels`/`items` capabilities, deploy the backend before the dashboard.
The unified pair/triple slot release also requires backend-first deployment.
Once pair multipliers are enabled, a triple-only reader is not a compatible
rollback: retain matching settings interpretation and round snapshot code.
Once `reels`/`items` settings have
been saved, older game readers are not a safe source-only rollback target.
Keep compatible code and configuration without restoring an old XP database
over resumed activity.

Level nickname prefixes are disabled by default and require an explicit opt-in
in dashboard settings. When enabled, the one-second durable worker updates
prefixes on both level increases and decreases, including spending.
The privately configured `XP_OWNER_ID` is always excluded before nickname jobs
are queued or executed, including manual/full sweeps, role changes and name
restoration. Legacy owner jobs in pending, processing or review states are
cancelled without another member lookup, rename attempt or retry. Historical
diagnostic records remain intact. Owner XP and automatic level-role grants are
unaffected; manual sync counts exclude the owner.
The default template is `[lv.{레벨}]`; template and
excluded roles are configurable. Leading prefixes matching the current template,
the default level template (case-insensitive), or the last applied prefix are
replaced rather than incorporated into the base name, including repeated
prefixes left by manual/offline edits or previously duplicated saved bases.
Prefix-like text inside a name is preserved, as are names while the feature is
disabled. Disabling restores the edited, prefix-free base after a managed rename.
Original names are otherwise preserved, and disabling
or excluding restores only a bot-applied nickname. Full-server synchronization
queues 50 members per batch and automatically continues a persisted sweep;
clients must not loop over the sync endpoint. Manual synchronization is available
only in the dashboard, not through Discord commands or old continuation buttons.
Saving nickname settings still schedules a full sweep automatically. The settings
page links to an authenticated JSON log viewer for `GET /api/jobs` rather than
showing individual jobs inline. Role and nickname jobs have
leases, stale-worker fencing, bounded retries and visible review states.
Jobs caused by a level change wait 20 seconds so rapid changes (for example
consecutive games) collapse into one nickname and one role update. Completed
and cancelled jobs, idempotency records and message receipts older than 30 days
are pruned in bounded minute batches (`HISTORY_RETENTION_MS`); job counts cover
that window. See the history policy below for ledger, game and audit retention.

### Compacted history (schema v16)

- Keep game rounds, activity details, financial ledger entries, interaction
  requests and replay receipts for the last 30 rolling days. Sweep at most
  500 rows per domain per minute, atomically writing summaries before deletion.
  Ledger candidate discovery explicitly uses the existing age index:
  SQLite can otherwise favor the member index for `DISTINCT` and read every live
  ledger row even when none have expired. This avoids minute-boundary disk stalls
  without adding indexes, relaxing durability or changing retention/balances.
- Preserve older game totals and activity in Korean-calendar monthly summaries.
  `/프로필`, `/통계 전체:true` and dashboard lifetime totals combine summaries
  with current details. Existing 1–30-day statistics remain detail-based;
  `기간` and `전체:true` cannot be combined.
- Compact contiguous ledger prefixes into per-member balance/count checkpoints
  and monthly kind/count/delta totals. Restore verification validates the
  checkpoint, monthly totals and every remaining ledger balance.
- Attendance keeps lifetime counts, best/current streaks and monthly counts.
  Archive up to 50 attendance rows per minute; retain the current calendar month
  and boundary days so the current attendance card remains complete.
- Preserve current XP, ranks, membership, configuration, entitlement/order state
  and unfinished work. Old unresolved financial work pins its member's ledger.
  Keep one global ID anchor in each ledger/game/audit table to prevent SQLite ID
  reuse; this is a bounded technical exception, not an indefinite detail archive.
- Reject requests at the 30-day boundary instead of replaying them as new.
  Browser keys contain their issue timestamp, Discord keys use snowflakes and
  casino confirmations use the stored quote issue time. Existing legacy keys
  have a 30-day rollout grace; saved expired browser requests require explicit
  dismissal and never send another mutation.
- Deleted SQLite pages are reused; file size does not immediately shrink.
  No automatic full `VACUUM` or large unbounded deletion runs on the bot thread.
  Startup builds new indexes once; summaries preserve lifetime history and may
  still grow slowly over time. Audit originals retain 180 days, with 30/180-day
  dashboard search options and separate archived counts.
- Deploy backend before frontend and register the updated `/통계` option.
  Keep only the three most recent verified release snapshots; daily backup
  rotation and independent historic/manual/reset backups remain separate.
  Release verification invokes `scripts/prune-xp-releases.mjs`; partial or
  unverified releases are retained with an explicit warning for manual review.

#### Level-range roles

The dashboard's **레벨 역할** page (`#/admin/levelroles`) requires
`levelroles.manage`, independently of nickname management. The owner can delegate
this permission through the existing access settings. Defaults are disabled with
no rules. Configure up to 100 distinct roles, each with a starting level and an
optional removal level:

```json
{
  "enabled": true,
  "rules": [
    { "roleId": "123456789012345678", "fromLevel": 0, "removeLevel": 10 },
    { "roleId": "234567890123456789", "fromLevel": 20, "removeLevel": null }
  ]
}
```

The first role is present at levels 0–9 and removed on reaching level 10.
An empty removal field is stored as `null`, so the second role has no upper
limit. Falling below a starting level removes its role; falling back into a
range grants it again. Multiple matching roles apply together. Levels use the
current XP balance and level formula, not lifetime earned XP, so earning,
spending, gifts, games, adjustments, resets and formula changes all reconcile
the roles. Joins and member role updates also trigger reconciliation.

Saving automatically starts a durable, 50-member-per-batch sweep over existing
active members. Disabling the feature or deleting a rule removes the affected
role, including roles previously assigned manually; use dedicated roles for this
feature. Retired-role cleanup survives subsequent saves, retries and restarts.
Once disabled cleanup completes, future member updates no longer manage that
role. Permanent shop roles and delegated/raffle administrator roles cannot also
be level roles, including while retired-role cleanup is outstanding. Roles must
be safe, below the bot's highest role and not Discord-managed.

Role jobs use their own queue kind, current settings/balance checks, membership
and reset fencing, bounded retries and review status. One role mutation per
claim keeps processing bounded. Active game presentations defer role changes
until the result is revealed. Operational bot pauses preserve pending work;
the nickname-only environment pause does not pause level roles. The page shows
sync/review counts and offers a confirmed full retry after correcting permissions
or role order. Its authenticated endpoints are `GET /api/levelroles/jobs` and
`POST /api/levelroles/sync` (empty JSON object).

Schema v12 atomically extends `xp_jobs` with the `levelrole` kind and
`role_ids_json`, and adds `xp_level_role_sweeps`. Existing jobs and all financial
rows are preserved. Back up before upgrading: schema-v11 code cannot open v12.
Deploy the backend before the corresponding dashboard. The offline experience
migration's strict reset inventory includes level-role sweeps as operational
personal state; it still rejects unknown tables.

For an operational pause without changing any current nicknames, set
`XP_NICKNAME_PAUSED=true` in the private bot environment and restart the bot.
This freezes nickname job processing and automatic sweep advancement, including
name restoration; XP tracking, commands and role delivery remain available.
Pending jobs are preserved. Set it back to `false` and restart to resume.
Unlike this pause, disabling nicknames in dashboard settings restores names.

#### Forum reaction rewards (schema v14)

Dashboard **활동 보상 > 포럼 반응** selects forum/media channels and ascending
reaction tiers, each granting experience and/or a role. Only image or video posts created
after the forum (or the feature) was enabled qualify. The highest single-emoji
reaction count excludes the author and bots. Each tier is granted once per post
and never revoked when reactions decrease. Deleting the post or all of its images and videos
revokes that post's rewards permanently, recovering experience only down to 0;
the shortfall is logged and mentions the configured admin roles. Roles follow
`xp_forum_rewards` through the durable level-role job and stay while another
unrevoked post still earns them; each forum chooses whether to keep every tier
role or only the highest. Reward roles cannot be reused by level roles, shop
products or administrator roles. Grant/revoke logs use the `forum` log channel.
Post notices use the durable log queue (kind `forumNotice`) even without a
configured log channel. Each new tier displays the author mention and lists its
required reaction count and reward. A revoke notice lists the total experience
actually recovered and any roles no longer earned, omitting roles that stay
earned from other posts. Reward roles use actual role tags. Award notices allow
only the author's user mention with `allowed_mentions.parse=[]` and
`allowed_mentions.users=[authorId]`; role holders receive no role mention
notification. Actual author notifications depend on their Discord settings.
Revoke notices disable all user/role mention notifications and suppress
push/desktop notifications with `SUPPRESS_NOTIFICATIONS`; channel unread
indicators can still appear. Admin shortfall mentions in grant/revoke
logs keep their existing behavior. Existing posted notices are not rewritten.
Notices require the bot's
Send Messages in Threads permission and cannot appear in deleted or locked
posts.
Processing pauses (without revoking) whenever the application lacks the
Message Content intent flag. Gateway events need `GuildMessageReactions`.
Reaction changes are batched per post and checked about 5 minutes after the
first change; posts that already earned every tier ignore reaction changes.
Edits and deletions are checked within seconds, and rewarded posts are
rechecked every 6 hours to catch missed deletions.
Image/video attachments (including MOV, MP4 and WebM) and image, GIF or video
embeds qualify without downloading media. Rewards stay while at least one image
or video remains. Previously unrewarded video posts created after activation
can qualify on their next reaction or edit event; no historical scan is run.

#### Auto replies

A message whose whole trimmed content is `엄`, or only the custom emoji
`:2_ryn_z5:` (static or animated), gets the reply `준` without pinging the
author. Each channel replies at most once every 5 seconds, matching happens in
memory without database reads, and replies stop while the bot is paused.
Channels where the bot cannot send messages are skipped.

### Discord Setup

Create a **new** Discord application. Enable **Server Members Intent** in its
Bot settings. Also enable **Message Content Intent**: the Gateway requests it for
auto replies, and Discord hides forum attachments over REST without it; the bot
fails to log in if it is disabled. Presence intent is not needed. Leave
**Interactions Endpoint URL empty** for this application: commands are received
through the Gateway. Invite it with `bot` and `applications.commands` scopes;
include both scopes in **Installation > Guild Install > Default Install
Settings** as well. An `applications.commands`-only installation does not add
the bot member to the server.
`View Channels` is required for the message channels being tracked. Grant
`Manage Roles` for shop delivery and `Manage Nicknames` for level prefixes.
Place the bot above the roles it sells and members it renames. Discord
prevents renaming the guild owner or members above the bot. The configured
owner is excluded automatically; other unmanageable members remain visible
review/exclusion cases rather than repeated invisible failures.
Administrator and permission to connect to voice channels are not required.

Set `XP_DISCORD_TOKEN`, `XP_APPLICATION_ID`, `XP_GUILD_ID` and `XP_OWNER_ID` in a
private `.env` file for local use. The legacy `XP_EXCLUDED_CHANNEL_IDS` variable
is no longer used: all voice channels, including AFK, earn rewards.
For local development, set `XP_DATABASE_PATH=storage/xp.sqlite`. Never send the
token through chat or commit it. Commands are guild-scoped and replace only
the command list for the specified XP application and guild.

Configure test and production guild IDs privately. `XP_GUILD_ID` is the initial
guild only. Once the owner
changes the server in **Owner > Target server**, schema v6 stores the selected
guild and revision in `xp_runtime`, which takes precedence over the environment
on future starts and `xp:register`. The private environment file is never edited.

Only the fixed owner can use `GET /api/owner/guild`, `POST
/api/owner/guild/preview` and `POST /api/owner/guild`. Both bot and owner must be
members of the destination. The confirmation shows the destination name/ID,
member count and the number of active raffles to cancel. Destination commands
are prepared first; old API requests, interactions and workers then drain.
Raffle cancellation/refunds, selection, audit and auth revocation commit in one
transaction. Reset-forfeited experience is not restored.

The switch response finishes before the runtime is closed and rebuilt in the
same process. Tracking, OAuth membership, API authorization, workers and command
handling all bind to the saved guild. All users must log in again. Cross-server
drafts, pending requests and role/name caches are cleared, not replayed. A durable
cleanup queue removes old guild commands and publishes cancellation notices,
retrying Discord failures after restart. Failures are logged without exposing
credentials. An inactive guild's queued orders/nickname jobs remain paused.

Guild-scoped XP, attendance, products and settings stay separate and are never
copied or reset by switching. Existing destination settings remain in force;
unconfigured guilds default to nickname prefixes OFF. Existing old-guild
nicknames are not changed during a switch. Check destination nickname settings
before confirming; `XP_NICKNAME_PAUSED` still applies globally.
For manual recovery while the process is stopped, back up the DB and remove the
singleton `xp_runtime` row to return to the environment-selected guild. Do not
restore an older database over live activity or downgrade v6 with older code.

```sh
npm run xp:check
npm run xp:register
npm run xp:start
```

Commands: `/프로필 [대상] [목표레벨] [기간]`, `/순위`, `/통계 [기간] [대상]`, `/출석`,
`/대시보드`, `/상점`, `/내구매`, `/경험치선물`, `/경험치추가`, `/경험치제거`,
`/경험치추첨`, `/슬롯`, `/돌림판`, `/홀짝`,
`/주사위`. Administrative commands require their current application
capabilities. Stats accepts 1-30 Korean calendar days including today; its
default is 7 days for the server. `/상점` opens an ephemeral message visible only
to the invoking user, not a direct message. Product selection, pagination,
purchase confirmation/cancellation, purchase results and refresh update that
same message rather than creating new responses. Shop failures also stay private.
Clicking a legacy public shop opens a private continuation instead of updating
the public message; another user's shop is never updated. Other commands retain
their existing response visibility.

`/프로필` replaces `/랭크`, `/레벨` and `/게임전적`; re-register guild commands
after deployment. It displays a public **Recording...** PNG with the subtitle
**오늘의 일탈, 경험치로 기록 중**, the selected member's server nickname, avatar, gender,
owned hidden roles, level progress, current XP, rank and total gifted XP, lifetime activity,
period activity with separate message/voice ranks, and game totals.
Optional `대상` defaults to the invoking member and accepts other current human
guild members without administrator permissions. Identity, avatar, level tips,
all metrics and the detailed-game button use that selected member.
Its optional `목표레벨` defaults to the next level. `기간` defaults to 7 and
accepts 1–30 Korean calendar days including today; period ties share rank and
only active members participate. Lifetime games combine monthly summaries and
remaining details; lifetime activity uses the preserved member counters.
Omitting `기간` keeps lifetime game totals, even though activity defaults to 7
days. Explicitly choosing 1–30 days (including 7) instead shows **최근 N일 게임
전적**, filtered at Korean calendar-day boundaries using retained details only.
An empty game period shows zero totals, never lifetime fallback.

Gender is female for role `1448361611021520948`, male for
`1448361509288935465`, and **미확인** when neither or both are present. Hidden
roles lie strictly between roles `1448385255378522276` and
`1522143653286641754` in current Discord role order, excluding the tier dividers.
The highest owned hidden role supplies the displayed representative name and
its PNG icon or Unicode icon beside its name. Its live position below a divider
selects **Common**, **Uncommon**, **Rare**, **Epic** or **Legendary**:
`1581952275017113681`, `1581951669762265118`, `1581951635582615657`,
`1581951597246685274`, `1581953310045249697`, respectively.
No hidden role uses Common. Only role `1448364184684200097` overrides the visual
tier to **God**, without replacing the representative hidden role.
Missing boundary/divider roles or invalid divider order produce an explicit
administrator-contact error. Each tier keeps its approved frame, crest,
ornaments and decoration colors; Common is deliberately restrained. The
representative hidden role's nonzero Discord color supplies the body text,
panel and XP-bar theme. Missing or unset role colors retain the tier palette.
Role colors never change tier geometry, typography or effects, and static
frame caches distinguish color themes. Legendary has one
diagonal light source and God two; lower tiers have none. Tier names use
Cinzel Bold at 22px beside the compact header crest. The 26px Recording title
and crest are inset from ornate corners, with extra header and footer clearance.
Light sources move with
the crest and lower frame ornament in the landscape layout. Palette text retains at least 4.5:1
contrast against dark panels and role chips.
Profile numbers show at most two decimal places; XP remains integral. Voice
activity is shown in whole hours and minutes.
The compact gender badge shows only **여자**, **남자** or **미확인**, at 19px
with readable padding below the representative role, aligned with the nickname
and separated from the enlarged avatar and hidden-role list.
Its width follows the label; male uses muted blue, female muted pink and unknown
neutral gray. Section headings have no numeric prefixes. The panel below level
progress keeps **선물한 경험치** on the left and **서버 순위** on the right in the
same panel. Each half displays its label on the left and its value on the right,
on one line, shrinking long values to fit without increasing the card height.
Gifted XP uses a 23px base font size beside its label.
Gift totals sum all sent XP before fee deduction, independently of
the activity/game period. The card uses uppercase **XP**, including **사용한 XP**
instead of the former funds label, except for gift totals' lowercase **xp**.
The footer shows
the request checkpoint's date and 24-hour time as **YYYY-MM-DD HH:mm KST**.

The two buttons send **new public messages**, never update the card:
**상세 게임 전적** shows the card owner's current lifetime records or the
explicitly selected game period,
**선물 상세 기록** groups sent XP by recipient in a two-column embed (clickable
mentions and XP before fee deduction), followed by a divider and **총 경험치**
across all pages.
Recipients sort by descending sent XP, then user ID; ten recipients appear per
page, with previous/next buttons updating that same detail message, not creating
another message or changing the profile card. Already-posted legacy gift detail
buttons also update in place. Pagination failures are shown privately to the
clicking member without overwriting the shared embed. Mentions do not
notify anyone. Discord controls inline-column layout, especially on mobile;
embeds cannot guarantee CSS `space-between`.
New cards do not include a **서버 통계** button; `/통계` remains available.
Other current members can use these read-only buttons.
Guild, current membership and component inputs are checked on every click.
Existing cards' **서버 순위** and **서버 통계** buttons continue to work.

Schema 19 backfills recipient totals from retained structured gift audit records.
Already deleted recipient history cannot be reconstructed; the detail footer
states this pre-introduction limitation. New gifts update one indexed total per
sender/recipient pair in the same transaction as both ledger legs, audit and
receipt, so retries and failed gifts never inflate totals. History compaction
does not delete these aggregates; the explicit full experience reset does.
Profile reads add two local queries over one sender's aggregates, without Discord
API calls; each new gift adds one indexed SQLite upsert, not an extra history scan.

Calculations use the guild's configured level formula and stored milli-XP, not
the default formula or rounded profile XP. The gauge starts at the current
level's XP threshold and ends at the target threshold. Already reached goals
(including level zero) show completion, a full gauge and zero remaining XP.
Incomplete goals never show a full gauge or round up to 100%. Invalid goals and
thresholds outside the safe milli-XP balance range return a localized error;
the query itself does not change balances, attendance, receipts or history.
Cards never set attachment descriptions/ALT. Rendering runs synchronously and
serially inside one isolated child process, leaving the bot event loop responsive.
It retains all bundled fonts and lossless PNG output. Cards render at
1200×700 pixels for a 600×350 target landscape preview: identity and hidden roles
share the top row in equal-width columns, activity and game totals sit side by side, and configured
tips appear across the bottom. Long nicknames, larger role lists and long
tips reflow only inside their own regions without dropping entries or changing
the aspect ratio; unusually dense content therefore uses smaller text. Nicknames
and representative roles fit independently. The hidden-role list uses full,
wrapping between complete names in each role's own contrast-adjusted color
instead of scaling a fixed-column group. A name never splits across lines;
an individually over-wide name alone gets a smaller font. Rows fill from the
left with a fixed inter-role gap, never stretching gaps to fill the row. Representative
role names also remain on one line. The compact XP panel gives the identity/role
row more height, with balanced top/bottom clearance around the gender badge and
role list. The avatar has equal clearance above and below.
With at most four outstanding jobs, excess requests
receive a localized busy response. Allocation limits use both actual root image
dimensions. The process is recycled after 8 MiB of cumulative rendered pixels
and after 60 seconds idle, bounding native allocations outside the JS heap.
Current role metadata is read from the Gateway cache without REST; membership
uses the existing five-second cache with Gateway invalidation. The avatar uses
the member's guild avatar, falling back to their user/default avatar. The photo
is displayed at 112×112 pixels beside the identity text, without overlapping
the name, gender badge or level panel.
Immutable icon and avatar
downloads are shared, limited to four in flight and 128 KiB each. Custom avatars
and icons are limited to 128×128 pixels; Discord's six fixed default avatars
allow their native 256×256 size.
the shared image cache holds at most 64 entries/1 MiB, with 24-hour success and 30-second
logged-failure expiry. Failed downloads are logged and render a role name or avatar placeholder.
Static frames retain at most 32 variants/2 MiB. Glows and diagonal lights use
bundled original lossless PNG sprites, not per-request Gaussian filters or
large rotated gradient surfaces. Frame middle strips stretch only along their
uniform axis, preserving sharp vector borders and card resolution at any height.
Converting transparent effects to sprites introduces only small 8-bit alpha
compositing differences (sample comparison at least 61 dB PSNR), not a change
to avatar/text resolution. Final PNGs retain at most 16 entries/
6 MiB for 30 seconds; every request recomputes its data and SVG fingerprint, so
balance, role, avatar, nickname, activity, goal, period and tip changes miss the cache.
The displayed timestamp is minute-granular: identical cards share the existing
30-second cache within a minute, and the minute boundary refreshes the timestamp.
Rendering uses `@resvg/resvg-js` and bundled SIL OFL Noto Sans KR (static weight
500), Noto Sans Math, Noto Sans Symbols, Noto Sans Symbols 2, Noto Emoji and
JetBrains Mono (bold) and Cinzel Bold fonts;
mathematical styled letters and symbols use the bundled fallback fonts.
Additional Noto Sans, Tibetan, Egyptian Hieroglyphs, Sinhala, Arabic, Vai and Canadian
Aboriginal fonts cover decorative role-name characters such as `༞`, `𓂃`, `ෆ`
and `ᐟ` without changing role names. Noto Sans Vai also covers `ꔛ`; the
91,692-byte font is bundled from the official Noto Fonts repository, retaining
styled mathematical letters and other existing fallbacks. These Noto fonts share the bundled
`assets/profile/OFL-Symbols1.txt` license. Cinzel uses `OFL-Cinzel.txt`.
New fonts are loaded only in the
isolated renderer; final-image caching and process recycling remain unchanged.
No browser, system fonts or runtime font download is
needed. Installers and release archives must include `assets/profile/`.
Text wrapping uses a compact Unicode advance-width table from those same fonts,
including mathematical styled letters, punctuation and spaces, rather than a
fixed Latin/non-Latin width estimate. The table follows the rendered fallback
order, is loaded once, and never requires font parsing in the bot process or
extra per-request rendering/API calls. Regenerate it with
`node scripts/build-profile-text-metrics.mjs` after changing the bundled body
fonts or their fallback order.

The card preserves the 12:7 landscape aspect ratio. The 600×350 target is not a
universal Discord limit: the client, message type and available column width
still control the exact preview dimensions. Clicking the attached image opens
the full-resolution card; no embed sizing or attachment descriptions are used.

The profile's bottom panel shows the dashboard-configured personalized tips for the current
Korean calendar day (UTC+9), not the last 24 hours or the selected profile period.
Emoji, wording and explicit line breaks are preserved from the editable templates;
only width-based wrapping is added for the image. Every matching tip appears in this
fixed order: casino when at least 10 settled game
participations are recorded today; voice when connected time is at most one hour;
chat when at most 50 messages are recorded. Exactly 10 games, one hour and 50
messages qualify. Only when none match does the steady-activity tip appear,
including a general reminder not to forget daily attendance. The existing
command checkpoint includes current connected voice time before evaluating tips.
The voice-tip template can include `{감소율}`, which is replaced with the actual
self-mute/self-deafen reduction, including 0. Server mute/deafen flags do not
change this value. The rendered message follows the single editable template;
no separate warning is appended or automatically removed.

Administrators with `activity.manage` can edit these thresholds and all four
tip messages on the dashboard's Activity XP page. Only the voice message supports
the `{감소율}` placeholder. Criteria remain fixed to today and the display order
stays unchanged.
Casino thresholds accept 1–10,000 plays, voice thresholds 0–1,440 whole minutes,
and chat thresholds 0–1,000,000 messages. Each message accepts 1–300 characters;
the combined footer remains below Discord's 2,048-character limit. Legacy settings
inherit the defaults without a database rewrite. Tip-only edits do not settle
voice sessions or recalculate balances.

Tip reads do not call Discord APIs or run background analysis. Activity uses
the existing per-member daily rows; the casino query uses the existing covering
game index, four explicit game ranges and a limit matching the configured casino
threshold (10 by default), rather than aggregating lifetime history. Game counts
follow the existing participant-record convention,
including settled PVP and historical solo games. Pending bets and cancelled,
unplayed matches do not contribute. No core XP schema migration or command
re-registration is needed for this tip/voice-policy change.

`/대시보드` is available to ordinary members and displays a native URL button
opening the dashboard. Shop menus and purchase results also include a native
URL button opening the dashboard's `#/shop` page; clicking these buttons opens
the browser without creating another Discord interaction. Both use the same
validated `XP_DASHBOARD_URL` as dashboard login, defaulting to the production
AEM dashboard when unset. Website login and page permissions still apply.

`/경험치추가` and `/경험치제거` include `(Admin)` in their
descriptions; authorization still uses the configured application capabilities,
not Discord's Administrator permission. Adjustment commands require a target
and experience amount but accept an optional reason. If omitted, the audit
record explicitly uses `사유 미입력`; supplied reasons retain their existing
validation. Dashboard adjustment reasons remain required. `/경험치추첨` is not
admin-only; only disabling the initiator's experience deduction requires raffle
administrator access.
Adjustment confirmations render as
`### <@USER_ID>님의 경험치를 추가했습니다. 100 xp · 사유: 보상`
(or `제거했습니다.`), with mention notifications allowlisted only for the target.
Mentions included in a supplied reason cannot notify other users or roles.

Purchase review (delivery retry, completion and experience return) remains
available through the dashboard only; `/내구매` still shows members their own
purchase history.

Command names, descriptions, options and visible responses are Korean for every
client locale, with the requested `(Admin)` marker on restricted command
descriptions. Display text is maintained in `src/xp-locale-ko.js`; identifiers,
operational logs and test descriptions remain English. New Off Record bot and
dashboard features must follow the language rules in [AGENTS.md](AGENTS.md).
Run `npm run xp:register` after deployment to replace guild commands with the
current Korean command list for this application, removing retired commands
such as `/구매관리`.

### Configurable Discord logs

The dashboard's server-operation **로그 설정** page (`#/admin/logs`) assigns
one optional text/announcement channel to each log type. The types include
role purchases (completed or refunded), timed raffles (result or cancellation),
experience gifts and administrator experience adjustments (add/remove/set).
Forum rewards, quiz/Santa completions and rewards, personal-role shop purchases,
and personal-role management have separate destinations.
Personal-role purchase logs cover completed or refunded promotion, recipient
quota, dedicated-channel and shared-role creation purchases. Management logs
cover role names/colors/icons, shared-role grants/revocations and welcome-message
settings. They reuse successful audit events and the existing durable delivery
queue; failed, rolled-back and replayed purchases do not create success logs.
Icons are described by their change status, never by image data.
Role-wide adjustments emit one summary rather than one message per member.
Start, join, pending, review and rejected requests do not produce these logs.
Existing dashboard audit history remains unchanged.

New Discord log embeds use compact `label: value` rows, with up to two short
items per row. Purchase logs are green, raffle logs purple, gifts blue and
administrator adjustments yellow. Titles include distinct purchase, refund,
raffle-result, cancellation, gift and adjustment icons. Multiline details keep
their line breaks, and oversized descriptions use the shared Discord-safe
field fallback. Timestamps, identifiers and disabled mentions are preserved.
Previously sent messages and already queued payloads are not rewritten.

New logs include an original-message link when an existing public Discord
response is available. Ephemeral replies (including shop confirmations) are
never linked. If the response ID is known but channel information is missing,
the log shows the message ID instead. Gift and adjustment logs wait for the
existing final reply, without an extra Discord API request. An interrupted
process releases this bounded wait after 30 seconds; logs still deliver even
when no source message can be recovered. Existing public timed-raffle
announcements are linked directly, including results settled by the worker.
Financial details, original log channels, retry backoff and event idempotency
remain unchanged; previously delivered log messages are not edited.

`logs.manage` is delegatable by the owner. `GET /api/channels` returns the current
guild's text/announcement channels in category/channel order, including an
explicit `sendable` flag. Threads, forums, voice channels and other guilds are
not valid targets. A fresh permission check is required when saving or sending:
the bot needs View Channel, Send Messages and Embed Links. Several log types
may share one channel. All destinations default to `null` (off); no historical
events are replayed when a channel is enabled.

Schema v9 adds `xp_log_deliveries` without modifying existing tables or balances.
Events are queued in the same transaction as their final economy result.
The Gateway worker sends Korean embeds with mentions disabled and retries failed
delivery with exponential backoff, capped at five minutes. Pending logs survive
restart and keep the channel selected at event time even after configuration
changes. `GET /api/logs` exposes per-type pending and failed/retrying counts to
log administrators. Previous-guild cleanup also drains queued cancellation logs.
Changing or deleting channels never repeats a purchase, gift or XP adjustment.
Stable event keys prevent duplicate queue entries and Discord nonces suppress
short-window retry duplicates; delivery remains at-least-once if Discord accepts
a message but the process loses its response outside the nonce window.
Back up compatible sources and the database before upgrading; do not downgrade
the new database with schema-v8 sources.

### Dashboard API and Discord Login

The optional dashboard API shares the Gateway process and SQLite store. It is
disabled by default and binds only to `127.0.0.1` or `::1`. Do not expose its
port through the Oracle firewall. The shared dashboard app is served as
allowlisted static assets by the `dashboard` Worker at the official public URL
`https://dashboard.off-record-bot.workers.dev/`. The `/대시보드` command and
web-shop buttons use this canonical URL through `XP_DASHBOARD_URL`.
The retired `off-record-bot` Worker has `workers_dev=false` and previews disabled;
its HTTP/HTTPS hostname no longer serves the app and is not a login/CORS origin.
The Worker resource is retained, not deleted, and the app also rejects its host.
The same frontend can be published
as an AEM `index` page at `/`. The removed `/dashboard` path returns 404 on the
Worker and must not remain in the login return allowlist. The
dedicated `off-record-xp-api` Worker provides a fixed `workers.dev` HTTPS origin;
a VPC Service connects it to Oracle through a private named Cloudflare Tunnel.

Configure these values privately in `/etc/off-record-xp.env`:

| Variable | Purpose |
| --- | --- |
| `XP_API_ENABLED=true` | Enable the local listener |
| `XP_API_ORIGIN` | Your fixed public HTTPS API origin, with no path |
| `XP_OWNER_ID` | Required private Discord owner ID; no source-code fallback |
| `XP_DASHBOARD_URL` | Exact canonical published root app URL, including its trailing `/` |
| `XP_DASHBOARD_ALLOWED_URLS` | Optional exact comma-separated login return URLs; defaults to `XP_DASHBOARD_URL` and must include it |
| `XP_API_ALLOWED_SITE_ORIGINS` | Exact comma-separated frontend origins, no wildcards |
| `XP_OAUTH_CLIENT_ID` | Discord application ID; defaults to `XP_APPLICATION_ID` |
| `XP_OAUTH_CLIENT_SECRET` | Private OAuth secret; never place it in the site |
| `XP_API_HOST`, `XP_API_PORT` | Loopback listener, default `127.0.0.1:8080` |
| `XP_API_TRUST_TUNNEL` | Trust `CF-Connecting-IP` only after configuring the exclusive loopback Tunnel |
| `XP_ACCESS_TTL_SECONDS` | Access lifetime, default 300, supported 60–900 seconds |
| `XP_SESSION_TTL_HOURS` | Host-session lifetime, default 720 (30 days), supported 1–720 hours |

Register exactly `XP_API_ORIGIN/auth/callback` in the Discord application's
OAuth redirect list. The login requests only `identify`; current membership
and roles come from the bot, not untrusted browser claims. Configure only the
public API origin in the site's public configuration, following its README.
Keep development and preview origins separate from production. HTTP is accepted
only for explicitly enabled loopback development via `XP_API_ALLOW_HTTP_LOCAL`.

Build the static frontend from the sibling site repository with
`npm run dashboard:build`, then deploy with
`npx wrangler deploy --config deploy/dashboard-public/wrangler.toml --profile off-record-dashboard`.
The public Worker uses its own Cloudflare account and named auth profile;
do not replace the default account used by the API/VPC Worker.
`deploy/dashboard/wrangler.toml` retains the retired Worker configuration in the
original account; deploying it must keep public and preview URLs disabled.
Routine frontend updates deploy only the official public configuration.
The same Worker also serves the member-only Santa game at `/events/santa`,
using a separate `santa.html` shell and the existing game/member-gate modules.
Keep the AEM game entry point and canonical dashboard URL unchanged; privately
allow the full Cloudflare game return URL in `XP_DASHBOARD_ALLOWED_URLS`.
The existing dashboard CORS origin already covers this path.
The asset packager copies only both standalone shells, allowlisted app/game
modules, CSS and the three supplied Santa JPEGs. Binary image bytes are preserved.
It adds the same content-derived version query to both shells' app/CSS URLs,
every internal module import and local stylesheet imports. Any packaged source change rotates the whole
graph, so a browser cannot reuse an old proxy-cached login configuration with
the current app. A previously cached HTML page may still require one hard reload.
Source files and public configuration are not modified by packaging.
The Worker rejects other paths, does not proxy AEM, and sets restrictive CSP,
no-referrer, frame, MIME and cache headers.
The API remains on its existing origin, so its OAuth callback does not change.
Deploy and verify the frontend first, then update the server's private
`XP_DASHBOARD_URL`, `XP_DASHBOARD_ALLOWED_URLS` and
`XP_API_ALLOWED_SITE_ORIGINS` to the new URL/origin and update the API Worker's
matching CORS setting. Keep the explicitly allowed AEM and localhost URLs
alongside the official URL, but exclude the retired Worker hostname.
Preserve only explicitly trusted frontend origins and
their exact root URLs; remove old `/dashboard` return URLs. AEM content is
managed separately: unpublish an old `dashboard` page if it was previously
published.

Before deploying the owner-configuration change, add the current owner ID
privately as `XP_OWNER_ID` to the service environment. Missing or invalid
configuration deliberately prevents startup; it never grants ownership to a
request-supplied ID or silently selects a replacement owner.
The test runner uses a synthetic owner ID from `test/setup-owner.cjs`.
Public Discord IDs are identifiers, not credentials; this change removes source
constants but cannot hide Discord profiles, public roles or existing Git history.
Use repository visibility/history and original AEM publishing controls separately
if previously public identifying information must be restricted.

For a local frontend using the existing HTTPS API, explicitly configure both
`XP_DASHBOARD_ALLOWED_URLS` and `XP_API_ALLOWED_SITE_ORIGINS` with the production
URL/origin and `http://localhost:3000/` / `http://localhost:3000`.
Set `XP_API_ALLOW_HTTP_LOCAL=true`; the API origin and its Secure cookies remain
HTTPS. Do not use wildcards or replace the production `XP_DASHBOARD_URL`.
Login, cancellation, failure, and restoration return to the validated starting
dashboard. Local requests use the real active guild data, including writes.
Keep the Worker's `XP_API_ALLOWED_SITE_ORIGINS` in `deploy/xp/wrangler.toml`
aligned so upstream errors are readable from the local frontend too.
Remove the local URL and origin from the API and Worker configuration and disable
the HTTP opt-in after testing.

Login uses top-level navigation to `/auth/start`, Discord and `/auth/callback`.
The API host keeps a `__Host-` session cookie with `HttpOnly; Secure;
SameSite=Lax; Path=/`, no `Domain`, and a separate temporary OAuth binding
cookie. An application code expires after 60 seconds and is exchanged once at
`POST /auth/exchange`, requiring both the original browser attempt and S256
PKCE verifier. OAuth state, sessions, codes and bearer tokens are stored hashed;
Discord provider tokens are not persisted.

Discord's RFC 9207 callback `iss` parameter is accepted only when it exactly
matches `https://discord.com`, the issuer published in its
[authorization-server metadata](https://discord.com/.well-known/oauth-authorization-server).
Legacy callbacks without `iss` remain supported; unexpected or duplicate
parameters are rejected. Issuer validation precedes state consumption and any
provider token request.

General API requests use a short-lived bearer token in page memory, never
third-party cookies or browser storage. The exchange also returns a separate,
memory-only renewal credential. `POST /auth/refresh` requires an allowed Origin
and that credential in the Authorization header, rechecks Discord membership,
and atomically rotates it. Renewal does not extend the fixed session deadline.
The default session lifetime is 30 days for newly created sessions; existing
session deadlines are preserved. Authentication schema 2 adds hashed renewal
credentials while preserving schema-1 sessions and access tokens.
DB-only restore also accepts otherwise identical authentication-schema-1 backups,
clears their credentials and upgrades authentication when the runtime reopens.

The client renews before access-token expiry without navigation and coalesces
concurrent renewals. Interrupted read requests may retry once; writes are never
automatically replayed. Network failures remain visible and preserve drafts.
Reloads and genuinely expired/revoked sessions use bounded top-level restoration,
with a visible loading state rather than a blank dashboard. Cookie-only requests
to member APIs are rejected. `POST /auth/logout` revokes the session, outstanding
codes, access tokens and renewal credentials even if the browser blocks
third-party cookie deletion. Guild switching, maintenance and experience resets
also invalidate renewal credentials. Access-policy changes invalidate already
issued tokens; restoring the session cannot revive those old tokens.

All member routes require an exact allowed Origin and a valid token, then
verify current Discord membership. Settings/actions also validate current
delegated permissions; Discord Administrator alone does not grant access.
Authenticated GETs share five-second Discord member/role snapshots, bounded
to 256 entries per adapter. Concurrent identical lookups share one provider
request. Member events and role/nickname writes invalidate only the affected
member; bot-member changes also invalidate role metadata. Other members'
nickname/role updates do not interrupt an unrelated shop lookup. Gateway
member-add/update/available events supply current normalized read snapshots,
including members outside Discord.js's 100-member cache. Incomplete events
invalidate but never populate authorization snapshots; removal discards the
affected snapshot. Role-definition changes, reconnect/bootstrap and
shutdown invalidate all snapshots. Writes invalidate before and after the attempt
so data fetched during a write cannot remain cached afterward. Invalidated
in-flight results are discarded, with at most one new provider lookup or a
current shared/event snapshot used instead. Only current snapshots are cached
or returned. Repeated invalidation without a current snapshot or real provider
outages still fail explicitly; mutations are never replayed.
Disconnected clients cannot use cached entries. Missing members and provider
failures are not cached. OAuth, mutations and their subsequent authorization
rechecks always fetch fresh Discord membership/roles.
Token expiry, session revocation, access-policy versions, XP balances and
financial/history queries are checked live, not stored in this metadata cache.
Without a received Gateway event, read-only membership/role changes may take
up to five seconds to appear; write authorization never uses that grace period.
Responses use `Cache-Control: private, no-store`, restrictive security headers
and Korean structured errors. Configure Cloudflare cache bypass for the
entire API hostname; never add a cache-everything rule to authenticated routes.
Do not enable request-URL/query/body logging for OAuth routes.

### API edge abuse limits

The API Worker applies Cloudflare Rate Limiting bindings before contacting
Oracle. Cloudflare's trusted `request.cf.country` selects the normal tier for
`KR` and `US`; every other country, missing country and Tor/unknown marker
receives an additional stricter budget. Country request headers are ignored.
No country is categorically blocked, and no user or owner ID bypasses limits.

| Scope | Normal tier / all traffic | Additional other-country budget |
| --- | --- | --- |
| Per IPv4 address or IPv6 /64, 10 seconds | 40 requests | 20 requests |
| Per address/network, 60 seconds | 180 requests | 60 requests |
| Similar request family across IPs, 10 seconds | 120 units | 40 units |
| Request group across IPs, 60 seconds | 600 units | 180 units |

Both tiers include CORS preflights. The normal counters also include stricter-tier
traffic, so splitting requests across countries cannot reset the common budget.
IPv4-mapped IPv6 addresses share their IPv4 address's counter. There is no
permanent IP ban.

The short shared window groups API reads/writes by the first resource segment;
changing object IDs, query strings, tokens or bodies cannot reset that family's
counter. Unrecognized resource names share an `other` family. All OAuth paths
share one family. Preflights and health have their own short-window families.
The minute window combines all reads/preflights/health, all writes, or all auth
requests, preventing evasion by cycling through resource families.
Short-window costs are 1 unit for reads/preflights/health, 2 for writes and
3 for auth. Minute costs are 1 for reads/preflights, 5 for writes/health and
10 for auth. Thus the shared minute budgets permit approximately 600/180
ordinary reads, 120/36 writes, or 60/18 auth requests (normal/other-country);
health and preflight traffic consume the same read budget.

Limit responses are Korean structured `429 RATE_LIMITED` errors with
`Retry-After: 10` or `60`, exposed only to allowed CORS origins.
Missing or failed limiter bindings explicitly return `503` and log only the
error type; they do not silently disable protection or forward to Oracle.
Routine IPs, tokens, OAuth queries and request bodies are not logged or used
as shared-pattern keys. Cloudflare holds the counters.

These are threshold-based safeguards, not an attack classifier. Shared/NAT/VPN
users and legitimate international bursts may receive temporary limits.
Cloudflare counters are approximate, can temporarily overshoot and are scoped
per Cloudflare location, not globally synchronized. Existing Oracle-side
authentication, rate limits and concurrency/queue bounds remain in force.
This does not prevent every distributed attack or eliminate Worker invocation
costs.

When deploying only edge protection before the separate dashboard migration,
preserve the live API Worker's `XP_API_ALLOWED_SITE_ORIGINS` with an explicit
deployment variable override. Do not switch live CORS to the new frontend
until that frontend and the server allowlists are ready. Keep a previous
Worker version available for rollback; this deployment needs no Oracle
restart, environment change or database migration.

| API group | Routes |
| --- | --- |
| Identity and rankings | `GET /api/me`, `/api/rankings?kind=xp`, `/api/ledger` |
| Member display names | `GET /api/members?ids=id1,id2` (up to 50 IDs) |
| Settings and roles | `GET /api/settings`, `GET/PUT /api/settings/:section`, `GET /api/roles` |
| Shop and orders | `GET /api/shop`, `POST /api/purchases`, `GET /api/orders` |
| Product/order management | `POST /api/products`, `PUT /api/products/:id`, `POST /api/products/reorder`, `POST /api/orders/:id/action` |
| XP operations | `POST /api/xp/adjust`, `/api/gifts`, `/api/games/:game` |
| Dashboard role adjustment | `POST /api/xp/adjust/role/preview`, `POST /api/xp/adjust/role` |
| Raffles | `POST /api/raffles/preview`, `/api/raffles` |
| Nickname jobs | `GET /api/jobs`, `POST /api/jobs/sync` |
| Level-role jobs | `GET /api/levelroles/jobs`, `POST /api/levelroles/sync` |
| Administration | `GET /api/admin/summary`, `GET /api/audit` |
| Owner server selection | `GET /api/owner/guild`, `POST /api/owner/guild/preview`, `POST /api/owner/guild` |
| Liveness | `GET /health` (no member/configuration data) |

Role adjustment requires `xp.adjust` and is dashboard-only; Discord adjustment
commands still target one member. Select one current guild role, preview its
human member count, then confirm add/remove/set for each member. Bulk removal
floors insufficient experience at zero; individual removal retains its existing
insufficient-experience error. Membership/lifecycle changes invalidate the preview,
while ordinary XP changes are handled using balances at commit time. The entire
batch, per-member ledger/audit records, nickname jobs and durable receipt commit
atomically. Retrying the identical request returns its stored receipt without
including new role holders or reapplying changes, even after a restart.

Financial mutations require a stable `key`; preserve the original key and
body after a timeout and inspect transaction/order state before retrying.
Settings use `{ version, patch }`; stale updates return `409` rather than
overwriting another administrator. Product edits and purchases also carry the
displayed product version.

User-facing bot messages and dashboard records use guild nicknames, falling
back to Discord display names when no nickname exists. Discord rankings and
gift/adjustment confirmations instead render users as `<@userId>` mentions so
Discord resolves clickable user identities. `/순위` and its experience/attendance
ranking buttons use empty `allowedMentions.parse` to suppress notifications;
gift/adjustment confirmations allowlist only the affected user. These outputs
do not depend on the display-name cache. Schema v4 stores the
last confirmed name per guild/user, independently of XP resets and departures.
Startup member synchronization, Gateway joins/updates and trusted Discord
reads update these names; older lookups cannot overwrite newer observations.
Existing nickname records seed historical names during migration.
Read responses add `displayName` beside `userId` and `actorDisplayName` beside
`actorId`, including nested audit/raffle data. Unknown historical names are
`null` and the UI labels them as departed users. IDs and financial snapshots
remain unchanged; name decoration uses indexed SQLite lookups, not per-row
Discord requests. The dashboard keeps ID input but resolves names before
confirmation and renders names in display-only request details.

HTTP protection is independent of Cloudflare paid features:

- JSON bodies at most 32 KiB, headers 8 KiB, record/role list pages at most 50.
  Channel selection returns the complete guild text/announcement list (Discord
  limits non-thread guild channels to 500).
- Per-user reads 60/minute and writes 10/minute; IP reads 120/minute and writes
  30/minute; login/code exchange 10/minute per route/IP.
- Global read/write/auth budgets, bounded rate-cache keys, at most eight active
  and 32 waiting requests, bounded waiting/body/header/response times.
- Raffles can only start from Discord, not from dashboard HTTP routes.
  The dashboard raffle page only edits administrator roles, fee controls and limits.
- Excess rate returns `429`; overload returns `503`, both with retry guidance.
  Expired authentication is cleaned in batches of at most 200 rows per table.
  Financial history and idempotency records are not expired with login data.

#### Timed Discord raffles (schema v5)

`/경험치추첨 경험치:5000 시간:5 역할:... 최소레벨:2 최고레벨:30 경험치차감:True 참여버튼:True`

- Only experience is required. Duration defaults to five minutes; deduction and
  participation buttons default to enabled. Every draw selects one winner and
  excludes its organizer. With buttons disabled, all current eligible members
  are considered. Role and inclusive level limits are ANDed and rechecked at draw.
- Button-based raffle embeds show a persisted unique-participant counter, starting
  at zero and updating on accepted entries. Repeated clicks do not increase it.
  The count remains in results/cancellations; it counts registrations, while
  eligibility is still rechecked at draw. Button-free draws omit this counter.
  Failed or overlapping Discord edits retain a pending update for the durable
  worker to retry, including across restart.
- Successful draws silently close the original announcement and post a new
  result in the same channel with only the winner's user mention enabled.
  This adds one Discord message-create request per completed draw. Failed result
  delivery uses the existing pending retry and stable enforced nonce, without
  repeating the XP award. Cancellations remain silent announcement updates.
- The organizer or the owner/configured raffle administrator may draw early.
  Other members can participate but cannot finish someone else's draw.
  Discord displays boolean options to everyone; the server rejects an ordinary
  member's attempt to disable deduction.
- Funded draws reserve the entered experience atomically at start. The default
  15% fee is included and rounded down to whole experience: 5,000 used becomes
  4,250 awarded. Disabling fees or setting the percentage to zero removes this
  deduction. Administrators may start an unfunded draw, awarding the full input.
- An empty/invalid candidate pool returns the entire reservation, not merely
  the prize. Existing lifecycle reset policy still applies: pre-reset experience
  is never restored, and refunds never reactivate departed members.
- Deadlines, entries, immutable prize/fee snapshots and pending notifications are
  stored in SQLite. The durable worker resumes after restart; reserve, award and
  refund ledger keys prevent duplicate experience changes. Announcement failure
  is retried and an unannounced expired draw is cancelled with a return.
  Result-edit failure retries the notification, never the award. Deleted messages
  are replaced; Discord nonces reduce duplicate announcement delivery on retries.
- Migration preserves legacy raffle records, retains the previous amount limit,
  and initializes raffle-admin roles empty, fees enabled at 15%, and the maximum
  duration at 1,440 minutes (configurable up to one week). The retired
  `raffle.execute` dashboard permission has no execution surface and is omitted
  from the permission catalog. Existing owner/page-management policy remains.
- Roles configured as raffle administrators cannot also be shop product roles.
  Administrator-setting errors identify the offending role and distinguish
  shop-product overlap from a missing role. Discord administrator permissions
  and role hierarchy alone do not block an explicit administrator assignment.
  Back up the DB before schema migration. Older schema-v4 code cannot open a v5 DB;
  do not roll source backward or restore a pre-deployment DB over live activity.

#### workers.dev gateway (current deployment)

The public API origin is
`https://off-record-xp-api.cbycdy2.workers.dev`. Register
`https://off-record-xp-api.cbycdy2.workers.dev/auth/callback` in Discord.
The existing Workers are separate applications and must not be overwritten.

1. Install the official `cloudflared` package on Oracle and create a named
   Tunnel. Store its private credentials on Oracle only.
2. Run `sudo -n bash scripts/install-xp-tunnel.sh --vpc`. Configure its Tunnel
   UUID using `deploy/xp/cloudflared-vpc.example.yml`; retain the public
   `http_status:404` catch-all, and keep both configuration
   and credentials root-owned, group `off-record-tunnel`, mode 640.
3. Create an HTTP VPC Service in the same Cloudflare account, bound only to
   that Tunnel's `127.0.0.1:8080`. No DNS zone or public hostname route is needed.
4. Configure the service ID and exact public API/site origins in
   `deploy/xp/wrangler.toml`, then deploy from this repository:

   ```sh
   npx --no-install wrangler deploy --config deploy/xp/wrangler.toml
   ```

   `npm run publish` uses this same explicit API configuration. Preserve
   existing live frontend origins with a variable override until the
   dashboard migration is ready.
5. Configure the Oracle API origin, OAuth secret, dashboard return URL and
   `XP_API_TRUST_TUNNEL=true`; enable the bot/API and the dedicated Tunnel
   service. Verify public `/health`, denied Origins, redirects/cookies and
   real browser login/logout.

The gateway streams requests to its bound service, never arbitrary upstreams.
It preserves the public Host, Cloudflare client IP, authentication headers and
separate cookies, strips unrelated proxy headers, and never follows OAuth
redirects, caches responses or retries mutations. The Oracle API remains
responsible for body/header limits, authentication, rate limits and admission.
Upstream failures return explicit non-cacheable Korean `503` errors.
Do not enable request URL/query/body logging on the Worker.

[Workers VPC](https://developers.cloudflare.com/workers-vpc/) is currently beta
and free during beta; its APIs and pricing can change. Workers Free has a
shared account-wide limit of 100,000 requests/day. Exhaustion can interrupt this
API and other Workers in the account, even though the Oracle Gateway bot
continues running. Plan changes require explicit operator approval.

#### Custom-domain Tunnel alternative

Tunnel setup is deliberately separate from bot installation. If replacing
Workers VPC with a directly published hostname:

1. Install the official `cloudflared` package on Oracle and create a named
   Tunnel in the Cloudflare account controlling the API domain.
2. Run `sudo -n bash scripts/install-xp-tunnel.sh`. It installs a dedicated,
   hardened service but does **not** enable an unconfigured Tunnel.
3. Configure the Tunnel UUID, real API hostname and loopback target in
   `/etc/cloudflared/off-record.yml`. Put the private named-Tunnel credentials
   at `/etc/cloudflared/off-record.json`, owner root, group
   `off-record-tunnel`, mode 640. Never commit either credentials or OAuth
   secrets. The checked-in YAML contains intentionally unusable placeholders.
4. Route the hostname to that named Tunnel using Cloudflare DNS. Keep the final
   `http_status:404` catch-all. Do not use a temporary Quick Tunnel for OAuth.
5. Validate configuration with `cloudflared tunnel --config
   /etc/cloudflared/off-record.yml ingress validate`. Check that the actual
   hostname resolves to the intended loopback ingress.
6. Enable the configured bot/API and then `off-record-cloudflared.service`.
   Check local `/health`, the external HTTPS `/health`, denied Origins,
   registration of the exact callback, real browser login and logout.

Forwarded client IPs are trusted only when explicitly enabled, the socket is
loopback, the Host is the configured public API host and the Cloudflare IP
header is a valid IP address. `X-Forwarded-For` is never trusted. Keep the origin
loopback endpoint exclusive to the Tunnel/local operators and verify this
assumption before enabling forwarding trust.

### Ubuntu Service

Transfer `src/xp*.js`, `assets/profile`, `assets/rps`, `deploy/xp`,
`.env.example`, and `scripts/*-xp.sh` to
the VM, preserving their relative paths. Run `sudo -n bash scripts/install-xp.sh`.
The installer installs only production runtime dependencies without lifecycle
scripts. It prepares a dedicated non-login service user, a persistent database
directory, and a daily backup timer. It deliberately does not start the bot
before credentials are configured.
Runtime dependencies remain readable by the service user even when the caller
has a restrictive umask; private configuration and state-directory modes remain
unchanged.

Edit `/etc/off-record-xp.env` directly on the VM using `sudo -n nano`; keep it
root-owned with mode 600. Do not print or upload the configured file. Then:

```sh
sudo -n /usr/local/bin/node --env-file=/etc/off-record-xp.env /opt/off-record-xp/src/xp-bot.js --check-config
sudo -n /usr/local/bin/node --env-file=/etc/off-record-xp.env /opt/off-record-xp/src/xp-bot.js --register
sudo -n systemctl enable --now off-record-xp.service
sudo -n systemctl status off-record-xp.service --no-pager
sudo -n journalctl -u off-record-xp.service -n 30 --no-pager
```

The process restarts after crashes and reboots, with a 320 MiB memory limit
and a 45-second graceful shutdown budget for active HTTP/Discord operations.
SQLite checkpoints run every minute and at graceful shutdown. Startup and
detected Gateway disconnects discard live voice sessions, never carrying their
timers across downtime. Reconnection fetches members and applies the configured
leave policy to tracked members who are now absent. Stored Discord join
timestamps detect offline leave/rejoin cycles after the first membership
baseline, applying the same reset policy. An older join snapshot cannot
overwrite a newer recorded join. Before the initial baseline, an offline
leave/rejoin cannot be inferred. Activity during outages is not guaranteed to
be recovered.
Disconnect detection is not instantaneous, and the last incomplete interval
can be lost. Always Free compute can be reclaimed and has no uptime guarantee;
systemd cannot restore a deleted VM. No paid resources are provisioned by these
scripts.

### Backups

The owner-only **호스팅 서버 관리** page (`#/owner/hosting`) reports filesystem
usage and lists DB-only snapshots newest first, with authenticated downloads.
Only regular `xp-*.sqlite` files with SQLite headers from the DB sibling
`backups` directory are eligible; deployment archives, symlinks, caller-supplied
paths and private environment files are never served. No public download links
or bearer credentials in URLs are created. Root-protected deployment bundles
are deliberately excluded.

The owner can prepare a listed snapshot or upload a single SQLite file
(maximum 256 MiB, sequential 8 MiB chunks). Existing edge/IP/user limits still
apply; the browser waits on explicit rate-limit responses. The Worker checks
owner authorization through a body-free private request before forwarding
any chunk body to Oracle. Unfinished uploads expire after 30 minutes of
inactivity; validated preparations expire after 10 minutes.
A worker thread bounds validation to 60 seconds and checks the
exact current schema, authentication schema, active guild, SQLite integrity,
foreign keys, stored JSON/settings and every XP ledger balance. Older/newer
schemas are rejected, not automatically migrated. Missing runtime metadata is
bound to the validated current guild so restoration never falls back to another
configured server. Preparing or downloading never changes live data.

Restoring requires typing `복구` and a second confirmation. After the HTTP
response, the runtime stops admitting actions, drains work and closes SQLite.
It makes a consistent DB-only safety snapshot, revokes restored login/voice
sessions, journals an atomic replacement, then rebuilds all runtime services.
Only successful Discord membership synchronization commits the restore.
An interrupted or unsuccessful startup restores the previous DB on process
restart; failures are reported on the hosting page after login. Pre-restore
snapshots share the normal DB retention policy. The last restore outcome is
stored outside SQLite so it survives a database rollback.

All DB records, including bot settings, roll back to the snapshot, but already
granted Discord roles/messages do not. Every user must log in again. Private
environment files are never read, exported, replaced or included in
this feature; no shell, systemd or arbitrary host-management endpoint is added.
Backups remain on the same filesystem: download important snapshots to an
independent device for VM/disk-loss protection.

The timer runs daily around 03:00 UTC. It uses SQLite online `.backup` and an
integrity check, publishes the completed snapshot with an atomic rename, and
removes snapshots older than six full days at the next successful run
(normally about seven to eight days) under `/var/lib/off-record-xp/backups`.
Do not copy just an active WAL-mode database file. On the Mac, run
`bash scripts/fetch-xp-backup.sh` after privately setting both `XP_SSH_HOST`
and `XP_SSH_KEY` to create a fresh backup and download the
retained snapshots to `~/Backups/off-record-xp`, retaining fourteen days of
download archives. SSH host-key checking remains enabled. This download is
manual, not a scheduled off-VM backup; choose an independent scheduled backup
destination before relying on the VM for long-term data retention.

To restore, stop the service, verify `PRAGMA integrity_check` on a backup,
replace `xp.sqlite` with that snapshot, remove stale `xp.sqlite-wal` and
`xp.sqlite-shm` sidecars, restore service ownership and mode 600, then start
the service. Keep a copy of the previous files before replacement.

After restoring an upgraded database, keep the service stopped and invalidate
all restored authentication before admitting traffic:

```sh
sudo -n -u off-record-xp /usr/local/bin/node /opt/off-record-xp/src/xp-api-maintenance.js \
  --database /var/lib/off-record-xp/xp.sqlite --invalidate-auth --verify-ledger
```

The offline verifier checks each intermediate ledger balance and the final
member balance using exact integers, reports mismatches and exits unsuccessfully
when reconciliation fails. It never silently repairs balances. Keep the service
stopped if it reports an error. Reconcile current Discord membership/join times,
actual purchased roles, pending/review orders and any backup-loss interval
before resuming XP collection and economic actions. Restoring SQLite does not
undo roles already granted on Discord; do not blindly refund an ambiguous
order. Preserve financial and entitlement history, and audit manual corrections.

Tests: `npx --no-install mocha 'test/xp*.test.js'`. The repository-wide suite
remains `npm test`. The XP tests include real HTTP/OAuth/service integration,
1,000-request overload shedding, 365,000-record attendance migration and a
100-member check-in burst with explicit three-second/320 MiB budgets.

Production rollout still requires a real API hostname, private OAuth
credentials and redirect registration, configured Tunnel, AEM publication,
guild command registration and live Discord acceptance tests. Local mocked
Discord tests do not prove external role delivery, nickname hierarchy or
browser cookie behavior against the real production hosts.

## Questions?

Feel free to post an issue here, or reach out to [@justinbeckwith](https://twitter.com/JustinBeckwith)!
