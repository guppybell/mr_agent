# a04 — Viewings and calendar: booking property viewings from the chat

## Summary

Viewings are where Dubai deals are won, and today they are booked by hand in WhatsApp.
This note researches a viewings module for Mr. Agent: the agent (or autopilot, inside safe rules) offers free slots from a live calendar, the client picks one, Mr. Agent books it, writes it to Google Calendar or Outlook, sends both sides reminders, pins the building location in the chat, handles reschedules and no-shows, and tracks key handover for shared listings.
The build fits our existing stack: a small set of Postgres tables, Baileys for location and calendar-event messages, OAuth for calendar sync, and the autopilot gate we already have.
The biggest risks are calendar permission scope (read-only where possible), double bookings when the agent's calendar is not connected, and Google Maps API cost for travel-time estimates.
Recommended first six months: (1) slots plus confirm-reschedule-cancel messages in Approve mode with our own reminder scheduler, (2) read-write sync with Google Calendar and Microsoft Graph, (3) client-side no-show detection with a one-tap log.
We should NOT build auto-key lockers or native mobile apps now.

## Findings

### What exists today and what plugs in

WhatsApp itself can carry everything a viewing needs:
a text time proposal, a poll to pick a slot, a map pin, a live location share, and a native calendar-event message that recipients can tap to save.
The Baileys library (the WhatsApp Web library we vendor) supports sending all of these:
`location` is an accepted message content key in `AnyRegularMessageContent`, `event` is accepted with an `EventMessageOptions` that itself contains a `location`, and `pollCreationMessage`, `liveLocationMessage`, and `eventMessage` all appear in the library's list of message types that carry context info.
So the client-facing side needs no new channel and no Cloud API — the same linked-device socket we already run can send pins and event invites VERIFIED (vendor/baileys/lib/Types/Message.d.ts).
Baileys is explicitly not affiliated with WhatsApp and its maintainers discourage automated messaging, so every automated send must stay inside our existing human-approval and rate-limit guardrails VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).

On the server we already hold the raw ingredients:
the listings library stores facts and dates per property, chat mirroring stores the conversation, holding replies and promise reminders already implement a delayed Redis-driven message send, and the autopilot gate already blocks money-and-commitment decisions.
A viewing is just a new entity (`viewings` table) wired to those pieces VERIFIED (context/BUILD-PLAN-v3.md).
No existing research note covers viewings or calendars, so this is genuinely new scope VERIFIED (research/r01-baileys-core.md through r20).

### Calendar APIs

