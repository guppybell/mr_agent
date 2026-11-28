# Fact-check: Sections 1-3 and 4.1-4.6 of BUILD-PLAN-v4

## Verdict

These sections are, on the whole, an accurate and honest summary of the research notes. Nearly every VERIFIED label I spot-checked matches what r01, r02, r03, r04, r07 and r12 actually say, and the big numbers are right: four linked devices plus the phone (r07), the 14-day phone rule and the 30-day idle rule (r07), 50 messages per `fetchMessageHistory` call and 120 seconds for the history-sync stall timer (r04), the anonymous LID as the group `participant` (r02), the exact disconnect codes (r03), the AES-256-GCM plus shared-KMS design (r12), and "5 of about 22 capabilities" in the prototype (r19). The real problems are concentrated in the history section (4.5): the plan turns history on with `syncFullHistory: true` but never mentions the option that actually controls whether full-history chunks are processed, so the flagship decision would do nothing as written. There are also a handful of citations credited to the wrong note (r08 for a rule that comes from r07, r19 for a memory figure that comes from r06, r03 for a leak that r19 documents), two numbers that are presented more confidently than the notes allow (the "period of inactivity" figure and the 3,400-line research count), and several caveats the notes stress that the plan drops (sending `unavailable` presence, the `pickleKey` missing from the auth crate, the footnote under the "no consumer messaging" sentence). One item is genuinely high severity in a reader-safety sense: the phone-inactivity reminder cadence is built on an interpretation that contradicts r07, which could leave sessions silently broken.

## Issues

1. **[high] Full history would not actually arrive as written.**
   Plan 4.5: "**First link: `syncFullHistory: true`.** This is our one chance to get group history and the agent's writing style."
   What the note says: r04 explains that `syncFullHistory: true` only *asks* the phone for full history; the separate hook `shouldSyncHistoryMessage` "defaults to returning `syncType !== FULL`, so full-history chunks are skipped unless the caller opts in by overriding that hook" (r04-baileys-history-labels.md, line 22, VERIFIED). r04's own recommendation is therefore `syncFullHistory: false` *and* to leave that hook alone (line 136). Setting the flag to `true` without overriding `shouldSyncHistoryMessage` changes the request, not what Baileys keeps.
   Fix: in 4.5 point 1, say explicitly that choosing `true` also requires overriding `shouldSyncHistoryMessage` to accept `FULL` chunks (and deciding which other `syncType`s to drop), and show that as a required socket setting in the 4.3 settings table. Keep the plan's choice if you wish, but state the second half of it.

2. **[high] The ban-risk instalment cites the wrong note and drops the exact wording.**
   Plan 1: "WhatsApp's own help centre says an account \"may be temporarily or permanently banned\" for linking an unofficial app (VERIFIED, r07, r08)."
   What the notes say: the quoted sentence is from the FAQ page cited in r07, which words it as an account "may be temporarily or permanently banned if you link to an unofficial WhatsApp app or website" (r07-linked-devices.md, line 14, VERIFIED). r08 covers ban *risk* behaviour but does not carry this Help Centre sentence. The plan's shortened quote also suggests the ban only applies "for linking", where the original attaches it to linking an unofficial app.
   Fix: cite r07 alone for the quote, and either use the note's wording or paraphrase without quotation marks ("may be temporarily or permanently banned").

3. **[high] The phone reminder cadence is built on a rule the note never states, and the note's real rule is stricter.**
   Plan 4.2: "**Phone reminders:** the phone must open WhatsApp at least every 14 days or linked devices stop working (VERIFIED, r07). We send the agent a reminder on day 10 and day 13 of phone inactivity."
   What the note says: r07 distinguishes two rules. "the **primary phone must open WhatsApp at least once every 14 days** or linked devices get disconnected" and, separately, "a linked device that is **inactive for 30 days** is disconnected automatically" (r07-linked-devices.md, line 9, VERIFIED). r07's own recommendation is to send the reminder "from day 10 ... and again at day 13" (line 141), i.e. measured from the last phone opening, not from "phone inactivity" detected as "no echoes from the phone". The plan then says "our session is always connected, so this should not trigger" about the 30-day rule, which assumes "inactive" means the device, not the person.
   Fix: base the day-10/day-13 reminders on the date the phone was last seen opening WhatsApp (from presence/`lastSeen` where visible), not on message silence. Move the 14-day and 30-day rules into one short paragraph and mark "what counts as idle" UNVERIFIED, as the note does. Drop the confident "should not trigger".

