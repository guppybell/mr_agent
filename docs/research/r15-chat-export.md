# r15 — Importing WhatsApp "Export chat" files: seeding history and learning the agent's writing style

Scope: what an export file contains, how it is encoded per phone platform, language and region, what it lacks, how Advanced Chat Privacy blocks it, how to parse it with the npm library `whatsapp-chat-parser`, how to match and de-duplicate it against a live chat mirrored through the Baileys (WhatsApp Web linked-device) connection, how to mask personal data, and where UAE data-protection law bites. Local sources are `vendor/baileys/` (Baileys 7.0.0-rc14 types, our launch channel per decision 1), `context/BUILD-PLAN-v3.md` and `context/wa-connector-spike.ts`. Web sources are read directly with the URL fetch tool.

## Summary

An "Export chat" is a convenience on the phone: WhatsApp builds a ZIP (iOS and Android) or a plain text bundle that contains a text transcript `_chat.txt` and, optionally, the media files those messages reference VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=en&cms_platform=iphone). WhatsApp says the file "can't be re-imported" into WhatsApp because it is "a text file and not a backup file", and on Web the export is a ZIP without media VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=en_US&cms_platform=web). The transcript is a human-readable log, not structured data: every line is a locale-formatted timestamp plus an author name or a system sentence VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts). It carries no message ids, no phone numbers, no seconds on older exports, no delivery receipts and no labels, so it can seed prose and past context but never replaces the live mirror.

For Mr. Agent the export is a **cold-start and style-corpus tool, not the message store**. A WhatsApp Web (Baileys) link already receives history sync push and can page older messages back with `fetchMessageHistory` VERIFIED (vendor/baileys/lib/Utils/history.d.ts, vendor/baileys/README.md). Exports are still needed when (a) history sync was not enabled or was cut short, (b) the agent's archived folders or older chats never come back through sync, or (c) we run the planned "default" mode where we deliberately avoid a full mirror and only want read-only history and a style sample VERIFIED (context/BUILD-PLAN-v3.md). Every export we accept must be treated as a document containing third-party personal data, so it needs a lawful basis, masking, short retention and an audit trail under UAE PDPL-style rules.

## Findings

### 1. What a chat export actually is (Android vs iOS vs desktop)

- On **iOS**, the flow is: open the chat, tap the contact or group name, tap "Export chat", then choose "With all media", "With selected media…" or "Without media", then pick a share target such as Message, Save to Files or Notes; WhatsApp states the result is a ZIP file VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=en&cms_platform=iphone).
- iOS adds "view once messages will not be exported" to the note block, alongside "can't be re-imported" VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=en&cms_platform=iphone).
- On **Android** the flow is: open the chat, tap the menu, tap "More > Export chat", tap "Without media" or "Include media", then choose a share target such as Quick Share, Gmail or Chat VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=ml_IN&cms_platform=android). The same page served for `ar` shows the Arabic labels "بلا وسائط" (without media) and "تضمين الوسائط" (include media) VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=ar&cms_platform=android).
- Android's "Include media" does not send the whole archive right away: WhatsApp adds "the most recent media sent" as attachments to the share sheet VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=ml_IN&cms_platform=android). That is a practical gotcha; an agent who picks "Include media" and emails the result may still receive a partial media set.
- On **WhatsApp Web / Desktop**, the menu offers "Export chat", a scope choice "All messages" or "Custom date range", then "Export"; the result is a ZIP with no media, and "View once and disappearing messages won't be exported" VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=en_US&cms_platform=web). For Mr. Agent this is the easiest path: it needs no phone and can be scoped to a date range.
- The desktop/web page is served for Windows and Mac too from the same help article (tabs Android, iOS, Web, Windows, Mac) VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=en_US&cms_platform=web). Whether the Windows and Mac apps produce a different internal file name than the web build is UNVERIFIED.
- The transcript file is conventionally named `_chat.txt` on both mobile platforms; the library's own Node example reads a file called `_chat.txt` VERIFIED (https://unpkg.com/whatsapp-chat-parser@4.0.2/README.md). The exact naming WhatsApp uses on each current app version (for example a leading space before `_chat.txt`, or a `.txt` with the chat name) is commonly reported but not stated in any page we read: UNVERIFIED.
- WhatsApp's own help page never names the transcript file, so do not hard-code the name; find the single `*.txt` entry inside the archive. UNVERIFIED (inference).
- Media entries in an "include media" export sit next to the transcript and are named like `00000042-PHOTO-2020-06-07-15-13-20.jpg`, which is also the example the parser docs use for an attachment line VERIFIED (https://unpkg.com/whatsapp-chat-parser@4.0.2/README.md). Audio is similarly prefixed (for example `PTT-` for push-to-talk voice notes): UNVERIFIED.
- The media naming scheme is not documented by WhatsApp; web tutorials describe it, and we could not open those pages here, so treat it as a hint and always read the real name from the placeholder line UNVERIFIED.
- No cap on archive size or message count appears on the help pages we read VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=en_US&cms_platform=web). Share targets impose their own caps (email attachment limits, for example 25 MB on Gmail) and those are outside WhatsApp; the practical number for us must be measured, not assumed UNVERIFIED.
- A group export contains every participant's messages, not only the agent's; the transcript therefore holds other people's personal data by design VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=en&cms_platform=iphone, which offers group chats for export).

