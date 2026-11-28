# v4 — WAHA and ban numbers

Verifier read primary sources on 2026-11-28 (docs HTML fetched directly, GitHub REST API, raw LICENSE files).

## Results
| # | Claim (short) | Verdict | Evidence (paraphrase, or a quote under 15 words) | Source URL |
|---|---|---|---|---|
| 1 | WAHA is Apache-2.0 | CONFIRMED | GitHub API license `{"key":"apache-2.0","spdx_id":"Apache-2.0"}`; branch `core` LICENSE file is the Apache 2.0 text | https://api.github.com/repos/devlikeapro/waha |
| 2 | Since 2026.6.1 all former Plus features are free in one image | CONFIRMED | "Starting from version 2026.6.1, all features that used to be in WAHA Plus ... are available in WAHA Core"; "no separate Plus image anymore - just use devlikeapro/waha" | https://waha.devlike.pro/docs/how-to/waha-plus/ |
| 3 | Engines WEBJS/WPP/NOWEB/GOWS, all support groups, label.upsert/label.deleted only on WPP+GOWS | CONFIRMED | Engine features table (API calls and events) marks all four engines ✔️ for Groups API. Labels events: `label.upsert` and `label.deleted` show ✔️ only under WPP and GOWS; `label.chat.added` also on NOWEB. Sidebar still lists a 5th engine VENOM (not in comparison table). | https://waha.devlike.pro/docs/how-to/engines/ |
| 4 | "How to avoid blocking" numbers | PARTLY | See breakdown below: 30-60 s, 4/hour/contact, 60-min gap, 5-10 reports CONFIRMED; 25/hour, 200/day, 1-2 week warm-up REFUTED (not on page) | https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/ |
| 4a | 25 messages per hour | REFUTED | No "25" and no per-hour cap anywhere on the page | https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/ |
| 4b | 200 messages per day | REFUTED | No "200" and no per-day cap anywhere on the page | https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/ |
| 4c | 4 messages per hour per contact | CONFIRMED | "for one hour, send a maximum of 4 messages per contact that have replied" | https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/ |
| 4d | 30-60 seconds between messages | CONFIRMED | "wait a random time between 30 and 60 seconds" (between 1st and 2nd message) | https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/ |
| 4e | 60-minute quiet gap after a burst | CONFIRMED | "stop sending messages for one hour, then start again"; "stopping for a while between every 'package'" | https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/ |
| 4f | 1-2 week warm-up | REFUTED | Page says no warm-up duration; only "start with zero points" reputation metaphor | https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/ |
| 4g | 5-10 spam reports lead to a ban | CONFIRMED | "Being tagged as spam a few times (5-10) will get you banned." | https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/ |
| 5 | 463 = reach-out time-lock, 475 = capping, statuses FIRST_WARNING/SECOND_WARNING/CAPPED | CONFIRMED | "Reachout Timelock" → "server returned error 463"; "Message Capping" → "server returned error 475" when `CAPPED`; statuses `NONE, FIRST_WARNING, SECOND_WARNING, CAPPED`. Timelock supported on GOWS/NOWEB/WEBJS (not WPP). | https://waha.devlike.pro/docs/how-to/sessions/ |
| 6 | ~475 open issues, maintained mainly by one person | CONFIRMED | GitHub API `open_issues_count: 498` (incl. PRs); search of open issues only = exactly 475. Contributors: devlikepro 1750, allburov 668, all others ≤21 commits. So "~475" is exact for issues, but not one person alone — two dominate. | https://api.github.com/repos/devlikeapro/waha |
| 7 | Proxy docs: nothing to do about Meta network detection; proxy near number's location | CONFIRMED | "There's nothing we can do about network detection from Meta side"; "using a proxy located close to the phone number's location may help" | https://waha.devlike.pro/docs/how-to/proxy/ |
| 8 | WAHA advises clicking "seen" and typing before sending | CONFIRMED | Steps: "Send seen" (POST /api/sendSeen), "Start typing ... wait for a random interval", "Stop typing", then send text | https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/ |
| 9 | Evolution API extra licence conditions + telemetry on | CONFIRMED | "Apache License 2.0, with additional brand-protection conditions (LOGO/copyright preservation and Usage Notification requirement)"; README Telemetry section: collects anonymous data (no opt-in/default wording checked) | https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md |
| 10 | whatsmeow is MPL-2.0 | CONFIRMED | LICENSE file begins "Mozilla Public License Version 2.0" | https://raw.githubusercontent.com/tulir/whatsmeow/main/LICENSE |

## Surprises
- Claim 6: `open_issues_count` on the repo is 498 because it counts open PRs; the open-issue-only count is 475. The repo is dominated by two accounts (devlikepro, allburov), so "one person" understates it but the "one vendor maintainer" spirit is right. https://api.github.com/repos/devlikeapro/waha
- Claim 4: three of the seven ban numbers (25/hour, 200/day, 1-2 week warm-up) are NOT in the WAHA page — any plan quoting them must cite another source or drop them. https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/
- The official quota WAHA documents is not a fixed message/day rate but a per-cycle new-contact quota (`totalQuota`/`usedQuota`, `-1` = no cap). https://waha.devlike.pro/docs/how-to/sessions/
- Reachout Timelock / 463 is listed as supported on GOWS, NOWEB, WEBJS — WPP is excluded, so do not count on 463 detection if WPP is chosen. https://waha.devlike.pro/docs/how-to/sessions/
- Engines comparison ignores VENOM, and a `devlikeapro/waha:gows` image exists but no ARM gows image is listed. https://waha.devlike.pro/docs/how-to/engines/
- Evolution API README states telemetry but not whether it is on by default; "on by default" is not proven by the README alone. https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md