4. **[medium] The KMS cost claim is stronger than the note supports.**
   Plan 4.4: "One KMS key per agent would cost too much at hundreds of agents (VERIFIED, r12)."
   What the note says: r12 says only that "KMS has per-key monthly cost and per-request cost; one key per agent would be expensive at hundreds of agents" (r12-session-storage-security.md, line 150, VERIFIED). The word is "expensive", with no costed comparison, and the suggested design (per-agent data key wrapped by one shared key) is itself r12's recommendation.
   Fix: replace "cost too much" with "would add a per-key KMS charge for every agent" and label the *saving* as unmeasured until the AWS Pricing Calculator numbers in r13 are checked.

5. **[medium] "Every message ... is copied into our system within seconds" is not guaranteed.**
   Plan 1, step 2: "From then on, every message (one-to-one chats and groups) is copied into our system within seconds."
   What the notes say: r03 documents a session that reports `connection: 'open'` "while never receiving inbound messages" and says this "needs an inbound watchdog, not just a socket-level ping" (r03-baileys-reliability.md, line 12, VERIFIED, issue 2908). r02 line 59 adds that a removed-from-group event may never fire. So "every message, within seconds" is the goal, not a property of the system.
   Fix: soften to "every message should appear within seconds; a watchdog alarms when a connected session goes silent (4.12)".

6. **[medium] The sender-key issue is broader than the plan states.**
   Plan 4.6: "After the agent re-links, **group messages may fail to decrypt** in Baileys rc14 ... This is open issue #2884 with no fix yet (VERIFIED, r03)."
   What the note says: besides #2884, r03 reports "a related rc13/rc14 regression is reported in issue 2901: `getUSyncDevices` force-recreates sessions with every contact's phone on each send, and group sender keys then fail to decrypt" (r03-baileys-reliability.md, line 91, VERIFIED). That failure happens on *every send*, not only after a re-link, and r03's advice is "on group decrypt failures, do not loop retries because the open issue shows no repair path" (line 228).
   Fix: add issue #2901 and the "do not loop retries on group decrypt failure" rule next to the #2884 caveat.

7. **[medium] `cachedGroupMetadata` "prevents bans" is stated too strongly.**
   Plan 4.3 table: "`cachedGroupMetadata` | Redis cache, 5-minute expiry ... | The documented fix for group-send rate limits and bans"; plan 4.6 repeats "documented defence against rate limits and bans".
   What the note says: r02's wording is "Re-fetching the list on every send is the documented cause of rate limiting and bans. The fix is a `cachedGroupMetadata` callback" (r02-baileys-groups.md, line 8, VERIFIED). The primary source (r03 line 25) only says it prevents "redundant requests to WA & speed up msg sending". r02 also warns "`cachedGroupMetadata` with a 5-minute TTL can be stale: a message sent to a just-removed member still encrypts for them, and a just-added member may miss the first message" (line 165, UNVERIFIED).
   Fix: say "documented way to avoid redundant member-list requests, which the wiki names as a cause of rate limiting", keep "bans" out of the verified column, and add the staleness caveat.

8. **[medium] The `shouldIgnoreJid` row describes the documented fix but omits what the note warns strongest about it.**
   Plan 4.3: "`shouldIgnoreJid` | Status broadcast and newsletters only | Ignored chats are never decrypted and can never be recovered".
   What the notes say: r04 says returning true "also blocks decryption", so use it "only for hard-blocked JIDs such as `status@broadcast` and newsletters" and apply privacy filtering in our handlers instead (r04-baileys-history-labels.md, line 137, VERIFIED). The plan's wording is directionally right; the risk is that a reader will use it to enforce the privacy picker, which the note explicitly forbids.
   Fix: add "never use it for the agent's Private chats in 4.2; that filter runs in our own code before any INSERT (r04)".

