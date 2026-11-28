# Fact-check of BUILD-PLAN-v4.md sections 4.7 to 4.15

Checked against research notes r01, r02, r03, r04, r05, r06, r08, r13 and the vendored Baileys 7.0.0-rc14 types in `vendor/baileys/lib`.

## Verdict

These nine sections are mostly faithful to the research notes: the disconnect codes and names (vendor-confirmed), the backoff shape, the issue numbers (#2802, #2908, #2913, #2917, #2899), the LID/PN one-way resolution rule, the 20 label colours, the `labels.edit`/`labels.association` names, the 120-second history-stall timeout, the WAHA licence/version claim, the `agent`/`fetchAgent` proxy fields, the fail-closed proxy rule and the WAHA-sourced anti-ban numbers all match their notes. The problems are concentrated in a few places: (a) section 4.9 says Baileys has "retried twice" app-state errors, whereas the note says such failures are retried only twice and then stay stuck (the plan turns a limitation into a reassurance and silently drops the alerting step); (b) section 4.10 and 4.13 attach "VERIFIED" to things that come from WAHA's community guidance, not from WhatsApp (the plan itself admits this three sentences later); (c) section 4.13 quietly tightens r08's "ease volume when the phone says 463" into "halve volume" and drops r08's caution that 463 also hits warm chats; (d) section 4.15 mis-describes the 8.x work as "an 8.x rewrite ... discussed upstream" (r01 documents 8.x as the planned next migration with a new auth system), and (e) several r08/r13 safety points are missing (informed consent and opt-in for Web mode, the 60-minute quiet gap after a burst, never re-sharing one proxy across numbers). None of the sections is unsafe on its own, but a non-engineer reader of 4.9 and 4.13 would take away two wrong ideas (that label sync self-heals and that first-warning "halve volume" is safe guidance).

## Issues

1. **high — App-state sync is described as "retried twice" as if this protects us; in fact it is a known limitation.**
   Plan (4.9): "App-state sync errors are retried twice per collection by Baileys; a stuck collection is alerted (VERIFIED, r04)."
   r04 `## Limitations`: "App-state sync failures are retried only twice per collection, and missing-key errors are waited on rather than resolved; a stuck collection silently degrades label/archive/pin/mute fidelity VERIFIED (vendor/baileys/lib/Utils/chat-utils.d.ts)." r04 recommendation 10: "alert when a collection stays unsynced after `MAX_SYNC_ATTEMPTS` = 2" (a step *we* must build, not something Baileys does).
   Fix: say that after two attempts Baileys gives up and label/archive/pin/mute state goes stale silently, that we must call `resyncAppState([collection], false)` and run our own alert (from r04 rec. 10); drop the implication that the alert is built in.

2. **medium — "VERIFIED" label attached to WAHA community numbers.**
   Plan (4.10 step 4, repeated in 4.13 table rows): "show \"typing…\" for about 1-3 seconds per 100 characters (minimum 2, maximum 20 seconds); then send (r08, from WAHA's guidance)" and "| Typing indicator before each send | 1-3 seconds per 100 characters, min 2, max 20 | r08 |".
   r08 `## Limitations`: "Folklore numbers (5-10 spam tags, 30-60 s delays, 4 messages/hour/contact, 1-2 week warm-up) are WAHA's community guidance, not WhatsApp documentation. VERIFIED". r08 does not give any typing-duration formula at all; the "1-3 s per 100 characters, min 2, max 20" figure is not in r08 (search of the note found no such numbers). The plan's own 4.13 intro concedes: "The numbers below come from WAHA's community guidance and our own caution, not from WhatsApp (r08)."
   Fix: label the typing formula as our own invented heuristic (UNVERIFIED) or cite the note that actually contains it; do not bracket it with "(VERIFIED, r01)" as if it were verified.

3. **medium — 4.13 strengthens the 463 rule and drops r08's caveat.**
   Plan (4.13 table): "| On FIRST_WARNING or error 463 | Freeze new-contact sends, halve volume | r08 |".
   r08 rec. 105 says "on error 463 or cappingStatus FIRST_WARNING, freeze new-contact sends and halve volume", but r08 `## Limitations` also says: "While timelocked, even messages to warm contacts were reported failing with error 463, so replies inside existing chats are not fully safe either. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues/2698)". The plan drops that sentence, so readers believe halving volume is sufficient while a timelock is active.
   Fix: add the r08 caveat that 463 can also hit warm chats, and describe "halve volume" as r08's suggestion rather than a verified rule.

4. **medium — 8.x is described wrongly and the auth-system part is dropped.**
   Plan (4.15): "Baileys is a release candidate (rc14), and an 8.x rewrite is already being discussed upstream (VERIFIED, r01, r06)."
   r01 `## Limitations` item 2: an 8.x line with a "class-based architecture, whatsmeow integration, and a new auth system" is "already documented as the next migration ... Upgrades will force rewrites of our auth layer. VERIFIED (vendor/baileys/package.json, https://baileys.wiki/llms.txt)". r06: "an 8.x rewrite is already talked about in the wiki". "Discussed" understates it (it is documented as the next migration), and the consequence (our auth/store layers must be swappable) is dropped.
   Fix: say 8.x is documented as the planned next migration (new auth system, whatsmeow integration) and that our auth and store layers must stay swappable before upgrading.

5. **medium — Missing informed consent and opt-in for the unofficial Web mode (r08 safety point).**
   Plan (4.13, 4.14): the only safety framing is "using Baileys at all breaks WhatsApp's terms ... Nothing here makes it compliant".
   r08 rec. 115: "treat Web mode as opt-in, clearly labeled, with the agent's informed consent." The plan never tells the agent that linking their *personal* number to an unofficial client can get that number banned, although r08 lists "A different FAQ page says an account 'may be temporarily or permanently banned' if you link to an unofficial WhatsApp app or website".
   Fix: add a consent line in 4.13 (and an onboarding checkbox in 4.2) stating the personal-number ban risk and that Cloud API (section 5) is the safe path.

6. **medium — The 60-minute quiet gap after a burst is missing from the caps table.**
   Plan (4.13): "| Send volume through Mr. Agent | Max 25 per hour and 200 per day per number; max 4 per contact per hour | r08 (WAHA guidance) |".
   r08 rec. 98: "max 25 outbound replies per hour, max 200 per day, max 4 outbound messages per contact per hour, and a mandatory 60-minute quiet gap after every burst of sends." The 60-minute quiet gap is a separate limit and is absent.
   Fix: add a row "After any burst of sends, stop for 60 minutes".

7. **low/medium — "can log the agent out of all devices" is presented as verified for our archive/pin/mute design without the note's "never with empty or stale lastMessages" caveat.**
   Plan (4.9): "A malformed call **can log the agent out of all devices** (VERIFIED, r01, r04). So archive, clear and delete actions are wrapped in a validator that requires the chat's real last message from our store."
   r04 Limitations 125: "a bad patch can unlink all devices ... so server-driven archive/mute calls need validation and should never run with an empty or stale `lastMessages` where the API expects one"; r04 rec. 142 lists only `archive`, `markRead`, `clear`, `delete` as needing the last message, and says "never hand-built `chatModify` label patches". The plan is close, but it says "mark read" is not included while mentioning "pin" inside the guarded set - readable by a non-engineer as if pin also needed a last message (r04 says pin/mute are safe to call and only need reflecting via `chats.update`).
   Fix: keep the guard list exactly to archive/clear/delete/markRead, add "never with an empty or stale last message", and state that labels must go through `addChatLabel`/`removeChatLabel`, not hand-built patches.

8. **low — Shared proxy risk and proxy re-use across numbers not warned about in 4.14.**
   Plan (4.14): "A shared proxy provider sees our traffic metadata (r13)."
   r13 (paragraph on proxies) is the source, and r13 also says datacenter IPs are "widely believed to be recognised ... No page in this job confirms ... UNVERIFIED (folklore)" - the plan keeps that as UNVERIFIED, which is correct - but the plan does not say that one proxy must never be shared by two numbers or that mid-session IP changes themselves can force re-pairing (r13: "when WhatsApp sees a session move network it can push a new QR code or move the session into FAILED ... VERIFIED").
   Fix: add "never share one proxy IP between two numbers" and the verified consequence of mid-session network moves (forced QR / FAILED needing re-pairing) as the stated reason for "never rotate an IP mid-session".

9. **low — Presence refresh timing is stated as a general verified fact but the note is about a longer window.**
   Plan (4.10): "Presence expires after about 10 seconds, so long typing is refreshed (VERIFIED, r01)."
   r01 Limitations 12: "Typing/online expires in about 10 seconds and must be refreshed; showing online suppresses phone notifications". The 10-second figure is right, but the note's action item (r01 rec. 8) is stronger: "Set `markOnlineOnConnect: false` and send `unavailable` periodically ... use `composing`/`paused` presence only ... if the agent opts in." The plan sends typing presence for every AI-assisted send without an opt-in.
   Fix: state that typing presence is only sent when the agent has opted in and that `markOnlineOnConnect: false` plus periodic `unavailable` keeps phone notifications alive.

10. **low — "Baileys 7 prefers LIDs" - the note says default form for new Signal sessions, not a library preference.**
    Plan (4.7): "Baileys 7 prefers LIDs. Phone number to LID always works through WhatsApp."
    r01: "New Signal sessions are LID-based by default in 7.x, and the docs say not to 'restore' PN JIDs but to migrate app logic to LIDs VERIFIED (https://baileys.wiki/migration/v7.md)". r02: "uses LIDs as the preferred identifier". The claim is acceptable but "always works" is looser than the note ("PN → LID works via `onWhatsApp`/`getLIDForPN`"), which a normal engineer could read as "never fails" - the note's limitation is "LID → PN resolution often fails for unseen users".
    Fix: write "PN to LID conversion works through WhatsApp; LID to PN only for pairs already seen (often fails for unseen users)".

11. **low — The `emitOwnEvents` claim in 4.10 cites r03, but r01 is the note that covers it and pins it on.**
    Plan (4.10 step 7): "Our own copy also arrives back as an event (`emitOwnEvents`). The idempotent insert recognises it by message id and does not create a duplicate (r03)."
    r03 does not discuss `emitOwnEvents`; r01 does ("Keep it on so our own sends are mirrored into the store with the same path as the agent's phone sends"). r03's dedupe rule (Summary) is "the message id alongside the chat JID and the sender", so "recognises it by message id" alone is weaker than the note.
    Fix: cite r01 for `emitOwnEvents` and state that dedupe uses message id + chat JID + sender.

12. **low — Confusing for a non-engineer: "Baileys exposes two built-in warning signals ... we poll them"**.
    Plan (4.13): "**What WhatsApp itself tells us** (VERIFIED, r01, r08): Baileys exposes two built-in warning signals ... **Reach-out time-lock** (`reachoutTimeLock`; error 463)". The vendor type shows `reachoutTimeLock` sits on `ConnectionState` and its `enforcementType` values are commerce-violation enums (`BIZ_COMMERCE_VIOLATION_...`), and the 463 error is not attached to the field in the types; r08 attributes the 463 behaviour to WAHA docs, not to Baileys. A non-engineer reading "error 463" next to "reachoutTimeLock" would think Baileys emits a code 463 event.
    Fix: separate "the field we read (`reachoutTimeLock.isActive`, `ConnectionState`)", "what WAHA reports (error 463)", and "what `message-capping.update` gives (`capping_status`)" into three short sentences.

13. **low — Report row "Max 4 per contact per hour" is correct, but "1-3 seconds per 100 characters" in 4.13 is again attributed to r08 which contains no such figure** (see issue 2). Keep as low if the same fix is applied.

## Checked and correct

- Disconnect table codes and enum names in 4.11: `connectionClosed = 428`, `connectionLost = 408`, `timedOut = 408`, `connectionReplaced = 440`, `loggedOut = 401`, `badSession = 500`, `restartRequired = 515`, `multideviceMismatch = 411`, `forbidden = 403`, `unavailableService = 503` - matches `vendor/baileys/lib/Types/index.d.ts` and r03 Finding 3.
- "two causes share one number" for 408 - r03 Summary and Finding 3: "two of them share the number 408".
- 4.11 rule "515 restartRequired - Reconnect immediately, no delay" - r03: "Expected right after a successful QR or pairing-code link ... Reconnect immediately with no backoff".
- 4.11 "500 badSession ... some stream errors are mislabelled as this, issue #2899" - r03: "See issue 2899 for a report that stream errors are sometimes reported as badSession".
- 4.11 backoff "Starts at 1 second, doubles, caps at 60 seconds, then 5 minutes after 5 straight failures ... resets only after 60 seconds ... (numbers are our design, UNVERIFIED)" - r03 Findings 4: "base 1 s, factor 2, cap 60 s, then cap 5 min after five consecutive failures. UNVERIFIED" and "Reset the failure counter only after the connection has stayed open for more than 60 s". Correctly labelled UNVERIFIED.
- 4.12 open issues #2908, #2913, #2917 - r03 issue list (lines 166-168) exactly.
- 4.12 watchdog thresholds "minimum 15 minutes ... still silent after 30 minutes, mark it 'suspected deaf'" - r03 rec. 8.
- 4.12 "Stuck history sync: a pause longer than 120 seconds" - r04: "The stall timeout is 120 seconds, defined as `HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120_000`".
- 4.7 PN JID `...@s.whatsapp.net` vs LID `...@lid` "an opaque per-user identifier WhatsApp uses to hide phone numbers in groups" - r01 Finding 9 and r02 Finding.
- 4.7 "LID to phone number only works for pairs we have already seen" - r01: "LID → PN only works for pairs already seen"; r02 same.
- 4.7 "Message keys carry both forms when known (`remoteJidAlt`, `participantAlt`)" - r01 Finding 9 and `vendor/baileys/lib/Types/Message.d.ts`.
- 4.7 "`lid-mapping.update` ... 'not always emitted yet', so it cannot be the only source" - r01 Limitations 15 (quoted phrase is 5 words, matches).
- 4.7 "never compare ids as plain text or split them at `@`; we use Baileys' helpers" - r01 Finding 9: "split-on-`@` and `===` comparisons are wrong"; recommendation lists `getLIDForPN`, `jidDecode`, `areJidsSameUser`.
- 4.8 "If WhatsApp has already deleted the file, Baileys asks the agent's phone to re-upload it, via the `reuploadRequest` setting" - r01 rec. 10: `downloadMediaMessage(msg, 'stream', {}, { logger, reuploadRequest: sock.updateMediaMessage })`.
- 4.8 "Thumbnails: need `sharp` (images) and `ffmpeg` (video)" - r01 Limitations 14: "image thumbnails need `jimp` or `sharp`, video thumbnails need `ffmpeg`".
- 4.9 "Labels exist only on the WhatsApp Business app" and "`addChatLabel`/`removeChatLabel`, events `labels.edit`/`labels.association`" - r04 Finding 5 (with the note's own caveat that server behaviour for personal accounts is UNVERIFIED for personal accounts; the plan's "Agents on personal WhatsApp have none" is a reasonable summary).
- 4.9 "Label colours are limited to 20 fixed slots" - r04: "Label colours are limited to 20 enum slots ... VERIFIED (vendor/baileys/lib/Types/Label.d.ts)", `LabelColor` 0-19.
- 4.9/4.10 guards reference "not a group with admins-only posting" - r02 Finding: `announce` "(true when only admins can post)".
- 4.10 step 8 own attempt counter and bug #2802 - r03: "issue 2802 reports that a `msgRetryCounterCache` miss is treated as 0 ... Our retry cap must therefore also be enforced in our own send layer".
- 4.13 "Reach-out time-lock (`reachoutTimeLock`; error 463)" and "Message capping ... statuses NONE, FIRST_WARNING, SECOND_WARNING and CAPPED" - r08 Finding "Enforcement" (via WAHA docs) and vendor `Types/State.d.ts` (`capping_status`, `NewChatMessageCapInfo`); the status names match r08.
- 4.13 "The session can still look 'working' while these are active ... so we poll them" - r08: "Outgoing messages to new (cold) contacts fail with server error 463 while the session stays connected and shows WORKING".
- 4.13 "Max 25 per hour and 200 per day per number; max 4 per contact per hour" - r08 rec. 98, numbers exact.
- 4.13 "Status / Stories ... permanent bans reported, issue #2309" - r08 rec. 116: "status uploads were followed by permanent bans in an issue".
- 4.13 "Warm-up ... Week 1: draft only ... week 2: max 20 per day ... (our conservative guess, UNVERIFIED)" - r08 rec. 104, correctly labelled UNVERIFIED.
- 4.13 "Never restart, log out or re-link to 'fix' it" - r08: "Never restart, logout or re-pair to 'fix' a timelock".
- 4.13 ban playbook "In-app 'Request a review' ... Appeals often fail (UNVERIFIED, r08)" - r08 Limitations and rec. 110 ("The appeal flow exists but is not verifiable from the given pages"). Correctly labelled.
- 4.13 "This is open issue #2908" and "The phone still gets them" - r03: "`messages.upsert` never fires; the phone still receives the messages".
- 4.14 "`agent` for the connection and `fetchAgent` for media (VERIFIED, r13)" - vendor `Socket.d.ts` lines 46-47 and 56-57.
- 4.14 "`https-proxy-agent` ... supports WebSockets (VERIFIED, r13)" - r13 Summary: it "also works with ... WebSockets".
- 4.14 "`session_egress` table ... proxy type, host, port, credentials reference ... country, and assigned date" - r13 rec. 1, same fields.
- 4.14 "Start with dedicated static UAE datacenter IPs, one per number ... move ... if it shows connection symptoms ... within 7 days" - r13 rec. 3 and 110.
- 4.14 "Check the exit IP at every connect ... alert if it changes" - r13 rec. 4.
- 4.14 "Fail closed ... refuse to connect" - r13 rec. 2.
- 4.14 "no source proves that WhatsApp scores datacenter IPs worse ... (UNVERIFIED, r13)" - r13 "Datacenter IP ranges are widely believed ... UNVERIFIED (folklore)". Correctly labelled.
- 4.14 "Proxies also sit against WhatsApp's no-proxying clause (VERIFIED, r08)" - r08: "The Terms ban disguising your location through IP proxying".
- 4.15 "WAHA with the GOWS engine (Go, no browser). Apache-2.0 licence; all former paid features have been free since version 2026.6.1 ... label events only on some engines (VERIFIED, r05)" - r05 Summary lines 10-11 ("Apache-2.0 and, since version 2026.6.1, every former 'Plus' feature ... is free"; label webhooks only on WPP and GOWS).
- 4.15 "whatsmeow (Go; the engine behind the mautrix bridges, MPL-2.0 licence)" - r06 table and rec. 8.
- 4.15 "Not used: whatsapp-web.js (one Chrome browser per session; communities not supported); Evolution API (extra licence conditions and telemetry by default)" - r06 rec. 7 and 9/156.
- 4.15 Engine interface operations ("connect, send text, send media, group metadata, labels, the message, history and connection events, and the restriction state") - r06 rec. 2 list (`connect, sendText, sendMedia, getGroupMetadata, setLabel, onMessage, onHistoryBatch, onConnectionUpdate, getRateLimitState`).

## Missing from the plan

- **r08 consent/opt-in:** Web mode must be opt-in, clearly labelled, with the agent's informed consent that linking a personal number to an unofficial client can get it banned; the Cloud API stays the "real fix". Section 4.13 only explains the legal risk in the abstract.
- **r08 60-minute quiet gap** after every burst of sends (rec. 98), separate from the per-hour/daily caps.
- **r08 463 also hits warm chats** (issue #2698), so replies inside existing chats are not fully safe while a timelock is active.
- **r08 "complete profile (photo, name, about) before linking"** as part of the warm-up.
- **r08 phone-side toast:** an agent-reported "you may be subject to restrictions" toast must flip the number to draft-only for a week (rec. 109) - the plan only covers the toast in the "On SECOND_WARNING" row.
- **r04 app-state recovery:** targeted `resyncAppState([collection], false)`, treat `isMissingKeyError` as wait-and-retry, log `isAppStateSyncIrrecoverable` as page-worthy. Plan keeps only "alerted".
- **r04 labels are a cache the phone can overwrite** (r06: "our label mirror must be a cache the agent's phone can overwrite") - the plan's "sync them both ways" does not say the phone wins.
- **r04 media in history** is never delivered by history sync and WhatsApp deletes old media, so re-upload (`updateMediaMessage`) can fail; the plan's "History media: downloaded on demand only" does not warn of that failure.
- **r01 presence rules:** `markOnlineOnConnect: false`, periodic `unavailable`, and typing presence only if the agent opts in; showing "online" suppresses the agent's phone notifications.
- **r01/r03 dedupe key:** message id + chat JID + sender, not id alone (plan 4.10 step 7 says only "by message id").
- **r13 never share one proxy IP across numbers** and the verified consequence of mid-session network moves (forced QR or FAILED state needing re-pair).
- **r03 single-writer lock for 440:** r03 requires a Redis lock (`wa:lock:<number_id>`) before creating a socket; 4.11 only says "Check the lock first" without the mechanism (the lock is described in 4.3, so a cross-reference would help).
- **r03 "never share one `useMultiFileAuthState` directory" and the FAQ's advice not to use it in production** - the plan's 4.4 may cover it but 4.11's "archive the login" should state the archive is not a reusable auth dir.
- **r05 engine caveats:** responses and webhook payloads differ a lot between WAHA engines, WAHA is a single-maintainer project with 475 open issues, and browser engines cost far more memory - relevant to the claim that WAHA is a proven fallback.