### 2. Line format: how a message line looks and how the parser detects it

- The parser recognises a "message start" line with one shared regex: an optional leading U+200E or U+200F, an optional `[`, a date of three numeric groups separated by `-`, `/` or `.`, then a comma or dot, optional non-digit characters, a time of `hh:mm`, `hh:mm:ss` or `hh.mm`, an optional AM/PM marker, an optional `]`, then either ` - ` or `:` and a space VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts).
- A line that matches this shape **and** then `author: text` is a normal message; the same shape **without** an author is treated as a system message with `author: null` VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts).
- Any line that matches neither is appended to the previous message with a newline, which is how multi-line messages survive; a leading orphan line with no previous message is silently dropped by `makeArrayOfMessages` VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts).
- Therefore multi-line messages keep their internal line breaks, but the parser cannot tell a deliberate line break from a wrapped line, and an orphan first line (for example an export whose first message body starts before any header) is lost. UNVERIFIED (reading of the code).
- **Day/month order:** if `daysFirst` is not passed, the parser infers it with three heuristics all reading the numeric date parts: any day value above 12 means days first; a strictly decreasing day or month sequence across a year means the other order; and whichever component changes more often over the chat wins. If all three heuristics fail, it defaults to days first VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/date.ts).
- The year is moved to the end by picking the longest of the three date parts, so `31/12/24` and `12/31/2024` both resolve correctly, and two-digit years are padded to the 2000s range VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/date.ts).
- **12h vs 24h:** the AM/PM part is detected as `a.m.`, `pm`, `p. m.` and similar; `normalizeAMPM` strips every character that is not a, p or m and upper-cases it; `convertTime12to24` maps `12 AM` to `00` and adds 12 for PM VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/time.ts).
- That AM/PM stripping rule is exactly why U+202F (narrow no-break space), which WhatsApp puts between the time and `AM`/`PM` in some locales, does not break parsing: the regex allows any non-digit characters between the time and the AM/PM group, and the normaliser only keeps letters VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts, https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/time.ts).
- The library has a past fix for a non-breaking space in the AM/PM portion of a date (release 3.1.2, issue 224), which confirms this is a real export variant VERIFIED (https://github.com/Pustur/whatsapp-chat-parser/releases).
- **Invisible characters:** the parser tolerates U+200E (left-to-right mark) and U+200F (right-to-left mark) only **before** the date. U+202A–U+202E and U+2066–U+2069 bidi controls and U+FEFF are not stripped by the shared regex, so a line that starts with them would be misread as a continuation; whether WhatsApp really emits those in `_chat.txt` is UNVERIFIED.
- **Arabic text:** the regex runs with the `i` flag and no Unicode property escapes, and the author group is "any characters, lazily, up to a colon plus space", so an Arabic name works, but a name containing a colon could split wrongly. UNVERIFIED (code reading).
- **Arabic-Indic digits (٠١٢٣٤٥٦٧٨٩, U+0660–U+0669) and Extended Arabic-Indic digits (۰۱۲۳۴۵۶۷۸۹, U+06F0–U+06F9):** the date and time groups use `\d`, which in JavaScript without the `u` flag matches only ASCII 0-9, so a line whose date is written in Arabic-Indic digits will **not** match and will be glued onto the previous message VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts) and UNVERIFIED as to whether WhatsApp writes Arabic-Indic digits in an `ar` locale export.
- Practical consequence: for an Arabic-locale UAE agent, pre-normalise digits (map U+0660–U+0669 and U+06F0–U+06F9 to ASCII) before parsing, and re-check the first 50 parsed messages by eye. UNVERIFIED (our design inference).
- **Month names and other formats:** a transcript that uses spelled-out months or a locale-order date with a different separator still fits the three-number regex only if the parts are numeric. Formats that do not match are silently merged. UNVERIFIED.
- **Sorting:** the docs warn that exports may contain messages out of chronological order ("likely due to connection issues") and that the parser does not reorder them; we must sort by parsed date, and within equal timestamps keep file order VERIFIED (https://unpkg.com/whatsapp-chat-parser@4.0.2/README.md).
- **Timezone:** the parser builds `new Date(year, month-1, day, h, m, s)` with the **server's** local time zone. On a UTC container (our AWS me-central-1 hosts run UTC), an export written in Gulf Standard Time (UTC+4) will land 4 hours early unless we either run the parse in a `Asia/Dubai` zone or add the offset afterwards VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts). The library's own test command pins `TZ=UTC` for reproducibility VERIFIED (https://unpkg.com/whatsapp-chat-parser@4.0.2/package.json).
- **Seconds:** the regex accepts an optional third time component, so exports that include seconds parse; exports without seconds get `00` from `normalizeTime` VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/time.ts). Whether current Android and iOS exports include seconds is UNVERIFIED; samples we cannot fetch suggest phone exports omit them and desktop exports may include them UNVERIFIED.

### 3. System messages, deletions, edits and media placeholders

- There is no special handling of system-message text: anything shaped like a timestamp with no `author: ` becomes `{ author: null, message: <rest of line> }`, and a system sentence that happens to contain a colon will be misread as a normal message by a naive second pass VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts).
- Typical system sentences seen in exports include group creation ("You created group"), participant added or left, subject changes, number changes, encryption notices, pinned messages, and call lines with duration. Their exact wording is locale-specific, so we must match on patterns, never on English strings. UNVERIFIED.
- **Deleted messages:** WhatsApp writes a sentence like "This message was deleted" for the deleter, and "You deleted this message" for others in recent versions; the export keeps that sentence as the message body and the original content is gone. UNVERIFIED (wording from memory; no page we read states it).
- **Edited messages:** an edited chat shows "This message was edited" under the body in the app. Whether the export log includes an edit marker, and whether it includes the original or the edited text, is not documented in any page we read: UNVERIFIED. Treat edits as: keep the text as exported and do not claim it is final.
- **Media placeholders:** the parser's attachment regex accepts either the new form `<attached: file.ext>` or an older form `file.ext <…>` / `file.ext (…)`, and stores only `{ fileName }` when `parseAttachments: true` VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts, https://unpkg.com/whatsapp-chat-parser@4.0.2/README.md).
- The placeholder text itself is locale-specific (English "image omitted", "video omitted", "sticker omitted", "GIF omitted", "audio omitted", "document omitted"; Arabic equivalents). The parser does not translate them and no page we read lists them, so build our own placeholder table per language. UNVERIFIED.
- **With "without media"**, placeholders appear and no files exist; with media, the file name in the placeholder matches a file in the ZIP on newer versions, but the classic `MEDIA-…` and `IMG-…` names do not always match, which is why releases 3.1.3, 3.2.2, 4.0.0 and 4.0.2 all touched attachment parsing VERIFIED (https://github.com/Pustur/whatsapp-chat-parser/releases).
- A placeholder line is still usable for style learning (it says "the agent answered with an image"), but it is useless for facts. UNVERIFIED.

### 4. What is missing from an export

- **No message ids.** WhatsApp's own `WAMessageKey.id` is the identity used by Baileys and by our mirror VERIFIED (vendor/baileys/lib/Types/Message.d.ts). The transcript has no id column at all, so matching must be heuristic.
- **No phone numbers on iOS-style exports.** iOS prints the contact's saved **display name** in the author field, not the number. Android exports are often reported to print names too when saved, and numbers only for unsaved contacts. Selecting a chat by its own name in the export does not give us the JID; that is the whole reason to pair the export with the Baileys connection. VERIFIED for the name-in-author-field behaviour (parser docs show `author: 'Luke'`), UNVERIFIED for the platform rule.
- **No seconds** in phone exports (see section 2) UNVERIFIED.
- **No receipts:** delivery, read and play receipts are UI state, not text; the export has none. Only our live Baileys mirror sees `messages.update` receipts VERIFIED (vendor/baileys/lib/Types/Events.d.ts, which defines message update events).
- **No labels or tags:** WhatsApp Business labels live in encrypted app-state and appear only through Baileys label events, never in a text export VERIFIED (research/r04-baileys-history-labels.md, vendor/baileys/lib/Types/Label.d.ts).
- **No reactions, quotes as references or reply links**, only their rendered text if the export renders them; the reply context ("replying to X") is not structured. UNVERIFIED.
- **No participants list with numbers** for groups: only display names that appear in messages UNVERIFIED.
- **No contact cards** with phone numbers, no call logs with numbers, no location coordinates as data (only a rendered map link or placeholder) UNVERIFIED.
- **No encryption or signing:** a plain `.txt` inside a ZIP can be edited by anyone; it is not a legal proof of what was said UNVERIFIED (inference).
- **Disappearing and view-once messages are excluded by design** on both mobile and web export paths VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=en_US&cms_platform=web, https://faq.whatsapp.com/1180414079177245?locale=en&cms_platform=iphone).

### 5. Advanced Chat Privacy: it blocks export and blocks AI use

- WhatsApp launched "Advanced Chat Privacy" in April 2025: one toggle that blocks others from exporting chats, blocks auto-download of media, and blocks using messages for AI features VERIFIED (https://blog.whatsapp.com/introducing-advanced-chat-privacy).
- It is enabled per chat from the chat-name screen and it ships on the latest app versions to everyone VERIFIED (https://blog.whatsapp.com/introducing-advanced-chat-privacy).
- EFF confirms the three effects: it "Blocks anyone in the chat from exporting the chats", disables auto-downloading media, and disables some Meta AI features; it also confirms the setting is off by default and is **per chat** VERIFIED (https://www.eff.org/deeplinks/2025/09/what-whatsapps-advanced-chat-privacy-really-does).
- Any participant can toggle it, which limits its usefulness; a group admin can lock it by removing "Edit Group Settings" permission from group members; in one-to-one chats there is no way to stop the other person toggling it, and a notice appears in the chat when it changes VERIFIED (https://www.eff.org/deeplinks/2025/09/what-whatsapps-advanced-chat-privacy-really-does).
- For Mr. Agent this is a **hard product rule**: when the toggle is on, the user cannot export, and WhatsApp's own language ties the same switch to "AI features", so importing that chat for style learning is against the user's expressed intent even when the bytes are available to us through the Baileys link. Detect the toggle state where the protocol exposes it (UNVERIFIED as to whether Baileys surfaces it in history sync or app-state) and refuse to train on or ingest such a chat.
- The viral claim that without the toggle Meta reads your chats is false; chats between people stay end-to-end encrypted, and only what is sent to Meta AI (an `@Meta AI` mention or the opt-in "Summarize" feature) leaves the encrypted side VERIFIED (https://www.eff.org/deeplinks/2025/09/what-whatsapps-advanced-chat-privacy-really-does).
- An export we parse is no longer end-to-end encrypted: it sits on the agent's phone and then in our S3 bucket, where WhatsApp's protection does not follow it. UNVERIFIED (inference from the format).

### 6. The npm library `whatsapp-chat-parser`

- Package `whatsapp-chat-parser`, version 4.0.2, licence **MIT**, author Loris Bettazza, `type: module` with CommonJS and ESM builds (`dist/index.cjs`, `dist/index.js`) and bundled types `dist/index.d.ts`, engine `node >= 8.0.0` VERIFIED (https://unpkg.com/whatsapp-chat-parser@4.0.2/package.json).
- Licence MIT is stated on the repo and in the package metadata, so commercial use in our SaaS is allowed with attribution in our notices VERIFIED (https://github.com/Pustur/whatsapp-chat-parser).
- API: one main call, `parseString(string, [options])`, synchronous, returning an array of `{ date, author, message }`, where `author` is `null` for system messages and an optional `attachment: { fileName }` when attachments are parsed VERIFIED (https://unpkg.com/whatsapp-chat-parser@4.0.2/README.md).
- Options are exactly two: `daysFirst` (Boolean, default undefined = infer) and `parseAttachments` (Boolean, default `false`) VERIFIED (https://unpkg.com/whatsapp-chat-parser@4.0.2/README.md).
- In 4.0.0 the API changed: `parseStringSync` was renamed to `parseString`, the old asynchronous `parseString` was removed, and system messages now get `author: null` instead of the string "System"; types are exported VERIFIED (https://github.com/Pustur/whatsapp-chat-parser/releases/tag/4.0.0).
- 4.0.0 also ships ESM, CJS and a browser build, all minified, and moved tests to Vitest and bundling to tsup VERIFIED (https://github.com/Pustur/whatsapp-chat-parser/releases/tag/4.0.0).
- 4.0.2 fixed the attachment regex to match more formats; 3.1.2 fixed a non-breaking space in the AM/PM part; 3.2.1 fixed date digits sorting wrongly VERIFIED (https://github.com/Pustur/whatsapp-chat-parser/releases).
- The parser does not fetch files or unzip archives; we must unzip ourselves and pass UTF-8 text VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/index.ts).
- `parseString` splits on `\r\n`, `\r` or `\n`, so Windows and Unix line endings both work VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/index.ts).
- Maintenance status: the project is active (217 stars, 39 forks, 6 open issues, 2 open pull requests at read time, 785 commits), and 4.0.2 is the latest release VERIFIED (https://github.com/Pustur/whatsapp-chat-parser, https://github.com/Pustur/whatsapp-chat-parser/releases). The help centre page in the repo still links to the Android and iPhone backup articles, so the maintainer follows WhatsApp's flow VERIFIED (https://unpkg.com/whatsapp-chat-parser@4.0.2/README.md).
- The library has no Arabic-Indic digit handling, no placeholder dictionary, no time-zone option and no message ids: all four are our work VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts). "No placeholder dictionary" is a reading of the code: the parser returns the placeholder text verbatim as `message`. UNVERIFIED as an explicit design statement.

### 7. Exports versus the Baileys history mirror — when each wins

- A linked device gets an initial history sync pushed from the phone, processed by Baileys into a `messaging-history.set` event carrying `chats`, `contacts`, `messages`, `lidPnMappings`, `syncType`, `progress` and `isLatest` VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Utils/history.d.ts).
- That event is "reverse chronologically sorted", and a companion `messaging-history.status` event reports per-sync-type `complete` or `paused`, with `explicit` telling us whether the server sent progress 100 VERIFIED (vendor/baileys/lib/Types/Events.d.ts).
- Older messages can be requested later, up to 50 per call, with `sock.fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestamp)`, and they arrive through the same `messaging-history.set` path VERIFIED (vendor/baileys/README.md).
- More history is available when the socket sets `syncFullHistory: true`, and the README suggests a desktop browser string such as `Browsers.macOS('Desktop')` to "receive more message history" VERIFIED (vendor/baileys/README.md).
- `shouldSyncHistoryMessage` in `SocketConfig` lets us filter which history notifications are processed, which is the hook for privacy filtering; its default processes all VERIFIED (vendor/baileys/lib/Types/Socket.d.ts).
- Messages from history sync are real `WAMessage` objects with keys (ids), timestamps in epoch seconds, sender JIDs, push names, quoted `contextInfo` and reaction payloads, so they are strictly richer than an export VERIFIED (vendor/baileys/lib/Types/Message.d.ts).
- Exports add value in exactly these cases: (a) the agent linked late and the sync window is short, (b) chats WhatsApp chose not to sync (very old, archived or excluded), (c) the "default" no-mirror mode in which we want read-only history only, (d) an agent who does not want a Web session at all, and (e) media that expired from WhatsApp's servers but still exists on the phone, where an "include media" export is the last copy. Claim (c) is the plan's own stated rationale VERIFIED (context/BUILD-PLAN-v3.md), the rest is UNVERIFIED reasoning.
- Nothing in the pages we read promises how far back sync goes; the BUILD-PLAN v2 text says Meta's Cloud API sync covers about six months within 24 hours of signup, which is a different mechanism. Treat the Baileys window as unknown until measured. UNVERIFIED.
- If both sources exist, prefer the live mirror as the source of truth (ids, receipts, real senders) and use the export only to fill gaps and to build a pure-agent prose sample. UNVERIFIED (design decision).

### 8. Matching an export to a live chat

- The export identifies the chat only by display name (file name and header lines). The reliable key is therefore **the agent's own JID plus time overlap**: an export is one chat, so if the agent selects the chat whose name we already know from `chats` in history sync, and the transcript's first and last timestamps fall inside the phone-side history, we can pick the candidate chat whose mirrored messages best overlap. UNVERIFIED (our algorithm; no source prescribes one).
- Cheap disambiguators to score candidates: number of exact text matches, author-name matches against `pushName` from contacts, ordering agreement, and media file-name overlap. UNVERIFIED.
- Make the agent confirm the match in the UI ("We matched this file to the chat with <name> / <number>; is that right?") before importing; a wrong auto-match merges a client's chat into another client's record.
- If the agent has no mirror yet (default mode), ask them to also tell us the chat's phone number or group id, because the export cannot give it. UNVERIFIED.

### 9. De-duplicating export messages against the mirror

- The mirror's primary key per message is `(remoteJid, id, fromMe)`, the `WAMessageKey` triple Baileys uses everywhere VERIFIED (vendor/baileys/lib/Types/Message.d.ts). The export has no id, so build a **content fingerprint**: `sha256` over normalised text plus minute-truncated timestamp plus sender side plus chat JID. UNVERIFIED (our design).
- Normalisation rules before hashing: Unicode NFC, trim, collapse runs of whitespace, strip U+200E/U+200F/U+202A–U+202E/U+2066–U+2069/U+FEFF/U+00A0/U+202F, map Arabic-Indic digits to ASCII, and drop trailing spaces before newlines. UNVERIFIED.
- Time key: the transcript has no seconds, so match on `floor(epochSeconds/60)` and accept a mirror message whose timestamp falls in that minute; if two mirror messages share the minute and text, match one and leave the other. UNVERIFIED.
- Sender side: in a one-to-one chat `fromMe` is true for the agent's lines; in a group the export gives only names, so use `participant`/`pushName` from the mirror against the export author string, case- and diacritic-insensitive. UNVERIFIED.
- Order of operations per import: unzip, detect transcript and locale, normalise, parse, sort stably by date, then for each parsed line look up the fingerprint index for the chat JID; insert only misses with `source = 'export'` and a nullable `wa_message_id`; never overwrite a mirror row. UNVERIFIED (design).
- Mark export-only rows as read-only history so the UI does not offer "resend" or "reply" on them, since they have no key to quote. UNVERIFIED.
- Store the export archive's hash in an import audit table (file name, hash, chat JID, counts inserted and skipped, who uploaded, when) so a re-upload is idempotent and the privacy story is auditable. UNVERIFIED.
- `whatsapp-chat-parser`'s documented "messages not chronologically ordered" quirk plus minute granularity means some real duplicates with different text (an edit, a re-send) will not collapse; surface a "possible duplicate" count instead of guessing. VERIFIED for the ordering quirk (https://unpkg.com/whatsapp-chat-parser@4.0.2/README.md), the rest UNVERIFIED.

### 10. Masking personal data before storage and before model use

- Mask at ingest, before anything reaches Postgres text columns or the LLM: replace Emirati mobile numbers in local (`05x xxx xxxx`) and international (`+9715x…`) form, plus any 9–15 digit international number, with a stable token such as `[PHONE:1]`; the same token must be reusable so the agent's style sample stays readable. UNVERIFIED (our design; the regex must be tested against real exports).
- Emirates ID: 15 digits in the pattern `784-YYYY-NNNNNNN-D` (784 for the UAE, then year of birth, a serial and a check digit). Detect the hyphenated and unhyphenated forms and the `784` prefix. UNVERIFIED (pattern from general knowledge; not stated in any page we read).
- Passport numbers: UAE and most GCC passports are alphanumeric and irregular, so a regex is unreliable; mask only when the text also contains a passport keyword in English or Arabic. UNVERIFIED.
- IBAN: UAE IBANs start with `AE` and are 23 characters (`AE` + 2 check digits + 3-digit bank code + 16-digit account), often written in groups of four. Detect `AE\d{21}` with optional spaces and mask. UNVERIFIED.
- Also mask e-mail addresses, parcel or PO-box references, and free-form names of other clients when they appear in group chats. UNVERIFIED.
- For style learning, keep the agent's own sentences (they contain the voice) but replace the client's identifying tokens, so the model sees tone and structure without identities. UNVERIFIED (design).
- Use reversible tokens only inside a tenant, with the mapping table encrypted under a separate KMS key in me-central-1, and give the mapping a short retention so a de-identification request is cheap. UNVERIFIED.
- Never send raw exports to a third-party LLM API; send masked text only, and record which model saw which chat. UNVERIFIED.

### 11. UAE data-protection angle

- The UAE has a federal Personal Data Protection Law (Federal Decree-Law No. 45 of 2021, "PDPL"); we could not open a primary source in this session (the u.ae fetch failed), so every PDPL statement below is from memory: UNVERIFIED.
- The agent's export contains personal data of **third parties** (clients, buyers, tenants) who never agreed to our processing: names, phone numbers, Emirates IDs, passport scans in media, IBANs and financial details. The agent is the controller for their WhatsApp records; we are a processor acting on their instruction. UNVERIFIED.
- Under PDPL-style rules we need: a written processing purpose (drafting replies and learning the agent's style), data-minimisation (mask, do not keep the ZIP), storage in-region (me-central-1), an appropriate security baseline (encryption at rest and in transit, access logs), and a breach-notification path. UNVERIFIED.
- Consent: the clients are not our users. Rely on the agent's own authority to process their client chats for their business, and disclose our AI processing in the agent's privacy notice. UNVERIFIED.
- Cross-border: keep exports and their masked derivatives in the UAE region, because PDPL restricts transfers outside the country unless adequate safeguards exist; sending masked text to an LLM outside the UAE is a transfer decision to make in writing. UNVERIFIED.
- Retention: keep the raw ZIP only as long as needed to parse (delete on success), keep masked text per the tenant's retention setting, and honour deletion requests by deleting fingerprints and mapping rows. UNVERIFIED.
- WhatsApp's own terms limit automated use of the service; importing a user's own export is not scraping, but it is still our obligation to tell the agent what we store. UNVERIFIED.

### 12. Baileys-side hooks we already have

- Our spike already mirrors `messaging-history.set` and filters `syncFullHistory: false` by default VERIFIED (context/wa-connector-spike.ts, where `syncFullHistory: false` is set at line 99). For export import to be useful alongside a mirror, the mirror should at least be on for the chats being imported, or matching will fail and the export will become the only source.
- Our database already uses Postgres with `pgvector`, `pg_trgm` and `citext`, and the connection role does not bypass row-level security, so per-tenant isolation is enforced by `app.account_id` VERIFIED (context/init.sql).
- `pg_trgm` is the right tool to pre-match export authors against `pushName` and to find near-duplicate texts that differ by one word. UNVERIFIED (design).
- The spike's `textOf` helper extracts text from a `WAMessage` for mirror storage, the field our fingerprinter would hash. VERIFIED (context/wa-connector-spike.ts, exported symbol `textOf`).

## Limitations

1. WhatsApp's own help pages, which we read, do **not** document the transcript syntax, the file name `_chat.txt`, the media naming scheme, or any size/count limit VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=en_US&cms_platform=web). Every syntax claim leans on the parser's code or on memory.
2. Apple's share sheet, Google Drive's copy or email limits can truncate a "With all media" export, and Android's "Include media" only adds the most recent media files VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=ml_IN&cms_platform=android).
3. The parser silently drops an orphan first line and merges any unrecognised line (including Arabic-Indic-digit dates) into the previous message VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts). There is no error, and the count looks plausible.
4. `daysFirst` inference can flip on a chat where every day value is 12 or less and the sequence is not improving, defaulting to days first; a hand-verified flag per import is safer VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/date.ts).
5. Parsed timestamps use the server's local time zone, so a UTC container misreads Dubai times by four hours unless corrected VERIFIED (https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts).
6. Exports have no ids, no seconds, no receipts and no numbers on iOS, and therefore cannot be the system of record and cannot be reconciled with certainty VERIFIED (https://unpkg.com/whatsapp-chat-parser@4.0.2/README.md, and our reading of section 4).
7. Advanced Chat Privacy lets any participant block export, and WhatsApp ties the same switch to AI use; one participant can therefore veto both a manual export and our style training for that chat VERIFIED (https://www.eff.org/deeplinks/2025/09/what-whatsapps-advanced-chat-privacy-really-does). Whether Baileys can detect the toggle is UNVERIFIED.
8. Disappearing and view-once messages never appear in any export path VERIFIED (https://faq.whatsapp.com/1180414079177245?locale=en&cms_platform=iphone).
9. A plain-text ZIP is trivially editable, so an export is weak evidence in a dispute UNVERIFIED.
10. The library has no Arabic-Indic digit support and no placeholder dictionary, and pins no Node runtime beyond >= 8 VERIFIED (https://unpkg.com/whatsapp-chat-parser@4.0.2/package.json); it is a small single-maintainer project (217 stars) with 6 open issues, so we must pin the version and keep our own golden-file tests VERIFIED (https://github.com/Pustur/whatsapp-chat-parser).
11. Whether history sync returns enough history for matching is unknown and must be measured per account UNVERIFIED.
12. De-duplication on minute granularity plus masked text will miss some true duplicates and may merge near-duplicates; we cannot prove a perfect match UNVERIFIED.
13. Every regex for Emirates ID, passport and IBAN is a guess until tested on real corrupted samples; misses leak personal data. UNVERIFIED.
14. The UAE PDPL statements in this note come from memory because the primary source could not be fetched in this session. UNVERIFIED.
15. We could not test any real export in this environment, so every parsing claim is from the library code, not from a run against WhatsApp output. UNVERIFIED.

## Recommendations for Mr. Agent

1. **Make export import an opt-in "cold start" step, not a sync mechanism.** Ask the agent to export one chat per client they care about, plus 3–5 long chats as a style sample. Ship it as a UI wizard with a clear "we will mask personal data" notice, not a hidden feature.
2. **Prefer the desktop/web export when a Web session is possible.** It needs no phone, exports a ZIP without media, offers "All messages" or "Custom date range", and is the simplest path for an agent on a laptop (VERIFIED https://faq.whatsapp.com/1180414079177245?locale=en_US&cms_platform=web).
3. **Pair every export with the live chat.** When a Baileys mirror exists, list the agent's chats and ask them to pick the matching one; auto-suggest by overlap score but require one click to confirm. Never import into a chat the agent did not confirm.
4. **Build our own parser wrapper around `whatsapp-chat-parser@4.0.2`**, not a fork: normalise digits (Arabic-Indic and Extended Arabic-Indic to ASCII), strip bidi marks and narrow no-break spaces, force `daysFirst` from a per-import choice or from a sample check, set `parseAttachments: true`, and sort stably by date. Keep golden test files for English, Arabic, 12h and 24h, AM/PM with U+202F, multi-line and system-only transcripts.
5. **Always convert to `Asia/Dubai`.** Parse with an explicit offset or run the conversion step in the service so an export never lands four hours off on a UTC host.
6. **Fingerprint, do not trust.** Store `(chat_jid, minute_epoch, sender_side, sha256(normalised_text))` in an indexed column, insert only misses with `source='export'`, keep mirror rows authoritative, and make re-uploading the same ZIP a no-op keyed on the file hash.
7. **Mask at ingest with a tested pipeline.** Phone (UAE local and +971 forms, international), Emirates ID (`784-YYYY-NNNNNNN-D`), UAE IBAN (`AE` + 21 digits), e-mail, and keyword-guarded passport numbers; run it before Postgres, before S3 and before any LLM call, and store the reversible mapping under a separate KMS key in me-central-1.
8. **Delete the raw ZIP after parsing.** Keep only the masked transcript, the fingerprint index, import counts and the archive hash. State the retention period in days in the agent's privacy notice and enforce it with an S3 lifecycle rule.
9. **Respect Advanced Chat Privacy.** If the agent tells us the toggle is on, or if we can detect it through Baileys, refuse import and style training for that chat and log the reason; do not "work around" the user's intent.
10. **Use the export for style, not facts.** Train or few-shot only on the agent's own masked messages; never copy prices, unit numbers or dates from export rows (they may be stale or edited). Keep the listings library as the only source of facts.
11. **Write the UAE data-protection position down before launch.** Identify us as processor and the agent as controller, get the agent's instruction in the sign-up terms, list the purpose (drafting and style adaptation), keep processing in me-central-1, and plan a deletion and breach process. Have counsel confirm the PDPL points marked UNVERIFIED here.
12. **Limit the style corpus.** A few hundred of the agent's typical replies per language are enough; cap the rows per agent, store masked text with a tenant-scoped RLS policy matching our existing `app.account_id` setup, and use `pg_trgm` for near-duplicate cleanup.
13. **Measure the history-sync window early** so we know when an export is actually needed; if sync reliably returns the last twelve months, make export import a secondary, agent-triggered optional step rather than part of onboarding.

## Sources
- https://faq.whatsapp.com/en/android/23756533
- https://faq.whatsapp.com/1180414079177245?locale=en&cms_platform=iphone
- https://faq.whatsapp.com/1180414079177245?locale=ar&cms_platform=android
- https://faq.whatsapp.com/1180414079177245?locale=ml_IN&cms_platform=android
- https://faq.whatsapp.com/1180414079177245/?locale=en_US&cms_platform=web
- https://github.com/Pustur/whatsapp-chat-parser
- https://unpkg.com/whatsapp-chat-parser@4.0.2/README.md
- https://unpkg.com/whatsapp-chat-parser@4.0.2/package.json
- https://github.com/Pustur/whatsapp-chat-parser/releases
- https://github.com/Pustur/whatsapp-chat-parser/releases/tag/4.0.0
- https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/index.ts
- https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/parser.ts
- https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/date.ts
- https://raw.githubusercontent.com/Pustur/whatsapp-chat-parser/master/src/time.ts
- https://blog.whatsapp.com/introducing-advanced-chat-privacy
- https://eff.org/deeplinks/2025/09/what-whatsapps-advanced-chat-privacy-really-does
- vendor/baileys/README.md
- vendor/baileys/lib/Types/Events.d.ts
- vendor/baileys/lib/Types/Socket.d.ts
- vendor/baileys/lib/Types/Message.d.ts
- vendor/baileys/lib/Utils/history.d.ts
- context/BUILD-PLAN-v3.md
- context/init.sql
- context/wa-connector-spike.ts
- research/r04-baileys-history-labels.md