9. **[medium] "Whichever note cites 8-digit etc" is fine, but the QR fallback caveat is missing.**
   Plan 4.2, step 3: "**We show an 8-digit pairing code.** ... A QR code is the fallback for agents at a laptop."
   What the note says: the code is 8 digits and is typed under Settings → Linked Devices → "Link with phone number instead", and the number must be "digits only with country code, no `+`, spaces, dashes" (r01-baileys-core.md, line 27, VERIFIED). But r01 also says the wiki "advises waiting for the `qr` field on `connection.update` before calling `requestPairingCode`, because the socket may not be ready immediately" (same line, VERIFIED), and r19 notes "`pairingRequested` ... is per-`connect()` call, so a reconnect loop can spam `requestPairingCode`" (r19-spike-gap-analysis.md, line 193).
   Fix: add one sentence to 4.2: wait for the first `connection.update` before requesting a code, and never re-request on every reconnect.

10. **[medium] The auth-state list drops a key type and understates the notes' warning.**
    Plan 4.4: "**What it contains:** account credentials plus a store of encryption keys: pre-keys, sessions with each contact, group sender keys, app-state keys, and the LID mapping, device lists and tokens that Baileys 7 needs (VERIFIED, r01, r12)."
    What the notes say: the keys r01/r12 name are `lid-mapping`, `device-list` and `tctoken` (r01-baileys-core.md, line 184, VERIFIED), and r01's own recommendation is to "Implement `AuthenticationState` with `creds` in one table and key-value rows for Signal keys, `lid-mapping`, `device-list` and `tctoken`" (line 221). The plan's own design in 4.4 point 1 (two tables, `wa_auth_creds` and `wa_signal_keys`) also leaves out the Signal `pickleKey`/binary creds handling that the note's BufferJSON warning is about.
    Fix: name the three key types exactly (`lid-mapping`, `device-list`, `tctoken`) and add, as r01 does, that a store missing them breaks group decryption (r02 line 168).

11. **[medium] The filter hides a legal footnote.**
    Plan 1: "WhatsApp's terms forbid unofficial clients and automated messaging."
    What the note says: r18 cites WhatsApp's Terms as banning "auto-messaging and unofficial clients" and says this "breaks the contract and the first exposure lands on the agent's account" (r18-uae-compliance.md, line 5, VERIFIED). The plan then says "The risk falls on the agent's own number", which is right, but drops r18's point that the claim is only the *first* exposure, and that the agent's acknowledgement in 4.2 step 1 is not a defence.
    Fix: add "the acknowledgement does not make it legal; it only proves the agent was told".

12. **[medium] The quoted research totals are not reproducible from any note.**
    Plan 2 table: "Research for this plan | **Done.** 20 notes, about 3,400 lines, 49 worker runs, about $1.04".
    What the notes say: no note states line counts, run counts or dollar spend. r19 is the only note with an estimate in the same style and it is explicitly a guess: "**10–14 developer-weeks** (our guess, UNVERIFIED)" (r19-spike-gap-analysis.md, line 7). A non-engineer reader will read "49 worker runs, about $1.04" as a measured cost.
    Fix: label the row "unmeasured" or delete the run count and cost, keeping "20 notes, done".

13. **[low] Wrong note for the memory figure.**
    Plan 4.3: "Memory per session is not published anywhere (UNVERIFIED, r06, r13)."
    What the note says: r06 states this directly — "No source in this comparison publishes megabytes per session" and gives "an UNVERIFIED estimate for planning: 50–150 MB RSS per Baileys or whatsmeow session" (r06-alternatives.md, line 104). r13 does not discuss per-session memory at all; it covers processes and proxies.
    Fix: cite r06 only, and optionally add r06's 50-150 MB planning estimate, labelled UNVERIFIED, so the reader knows the size of the guess.

14. **[low] The daily-recycle reason is credited to the wrong note.**
    Plan 4.3: "This bounds two known memory leaks in Baileys rc14 (VERIFIED issue #2806; r03)."
    What the notes say: #2806 (`AsyncLocalStorage` leak) is in r03, but "two" leaks is r19's count — the spike "on reconnect the old socket is never `end()`ed" (r19-spike-gap-analysis.md, line 49 and item 15), which r03 only describes as `sock.end(undefined)` being required. #2806 is one leak; the other is per-connection caches.
    Fix: say "bounds the #2806 leak (r03) and the per-socket caches that grew in the prototype (r19)".