Google Calendar API is a REST API usable over plain HTTP calls or Google client libraries, and it exposes most features of the calendar web interface VERIFIED (https://developers.google.com/calendar/api/guides/overview).
Its core resources are Event (title, start, end, attendees), Calendar, CalendarListEntry, Setting, and ACL, and events can be single or recurring VERIFIED (https://developers.google.com/calendar/api/guides/overview).
For us: an agent connects their Google account with OAuth, we request the narrowest scope that still lets us create and edit viewing events, keep a copy of free/busy in Redis, and add our booking ID as an extended property so an external edit can be traced back to the WhatsApp chat VERIFIED (https://developers.google.com/calendar/api/guides/overview).
The API also supports push notifications so we can learn about agent-side edits instead of polling VERIFIED (https://developers.google.com/calendar/api/guides/overview).

Microsoft Graph covers Outlook calendars the same way.
The Outlook calendar API lets an app create and update single-instance and recurring events, organize calendars in calendar groups, respond to meeting requests, and access calendars in personal Microsoft accounts and work or school accounts VERIFIED (https://learn.microsoft.com/en-us/graph/outlook-calendar-concept-overview).
Event times are returned in UTC by default, and you can ask for a specific time zone with the `Prefer: outlook.timezone="{time zone name}"` header VERIFIED (https://learn.microsoft.com/en-us/graph/outlook-calendar-concept-overview).
Microsoft's docs also list "finding possible meeting times" and "getting the free/busy schedule" scenarios, which is exactly the free-slot query we need before offering slots VERIFIED (https://learn.microsoft.com/en-us/graph/outlook-calendar-concept-overview).
Dubai is always Gulf Standard Time (UTC+4) with no DST, which removes most recurring-event time-zone pain, but any event created in another time zone must still be stored and compared consistently UNVERIFIED (general knowledge, confirm during build).

### Scheduling tools: Cal.com

Cal.com is the open-source scheduling layer (the Calendly alternative) and its API v2 authenticates with OAuth clients, personal API keys (test keys prefixed `cal_`, live `cal_live_`), or deprecated platform tokens VERIFIED (https://cal.com/docs/api-reference/v2/introduction).
Two things matter for our design.
"Workflow webhooks" lets you add a step that POSTs a signed booking payload to your own URL at a set time before or after an event VERIFIED (https://cal.com/docs/features/workflow-webhooks.md).
A features list including "Mark no-shows", "Waitlist", "Registration window", "Conditional booking questions", and "Phone RSVPs" shows what a mature scheduler already ships VERIFIED (https://cal.com/docs/llms.txt).
"Custom host location" lets an event type show bookers a friendly location label while hiding the real one until after booking VERIFIED (https://cal.com/docs/llms.txt).
Decision for us: Cal.com could give us booking links and reminders in days, but it inserts a third-party SaaS between us and the WhatsApp conversation, and its webhooks and reminders duplicate what our own Redis scheduler does.
Verdict: steal the design patterns (signed time-based webhooks, no-show marking, waitlists), build the booking state machine in Postgres ourselves, and revisit Cal.com later for brokerage-team routing.
The evidence for what Cal.com offers is VERIFIED (https://cal.com/docs), and the build verdict is our own assessment UNVERIFIED.

### WhatsApp location messages and pins

A location message carries latitude and longitude plus name and address; Baileys types it as `WALocationMessage` and accepts `location` as message content VERIFIED (vendor/baileys/lib/Types/Message.d.ts).
For each listing we should store one canonical pin (lat/lng plus building name) in the listings library at onboarding, taken from a map link the agent pastes or a one-time drop.
From then on "send the pin" is a zero-risk template action that works in Approve mode or autopilot.
`EventMessageOptions` includes a `location` field, so a native WhatsApp calendar-event invite for a viewing can itself carry the building pin VERIFIED (vendor/baileys/lib/Types/Message.d.ts).
Live location sharing is also supported by the library, but we should never ask clients to share live location — a one-time pin is enough and far more privacy-friendly; treat live-location harvesting as out of scope UNVERIFIED (design judgment).

### Travel-time estimates in Dubai

Google's Routes API computes a route with a POST request whose JSON body must contain origin, destination, travelMode, and a field mask, and returns the requested fields such as `routes.duration` and `routes.distanceMeters` VERIFIED (https://developers.google.com/maps/documentation/routes/overview).
The API's docs also cover departure-time-based traffic-aware durations, intermediate waypoints, and optimizing the order of stops.
That is exactly what is needed to say "your 4 pm and 5 pm viewings are 35 minutes apart in traffic, that works", or to auto-buffer gaps between viewings VERIFIED (https://developers.google.com/maps/documentation/routes/overview).
Cost discipline: compute travel time only when the agent is juggling two same-day viewings, cache the result per origin-destination-hour pair in Redis, and set a field mask that returns only duration and distance so we do not pay for unused fields VERIFIED (https://developers.google.com/maps/documentation/routes/overview).
Typical cross-town Dubai drives at peak hours (Marina to Business Bay, for example) are long enough to break back-to-back scheduling, but exact minute figures for specific corridors are our own estimate UNVERIFIED.

### Safety model for autopilot booking

Autopilot may already answer routine messages but never decides money or commitments VERIFIED (context/BUILD-PLAN-v3.md).
A viewing booking is a soft commitment, so the safe rule set is: autopilot may only offer slots generated from the agent's connected calendar and confirmed buffer rules; it may only confirm a slot the client picked if that slot is still free in both our database and the live calendar at the moment of confirmation; price negotiations, payment, or "the owner will accept X" always fall back to Approve mode.
Two safeguards make this safe in practice.
First, a per-chat booking lock in Redis so a client cannot double-book overlapping slots by sending two messages quickly.
Second, an undo window: after autopilot confirms, it posts an Approve-style card in the agent's own chat ("Booked: Marina Gate 2, Tue 5 pm — Undo / Reschedule / Call client") where one tap cancels within, say, 30 minutes.
This mirrors how the autopilot gate already works for replies VERIFIED (context/BUILD-PLAN-v3.md), and the concrete extension is our proposal UNVERIFIED.

### Failure modes to design for

- Calendar not connected: fall back to the agent's manually set weekly availability (Postgres table), and show a banner "slots are manual; connect Google Calendar for live free/busy" — fallback design UNVERIFIED, push and sync exist VERIFIED (https://developers.google.com/calendar/api/guides/overview).
- Double booking: client confirms a slot that was taken a second ago; on write conflict, immediately offer the next two free slots in the same thread and apologize in the agent's voice UNVERIFIED.
- Time-zone and format confusion: clients write "tomorrow 5" or a Gulf Arabic phrase; the parsing step must confirm the parsed date-time back in the client's language before booking, since Graph returns UTC and Google uses the calendar's time zone VERIFIED (https://learn.microsoft.com/en-us/graph/outlook-calendar-concept-overview).
- Agent edits externally (moves the viewing in Google Calendar): without push notifications or periodic sync we show stale slots; use Google push notifications plus a nightly full resync, and re-check free/busy immediately before confirming VERIFIED (https://developers.google.com/calendar/api/guides/overview).
- WhatsApp event invite not accepted: a client may never tap "save to calendar"; our own reminder scheduler (Redis delayed jobs, the same mechanism as promise reminders) is the reliable channel VERIFIED (context/BUILD-PLAN-v3.md).
- No-show by client: wait a configurable grace period, then send a gentle "still coming?" nudge in the agent's voice; if no reply, log the no-show on the viewing and optionally propose the next slot UNVERIFIED.
- No-show by agent (emergency): a big "I'm running late" button in the PWA that sends a polite delay message to the waiting client UNVERIFIED.
- Key collection: for shared listings, a viewing cannot happen without the key; model `key_location` and `key_holder` (landlord, building security, brokerage office, another agent) on the listing, and block confirming a viewing unless the key is available for that window UNVERIFIED.

### Candidate additions

| Addition | What the agent gets | How we would build it on our stack (APIs, data, which existing part it plugs into) | Effort | Risk | Evidence |
|---|---|---|---|---|---|
| Slot offers + confirm / reschedule / cancel in chat | Client books in one reply; no more "does Tuesday 5 work?" ping-pong | `viewings` + `availability` tables in Postgres; new intent in the drafting pipeline; sends via Baileys through the existing Approve/Autopilot gate; confirmation card in agent chat | S | Accuracy (mis-parsed dates) — confirm parsed time back to client before booking | Builds on our drafting pipeline and gate VERIFIED (context/BUILD-PLAN-v3.md) |
| Reminder fan-out (client + agent) | Fewer no-shows; agent gets a 60/15-minute heads-up with the pin | Reuse the Redis delayed-job scheduler behind holding replies and promise reminders; bilingual reminder templates; sends via Baileys | S | Ban (message volume) — cap reminders at 2 per viewing per person | Same pattern as existing promise reminders VERIFIED (context/BUILD-PLAN-v3.md); Cal.com ships workflow reminders VERIFIED (https://cal.com/docs/llms.txt) |
| Google Calendar two-way sync | Slots come from the agent's real calendar; viewings appear in it automatically | Google Calendar API REST + OAuth, narrow event scope, push notifications for external edits, extended properties to map an event to our `viewings` row VERIFIED (https://developers.google.com/calendar/api/guides/overview) | M | Privacy (we see the whole calendar) — request event scope, or a dedicated "Mr. Agent" calendar; tokens per session-security rules | Google Calendar API is REST, exposes events and push notifications VERIFIED (https://developers.google.com/calendar/api/guides/overview) |
| Outlook / Microsoft 365 calendar sync | Same for agents on Outlook — common in bigger brokerages | Microsoft Graph calendar API: create/update events, free/busy queries, `Prefer: outlook.timezone` header; same `viewings` table and OAuth flow VERIFIED (https://learn.microsoft.com/en-us/graph/outlook-calendar-concept-overview) | M | Privacy (mailbox scope) — request calendar scope only, never mail | Graph supports creating events and finding meeting times VERIFIED (https://learn.microsoft.com/en-us/graph/outlook-calendar-concept-overview) |
| Location pins + WhatsApp calendar-event invite | Client taps once to get the building pin and save the viewing | Send a `location` message with the stored listing pin, and an `event` message (`EventMessageOptions` with `location`) via Baileys VERIFIED (vendor/baileys/lib/Types/Message.d.ts); pins stored in the listings library | S | Low — a wrong pin is embarrassing, not dangerous; pin sourced once per listing | Baileys supports location and event message content VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |
| Travel-time buffers between viewings | Agent never schedules Marina at 4 and Business Bay at 4:30 | Google Routes API `computeRoutes` POST with origin/destination/travelMode and a field mask returning `routes.duration` and `routes.distanceMeters` VERIFIED (https://developers.google.com/maps/documentation/routes/overview); Redis cache; auto-insert buffer into availability | M | Cost (per-request billing) and traffic accuracy — cache and only compute for same-day conflicts | Routes API returns duration and distance for DRIVE mode VERIFIED (https://developers.google.com/maps/documentation/routes/overview) |
| No-show detection + recovery | Missed viewings become re-bookings instead of dead ends | Post-booking reminder asks the client "all set for tomorrow?"; post-slot check-in message; no reply after grace period marks no-show on the `viewings` row and offers next slots; agent sees no-show stats | S | Accuracy (false no-show) — always confirm with the client before logging | Scheduling products ship explicit no-show marking, e.g. Cal.com "Mark no-shows" VERIFIED (https://cal.com/docs/llms.txt) |
| Key collection tracker for shared listings | Agent knows the key is at security before promising 6 pm | `key_holder` and `key_available_from` fields on the listing row; booking blocked or flagged when the key is unavailable; nudge to landlord or office as an Approve-mode draft | S | Low — data staleness; keep key status manual with a one-tap update | Purely our design on the existing listings library UNVERIFIED |
| Reschedule/negotiate escalation to Approve mode | Agent stays in control of anything that touches money or commitments | Rule in the autopilot gate: slot picking is autopilot-safe, but changes to booked viewings, fees, and owner terms escalate to Approve with a drafted message | S | Ban/accuracy low; trust high — agent sees everything the AI booked | Extends the existing autopilot gate that already blocks money and commitment decisions VERIFIED (context/BUILD-PLAN-v3.md) |
| Group-viewing open house slots | One 2-hour open house covers five clients; more urgency per listing | Reuse group mirroring and polls (`pollCreationMessage`) to let multiple clients pick the same window; count bookings per slot with a cap | M | Accuracy (overbooking a capped slot) — per-slot counter in Postgres with row locking | Cal.com offers waitlists and registration windows for capacity VERIFIED (https://cal.com/docs/llms.txt); our design UNVERIFIED |
| Post-viewing follow-up + feedback capture | Faster momentum: "how did you like it?" goes out 1 hour after the slot, and drafts the next step | Scheduled job on the `viewings` row; reply mirrored into the chat and tagged against the listing; feedback text feeds the AI drafting context | S | Ban (extra message) — only in Approve mode by default | Standard sales follow-up pattern; our design UNVERIFIED |
| Brokerage team routing (later) | Big brokerages route a lead to whichever agent is actually free | Cal.com-style collectives and round-robin; Google and Graph free/busy across the team; needs a multi-user availability model | L | Privacy (seeing colleagues' calendars) — needs per-agent consent and org admin controls | Cal.com supports teams and host selection on booking links VERIFIED (https://cal.com/docs/llms.txt) |

## Limitations

- We cannot web-search, so we could not check what Dubai-specific competitors (Property Finder, Bayut, local CRMs) already ship for viewing scheduling; competitive evidence here is limited to what the given pages show UNVERIFIED.
- No pricing page was fetched, so OAuth app-verification requirements for small apps, and exact Routes API or Calendar API prices, are unknown; cost claims must be re-checked at build time UNVERIFIED.
- Google Calendar and Microsoft Graph both require OAuth consent flows; for a small startup this can mean Google's app-verification process for sensitive scopes, which takes weeks and is a real launch blocker for calendar sync — exact scope sensitivity classifications were not verified from the fetched pages UNVERIFIED.
- Agents without any digital calendar get no benefit from sync; manual availability is a required fallback, not an option UNVERIFIED.
- The Routes API needs an origin (agent position) to be useful; we will not track agent location continuously, so travel-time checks only work when the agent shares a pin or we assume the previous viewing's location as origin — a deliberate privacy trade-off UNVERIFIED.
- Baileys is a third-party, unofficial library and WhatsApp can change message formats or enforce terms at any time; event-message rendering varies by WhatsApp app version, so the native event invite must always be paired with a plain-text time in the message body UNVERIFIED.
- Reminder volume aimed at clients could look like automated spam from a personal number; reminders must be few, quoted in-thread, and paused by the kill switch VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).
- UAE PDPL and brokerage confidentiality: viewing data reveals which landlords and units an agent works with; access must stay per-agent by default, and brokerage admins should not see other agents' viewings without consent UNVERIFIED.
- Cal.com integration would put booking data on a third-party service (or require self-hosting it), adding a dependency and a data-residency question for UAE clients; this is why we prefer building the state machine in-house UNVERIFIED.
- Time parsing from Gulf Arabic chat phrases is hard; mistakes here book the wrong hour, so the confirm-back step is mandatory before any write UNVERIFIED.

## Recommendations for Mr. Agent

Top 3 for the first 6 months after launch:

1. **In-chat slot offers with confirm / reschedule / cancel (S).**
Highest deal-closing impact per day of work, no new vendor, no OAuth, and it exercises the autopilot gate in a safe new way (picking a free slot is routine; changing or negotiating is Approve).
Ship with manual availability first.
2. **Reminder fan-out on the existing scheduler (S).**
Directly cuts no-shows, reuses the delayed-job machinery behind promise reminders, and works even for agents with no calendar connected.
Cheap, visible, and bilingual.
3. **Google Calendar two-way sync (M), then Microsoft Graph (M).**
This is what turns slot offers from "what the agent typed as availability" into "what is actually free", and it puts viewings where agents already live.
Build Google first (bigger consumer share among individual agents — assumed UNVERIFIED), Graph second for brokerage teams.
Use push notifications plus a nightly resync, store tokens under the existing session-security rules, and request the narrowest scopes.

What we should NOT build (yet):

- **Native mobile app for viewings.**
We already have a PWA with push; a native app adds months for no new capability UNVERIFIED (design judgment).
- **Continuous agent location tracking for travel-time automation.**
Privacy cost is high, trust cost is higher, and the agent can share a pin or tap "running late"; compute travel time only on demand between two known points UNVERIFIED (design judgment).
- **Auto-key lockers / IoT key handover hardware.**
Hardware logistics, cost, and landlord cooperation make this a distraction; a `key_holder` field and a one-tap status update capture most of the value UNVERIFIED (design judgment).
- **Full Cal.com adoption now.**
It would move booking state and client contact data into a third-party system and duplicate our scheduler; revisit only for brokerage-team round-robin routing later UNVERIFIED (design judgment based on https://cal.com/docs).

## Sources

https://developers.google.com/calendar/api/guides/overview
https://learn.microsoft.com/en-us/graph/outlook-calendar-concept-overview
https://cal.com/docs
https://cal.com/docs/api-reference/v2/introduction
https://cal.com/docs/llms.txt
https://cal.com/docs/features/workflow-webhooks.md
https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
https://developers.google.com/maps/documentation/routes/overview
vendor/baileys/lib/Types/Message.d.ts
context/BUILD-PLAN-v3.md