15. **[low] The "requests are retried twice" sentence has no note support quoted.**
    Plan 4.3 (near the end): "**are retried twice per collection by Baileys; a stuck collection is alerted (VERIFIED, r04).**"
    What the note says: r04 does not describe a fixed retry count of two; it describes the 120-second stall timer (`HISTORY_SYNC_PAUSED_TIMEOUT_MS`) and the `paused` status (r04-baileys-history-labels.md, lines 18-19 and 144, VERIFIED). The "twice" figure is not in r04.
    Fix: drop "twice", or label it UNVERIFIED and point at the code in `vendor/baileys`.

16. **[low] "Baileys reports code 515, 'restart required', and we reconnect immediately" needs the pairing-code nuance.**
    Plan 4.2, step 4: "then forces one reconnect. This is normal: Baileys reports code 515, 'restart required', and we reconnect immediately (VERIFIED, r01, r03)."
    What the note says: r03 line 56 says 515 is "Expected right after a successful QR or pairing-code link" and "Reconnect immediately with no backoff and reset nothing" (VERIFIED). That matches. The gap is that the plan's 4.11 table says "Reconnect immediately, no delay" but omits "reset nothing", which is the part that matters for the backoff counter.
    Fix: add "and reset nothing" to both places.

17. **[low] The "30-day idle rule" confidence.**
    Plan 4.2: "**30-day idle rule:** a linked device idle for 30 days is disconnected (VERIFIED, r07). Our session is always connected, so this should not trigger."
    What the note says: the rule is VERIFIED, and r07's own inference that staying connected keeps us inside it is "UNVERIFIED" (r07 line 140). See also issue 3 above.
    Fix: move the second sentence into the UNVERIFIED column.

18. **[low] Confusing for a non-engineer.**
    Plan 4.4 point 3: "every value is encrypted with AES-256-GCM using a per-agent data key. That key is itself encrypted (\"wrapped\") by one shared AWS KMS key".
    What the note says: this is r12's recommendation, correctly numbered (r12 line 165). But a non-engineer cannot tell what "wrapped" buys. r12 also warns "KMS key rotation does not re-encrypt existing data or fix a leaked data key" (r12 line 149, VERIFIED), and the plan never repeats it.
    Fix: one plain sentence ("two locks: one key per agent, a second key in AWS that locks the first") plus a note that rotating the KMS key does not re-encrypt old rows.

19. **[low] The 4 for linking uses "the agent should log one out first" — correct, but the slot arithmetic is UNVERIFIED in the note.**
    Plan 4.2, step 1: "it uses one of their 4 device slots, so if they already have 4 devices they should log one out first".
    What the note says: "up to four devices at a time" in addition to the phone is VERIFIED, but that Web and Windows/Mac count toward the four is "UNVERIFIED (inference ...)" (r07-linked-devices.md, line 12). The plan is right in practice but should not be read as a verified count of "slots".
    Fix: keep the advice, add "we believe WhatsApp Web and desktop apps use these slots; UNVERIFIED".

20. **[low] Minor internal contradiction on where the tool's view of "idle" comes from.**
    Plan 4.2 says phone inactivity is only guessable from "no echoes from the phone"; plan 4.3's watchdog and 4.11 say "our session is always connected". A reader cannot tell which is measured. r07's rule is about the *phone* opening WhatsApp, not about our socket being up (r07 line 9).
    Fix: state plainly that we cannot see the phone's app activity, so the reminder is a backup and the 401 event is the real signal.

## Checked and correct

- **Four linked devices plus the phone.** Plan 4.1 "WhatsApp supports up to **4 linked devices** per account besides the phone (VERIFIED, r07)" matches r07's "Up to four linked devices" and "up to four other nonphone devices" (r07, lines 8, 20-22, VERIFIED).
- **Each device gets its own copy.** Plan 4.1 "every message is encrypted separately for each device, so our session receives its own copy (VERIFIED, r07)" matches r07 "Every device has its **own identity key**, and messages are encrypted **individually per device** (\"client fan-out\")" (r07, line 11) and r01 line 181 on key fields.
- **Phone every 14 days.** Plan 4.1 "It also needs the agent's phone to come online at least every 14 days (VERIFIED, r07)" matches r07 line 9 verbatim.
- **Pairing code is 8 digits, digits-only input.** Plan 4.2 steps 2-3 match r01's "show the returned 8-digit code" and "digits only with country code, no `+`, spaces, dashes" (r01, line 27, VERIFIED).
- **Desktop identity gets more history.** Plan 4.2 "a desktop identity also receives more history than a mobile one (VERIFIED, r01, r07)" matches r01 line 31 ("desktop identities (macOS, Windows) receive significantly more history than mobile ones") and r04 line 21.
- **Device name display is UNVERIFIED.** Plan 4.2 "Exactly how WhatsApp displays the name is UNVERIFIED" is consistent with r01's wording (the docs say the browser string "is also the name shown" but the exact default tuple is UNVERIFIED, r01 line 31).
- **`sendMessage` appears on all devices.** Plan 4.1 "The message goes out from the agent's number and appears on all the agent's devices (VERIFIED, r01)" matches r01 line 19 for the function and line 41 for groups; r01's send section describes the single `sendMessage(jid, content, options)` entry point (r01, lines 19 and 123).
- **Retry delay and defaults.** Plan 4.3 `retryRequestDelayMs` 250 ("Documented default") matches r03 line 23; `keepAliveIntervalMs` / `connectTimeoutMs` / `defaultQueryTimeoutMs` 30,000 / 20,000 / 60,000 matches r03 lines 30-32 exactly.
- **`maxMsgRetryCount` 5.** Plan 4.3 says 5; r03 line 24 says "The official example page uses 5" (VERIFIED). Correct, though "Documented default" would be overstated — the plan does not say that, so it is right.
- **`markOnlineOnConnect: false`.** Plan 4.3 "Otherwise the agent's phone stops getting notifications" matches r03 line 29 and r01 line 167.
- **`getMessage` failure text.** Plan 4.3 "clients see \"this message can take a while\"" matches r03 line 9 and line 95 word for word.
- **Bulk sends banned, not reliability.** Plan 4.3's `getMessage` framing (not retries) matches r03 lines 8-9; and the plan does not claim Baileys retries automatically, matching r03 line 79 ("reconnect ... stay up in a disconnected state").
- **`emitOwnEvents` keeps phone sends on the same path.** Plan 4.3 "Our own sends are stored through the same path" matches r03 line 27.
- **`await` semantics of `ev.process`.** Plan 4.3 "delivers every event from one \"tick\" together" matches r03 line 111 ("recommend `ev.process` so a tick's events are handled together") and r01 line 84.
- **Two readiness states.** Plan 4.3 "`receivedPendingNotifications` ... Anything before that is treated as backfill (VERIFIED, r03)" matches r03 line 42 and line 40 (five phases).
- **Disconnect codes.** Plan 4.11's 515 / 428 / 408 / 440 / 401 / 403 / 500 / 411 values match r03 lines 50-57 (and 515/428/408/440/401/403/500/411 appear there); r03's "ten codes" (line 10) is consistent with the plan listing eight and omitting the two the plan treats elsewhere.
- **440 is "another copy of the login".** Plan 4.11 "Another copy of this login connected ... it is probably our bug" matches r03 line 53 ("the same auth dir started twice, or deploy overlap").
- **401 handling.** Plan 4.11 "mark the session `needs_relink` ... Never exit the process" matches r03 lines 54 and 79.
- **500 / #2899.** Plan 4.11 "some stream errors are mislabelled as this, issue #2899" matches r03 line 55 exactly.
- **Backoff numbers labelled UNVERIFIED.** Plan 4.11 "Starts at 1 second, doubles, caps at 60 seconds, then 5 minutes after 5 straight failures ... (numbers are our design, UNVERIFIED)" matches r03 lines 67-68, which are UNVERIFIED in the note and labelled so in the plan.
- **Backoff reset after 60 s.** Plan 4.11 "The failure counter resets only after the connection has stayed up for 60 seconds" matches r03 line 68.
- **#2908, #2913, #2917.** Plan 4.12's three open issues and their symptoms match r03 lines 142 and 166-168 exactly.
- **#2806 and the daily recycle.** Plan 4.3's recycle "to bound the #2806 leak" matches r03 line 158 and r03 line 227 ("Recycle sockets daily"), even though the plan's "two leaks" count is wrong (issue 14).
- **`sock.end()` before reconnect.** Plan 4.3 "the old socket is closed with `sock.end()` and its listeners removed. The prototype forgets this" matches r19 item 15 (line 49) and r19's exact fix (line 143, "`sock.end(undefined)` the old socket on every reconnect").
- **Prototype = 5 of ~22.** Plan 2 "about 5 of the roughly 22 capabilities" matches r19 line 5 verbatim ("covers 5 of the ~22 capabilities").
- **Prototype unsafe.** Plan 2 "no password, so a web page could make it send messages" and "logs message text in plain files" match r19 line 29 (no authentication, `no-cors` fetch from any web page) and line 37 (`data/events.jsonl` plaintext) plus line 59 (`useMultiFileAuthState` plaintext).
- **`fetchMessageHistory` 50.** Plan 4.5 "50 per request" matches r04 lines 7 and 119 exactly ("50 per call", "capped at 50 messages per request").
- **History one-shot.** Plan 4.5 "History cannot be re-requested wholesale; only app-state can be resynced" matches r04 line 120.
- **History chunk types and event shape.** Plan 4.5 "initial bootstrap, recent, full, on-demand, push names ... `messaging-history.set` ... `isLatest`" matches r04 lines 7, 13 and 16.
- **120-second stall constant.** Plan 4.5 "A pause longer than 120 seconds (Baileys' own constant)" matches r04 line 19 (`HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120_000`).
- **History length is UNVERIFIED.** Plan 4.5 "How many months or messages is **not published** (UNVERIFIED, r04, r19)" matches r04 line 20 and r19 line 236.
- **`groupFetchAllParticipating()` shape.** Plan 4.6 lists name, description, owner, settings, size, participants, disappearing timer, invite code and parent community; r02 lines 41-43 list `restrict`, `announce`, `memberAddMode`, `joinApprovalMode`, `linkedParent`, `size`, `participants`, `ephemeralDuration`, `inviteCode` (VERIFIED).
- **Four group events.** Plan 4.6 "four events" matches r02 line 7 (`groups.upsert`, `groups.update`, `group-participants.update`, `group.join-request`).
- **Group sender is `participant`, a LID.** Plan 4.6 matches r02 line 9 ("the participant is usually a LID ... with the phone-number JID available in `participantAlt`") and r01 line 181.
- **Announcement-only groups.** Plan 4.6 "`announce`" and "read-only" matches r02 line 41 and line 184 (VERIFIED field).
- **Group pacing numbers labelled UNVERIFIED.** Plan 4.6 "one send per group every 3-5 seconds ... (numbers UNVERIFIED)" matches r02 line 186 exactly.
- **LID to PN only for known pairs.** Plan 4.6 "can only be turned into a phone number if WhatsApp has already shown us the pair (VERIFIED, r02)" matches r02 line 167 and r01 line 182.
- **`inviteCode` as a secret.** Plan 4.6 matches r02 line 43 and line 180 (`invite_code_encrypted`).
- **`announce`/removal has no dedicated event.** Plan 4.6 "no reliable event for \"the agent was removed\" (UNVERIFIED, r02)" matches r02 line 59 and line 172, both UNVERIFIED in the note.
- **Cloud API groups are not the reason for Web.** Plan 1 "its Groups API only creates new invite-only groups of at most 8 people, and it is not available at all for numbers that keep the WhatsApp Business app" matches r02 lines 10 and 149-154 ("max 8 participants", "groups are not available for WhatsApp Business app numbers"), with the negative claim marked UNVERIFIED in r02 line 154.
- **`cachedGroupMetadata` + `userDevicesCache` in 4.3.** Plan 4.3's `userDevicesCache` "fewer device-list lookups per group send" matches r02 line 87 ("a USync query ... unless the device list is cached") and line 182.
- **Auth store design.** Plan 4.4's `SignalKeyStore` `get`/`set`/`clear`, Postgres tables, `BufferJSON`, `makeCacheableSignalKeyStore` per process, AES-256-GCM data key bound to agent id, and RLS on `wa_auth_creds`/`wa_signal_keys` all match r12 lines 162-166 and 146 one-for-one.
- **Restore rule.** Plan 4.4 "restoring an old backup ... break a session ... ask the agent to re-link" matches r12 line 152 and line 169.
- **Re-link is a fresh identity.** Plan 4.4 point 7 matches r07 line 144 and r07 line 143 (401/500/403 → unlinked state).
- **`shouldIgnoreJid` is a CPU saver only.** Plan 4.3's "Ignored chats are never decrypted and can never be recovered" matches r03 line 26 and r04 line 137.
- **Version pinning.** Plan 4.3 matches r03's concern that new Web versions break bundled formats — r03 line 19-33 shows all defaults are read from pinned vendor files, and r19 line 7 praises the spike's capped backoff. (No single sentence says "newer versions break formats"; the honest label would be UNVERIFIED — see Missing.)

## Missing from the plan

- **`shouldSyncHistoryMessage` override** (r04 line 22): without it, full-history chunks are skipped. This is the single biggest omission in 4.5.
- **`unavailable` presence.** r01 recommends "send `unavailable` periodically" alongside `markOnlineOnConnect: false` (r01 line 167 and line 226), because presence expires in about 10 seconds. The plan mentions `markOnlineOnConnect: false` but never the periodic `unavailable`.
- **Presence expiry for typing.** r01 line 167 says presence "expires after about 10 seconds"; plan 4.10 mentions the 10-second refresh but 4.3 does not list presence as a socket concern, so a reader of 4.1-4.6 cannot see it.
- **`lid-mapping`, `device-list`, `tctoken` key types** named exactly, plus the warning that a store missing them "breaks group decryption" (r01 line 184, r02 line 168).
- **Issue #2901** (group sender keys fail after every send, r03 line 91) and the rule not to loop retries on group decrypt failures (r03 line 228).
- **The `cachedGroupMetadata` staleness caveat** (r02 line 165).
- **r01's recommendation to model identities LID-first in 4.5-4.6.** The plan's `persons` table appears only in 4.7, outside my sections; 4.5-4.6 should at least point to it when it says group members "may never be known".
- **Contact rows in groups:** r02 line 166 notes names come from `notify`/`Contact.name` "which are whatever the member set", so agents may see wrong or blank names. Plan 4.6 does not say this.
- **`fetchAccountReachoutTimelock()` and `message-capping.update`** as group-send pause triggers (r02 line 186, r01 line 116). Plan 4.6 lists pacing but not these two signals; they belong with 4.13 but should be referenced from 4.6.
- **r08's reachout timelock as the *first* response, not a ban** — error 463 to cold contacts, lifting at `timeEnforcementEnds`, and that 463 can hit warm contacts too (r08 lines 24, 89). Section 1 says "can restrict or ban" but does not explain the restriction state.
- **r18's footnote under the "human approval" claim.** r18 labels the anti-ban/spam/legal answer "UNVERIFIED" for the approval design (r18 line 163). Plan 1 says it "makes everything else defensible" with no label.
- **r18's lawyer step:** "Hire a UAE data-protection lawyer before paid launch" (r18 line 167), and that group-mirroring consent is "UNVERIFIED" (r18 line 147). Plan 4.6 refers to section 12 but the reader of 4.6 should see that the lawful basis is unknown.
- **`shouldIgnoreJid` cannot carry the privacy filter**; r04 line 137 says the privacy gate must run in our handlers.
- **r19's re-pricing warning:** the production connector is "10–14 developer-weeks ... (our guess, UNVERIFIED)" against the old 6-10 week plan (r19 line 7 and line 259). Section 2 does not repeat this.
- **r12's warning that LID mapping/`processedHistoryMessages` grow `creds` on every save** (r12 line 39), which matters if 4.5 keeps history.
- **r13's fail-closed rule for proxies** — "if the proxy record exists but the agent cannot be built, refuse to connect, because a silent direct connect leaks the datacenter IP" (r13 line 109). Plan 4.3 lists `agent`/`fetchAgent` but not the fail-closed rule.
- **r07's "re-check these rules quarterly"** (r07 line 150), the right home for the 14-day and 30-day rules that the plan states as fixed.
