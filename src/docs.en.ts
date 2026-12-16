import { DOCS_UPDATED, renderMarkdown, type DocSection } from "./docs";
import { DOC_STYLE } from "./docstyle";
import { OFFICIAL_BACKUP_HOST } from "./entrances";
import { escapeHtml } from "./invite";
import { pageMeta } from "./seo";

/** Opening of the “Backup entrance” section: names the domain once it is set up (see entrances.ts) */
const FALLBACK_LEAD_EN = OFFICIAL_BACKUP_HOST
  ? `The official international service's backup entrance is \`${OFFICIAL_BACKUP_HOST}\``
  : "The official international service can open a backup entrance (not set up yet; once it is, it appears here and on the app's push address page)";

/** English counterpart of DOC_SECTIONS; keep API names, limits and anchors aligned. */
export const DOC_SECTIONS_EN: DocSection[] = [
  {
    id: "start",
    title: "Quick start",
    md: `
Pigeon turns an HTTP request into an iOS notification. Each channel has a push URL, \`https://{site}/{key}\`, which you can copy from its settings in the Pigeon app. \`{key}\` is the last part of that URL. Anyone with it can send to the channel, so keep it private.

~~~
curl https://{site}/{key}/Server-down
curl https://{site}/{key} --data-urlencode "title=Disk alert" --data-urlencode "body=3% remaining"
curl https://{site}/{key} -H 'content-type: application/json' -d '{"title":"Deployment complete","body":"v2.3 is live","tags":"white_check_mark"}'
~~~

Choose a starting point:

- A webhook service such as GitHub, Grafana, Uptime Kuma or Alertmanager: use an [adapter](#adapters), with no conversion code.
- A tool that sends to a chat bot or another push service: [replace its destination](#compat).
- Several sources sending to one channel: give each a [sender token](#tokens). Identify and disable individual sources without sharing the channel key.
- A scheduled job: use a [heartbeat](#heartbeat) to check that it finishes on time. See [monitor management](#watches) for pausing, maintenance windows and uptime.
- A long-running command: use the [command wrapper](#cli) to report success or failure.
- An AI or coding assistant: let it send through [MCP](#mcp).
- A tool you build that users should connect in one step: use [Connect Pigeon](#connect); the user taps Allow in the app and the tool receives a push address.
- An urgent incident: use [repeat reminders](#repeat) until someone acknowledges it. Keep an ongoing event on the Lock Screen and Dynamic Island with [Live Activities](#live).
- Actions such as rolling back a deployment, copying a tracking number or replying from a notification: see [notification buttons](#actions) and [receipts and callbacks](#receipts).
- A family or on-call team receiving together: use [groups](#groups).
- Content the server should not be able to read: use [end-to-end encryption](#e2e).
`,
  },
  {
    id: "params",
    title: "Parameters",
    md: `
Parameters can come from the path, query string, headers or request body (JSON or form data). Body values override headers, which override the query string; path values have the highest priority. Channel defaults configured in the app are the fallback. Parameter names are case-insensitive.

| Parameter | Meaning |
|---|---|
| \`title\` | Title. When none is given, a level-1 heading \`# …\` on the first line of \`markdown\` becomes the title (see Request formats below) |
| \`subtitle\` | Subtitle. Aliases: \`summary\`, \`short\` |
| \`body\` | Body, shown exactly as written: \`2*3*4\` and \`__init__.py\` are not treated as formatting. Use \`markdown\` for bold, lists and code blocks. Aliases: \`text\`, \`message\`, \`content\`, \`msg\`, \`desp\`, \`description\` |
| \`markdown\` | Markdown source. The Lock Screen and Notification Center show clean plain text (links become “text (URL)”, so the address is kept); newer app versions render the formatting (headings, lists, quotes, code blocks, tables). Takes priority over \`body\`: the app shows the Markdown, and a \`body\` given alongside it is only the notification text for older app versions that can't render Markdown. The push carries \`fmt=md\`. |
| \`level\` | \`passive\`: silent; \`active\`: normal (default); \`timeSensitive\`: time-sensitive, including alerts during Focus when permitted; \`critical\`: delivered as time-sensitive until Apple grants Critical Alerts authorization. Critical requests override channel muting only for the owner and group members who have allowed it; others receive time-sensitive notifications. See [groups](#groups). |
| \`sound\` | Notification sound: a [built-in sound](#sounds) name. Omit for the system default; \`none\` (or \`silence\`, \`silent\`, \`mute\`) is silent. Newer app versions also match a sound the recipient recorded or imported by the name it has in the app (case-insensitive), such as \`sound=My Alarm\` (except the names in the [sounds](#sounds) mapping table). A recipient's channel-specific sound choice takes priority. Unknown names produce a note in \`warnings\`. |
| \`soundUrl\` | HTTP or HTTPS URL of an audio clip (for example, synthesized speech for each message, or text-to-speech from Home Assistant at home). Newer app versions download it and play it as this notification's sound, up to 30 seconds; if the download fails, \`sound\` is used. Silent messages do not download it. It only takes effect on the recipient's own channels; in a joined group, members don't download it and hear the sound they picked for that group. Also accepted as \`sound_url\`. See [sounds](#sounds). |
| \`call\` | \`1\`: ring for about 30 seconds (newer app versions) to wake someone up. Silent deliveries do not ring; combined with \`repeat\`, every reminder rings this way. |
| \`url\` | Link opened when the notification is tapped: a web page (HTTPS), or in newer app versions another app's URL such as \`shortcuts://run-shortcut?name=…\` or \`tel:\`. Joined groups ask once before opening non-web links. |
| \`action\` | What tapping does: \`none\` only opens the app; \`alert\` slides up the message's actions (open the \`url\` if given, copy, share, remind later, star); \`copy\` copies the text right away (the \`copy\` parameter or a detected code, otherwise the body; in groups members get \`alert\` instead, so nobody's clipboard is written for them). The \`alert\` sheet and \`copy\` need a newer app version. If omitted, a \`url\` opens the link; otherwise the message opens. Recipients can override this per channel under “On Tap” in the channel's settings. |
| \`group\` | Notification Center grouping: messages in the same group of the same channel stack together (same-named groups in different channels stay apart). Defaults to the channel. |
| \`tags\` | Up to 5 tags, separated by commas or vertical bars. Recognized shortcodes such as \`warning\`, \`rotating_light\` and \`white_check_mark\` become emoji. |
| \`image\` | Large image URL (HTTP or HTTPS, up to 10 MB; newer app versions scale down large photos up to 20 MB). Public HTTP addresses and cameras or NAS boxes on your local network (\`http://192.168.1.20/snap.jpg\`, \`http://nas.local/…\`) both work, loaded as-is only on the recipient's own channels; in a joined group, members' phones accept only HTTPS, try the same address over HTTPS instead, and never load local-network addresses. Older app versions load only HTTPS: public HTTP is switched to HTTPS for them, and they don't show local-network HTTP. See [images](#images). |
| \`images\` | More images after the first (newer app versions), up to 4 including \`image\`. Use an array in JSON, or repeat \`images=\` in forms and query strings. The notification shows the first; long-press to swipe through all of them, and every image stays in the app's history. See [images](#images). |
| \`icon\` | Small image URL (HTTPS, up to 2 MB). Same rules as \`image\`. In newer app versions, when a personal channel (not a group) sends an HTTPS icon, the icon appears as the sender avatar on the left of the notification. The bold line follows the recipient's choice for the channel: the message title, with the channel name on the line below it (the default for channels created in the app), or the channel name, with the original title and subtitle moved to the first line of the body (a title identical to the channel name is not repeated; the default for channels created earlier). A message with a recognized verification code always keeps the channel name in bold. \`image\` still appears on the right. Under “Notification Avatar” in the channel's settings, the recipient can change the bold line and choose an avatar for the channel (the channel icon or a photo from the library) that also shows on pushes without \`icon\`; a push that carries \`icon\` uses its own icon. The icon is cached on the phone and the same URL is not downloaded again for 3 days, so use a new URL when you change the picture. If the recipient has turned off automatic image loading for the channel, the icon is not downloaded; if it can't be downloaded within 10 seconds and isn't cached, that notification uses the avatar the recipient chose, or appears as usual without the icon if none was chosen. Groups, LAN \`http\` icons and older app versions are unchanged: the icon is a thumbnail on the right and gives way to \`image\` when both are set. |
| \`copy\` | Text for one-tap copying. If omitted, the app can identify verification codes itself. |
| \`autoCopy\` | \`1\`: automatically copy \`copy\` when expanding the notification or opening the app; without \`copy\`, the body is copied (newer app versions). Also accepted as \`automaticallyCopy\`. Groups never change members' clipboards; members get a copy button. |
| \`isArchive\` | \`0\`: do not save to app history |
| \`ttl\` | Lifetime in seconds (up to 30 days). When it expires, newer app versions remove the message from history and Notification Center (favorites and messages marked Later are kept). For 5 minutes or longer, the server also pushes an expiry retraction to the newer app versions that received the message, so the Lock Screen copy disappears too. Older app versions ignore \`ttl\` and keep the message. If the phone is offline, the copy Apple holds for it is not delivered after the lifetime ends either. \`0\`: do not save to history. |
| \`id\` | Event identifier, up to 64 bytes. A new message with the same ID replaces the previous one. Also used for retraction, repeat reminders, Live Activities and receipts. |
| \`status\` | \`firing\` / \`resolved\`: mark the same \`id\` as active or recovered; the app calculates its duration |
| \`repeat\` | Repeat every 5–60 minutes until acknowledged, for at most one hour. See [repeat reminders](#repeat). |
| \`live\` | \`1\`: a \`status=firing\` event with an \`id\` starts a [Live Activity](#live); \`0\` disables it for this message, overriding channel defaults |
| \`occurredAt\` | When it actually happened: Unix seconds, milliseconds or ISO 8601 (\`occurred_at\` also works). Accepted only within the last 72 hours and not in the future; otherwise ignored with a note in \`warnings\`. Sent to the app as \`occurred_at\`; \`sent_at\` stays the time the server accepted the message. Newer app versions use it as the sent time: late messages read “sent at … · delivered at …”, and incident durations are measured from it. The [self-hosted encrypted relay](#relay) sets it when it catches up queued messages |
| \`actions\` | Up to 3 [buttons](#actions): open a link, copy text, send a server-side request or reply |
| \`callback\` | HTTPS URL receiving a signed POST when someone acknowledges, performs an action or the final reminder expires without acknowledgement. Not included in the push payload. See [callbacks](#receipts). |
| \`badge\` | The number on the app icon (an integer of 0 or more; \`0\` clears it). It takes effect only when the recipient has chosen “Set by a Channel” under Settings → Notifications & Sounds → App Icon Badge in a newer app version, and picked this channel. Only the recipient's own channels that are not groups can be picked; in groups it has no effect. Until then the icon keeps the number the app works out itself (unread count by default), and \`warnings\` says so. Opening the app or reading messages does not change it; only this channel's next \`badge\` does (not repeat reminders or retractions). \`0\` clears only the icon number and the history stays; when the icon number goes to 0, iOS may also clear Pigeon's delivered notifications from Notification Center (that is the system's doing; Pigeon does not remove them itself) |
| \`delete\` | \`1\`: retract the message with the same \`id\`; \`id\` is required |
| \`ciphertext\` \`iv\` | [End-to-end encrypted content](#e2e) |

\`volume\` (only meaningful for true critical alerts) is recognized but has no effect in this version. It appears in \`data.ignored\`. Until Apple grants the Critical Alerts entitlement, \`level=critical\` is delivered as time-sensitive and does not ring when the phone is silenced; \`warnings\` says so.

### Request formats

- Paths: \`/{key}/{body}\`, \`/{key}/{title}/{body}\` or \`/{key}/{title}/{subtitle}/{body}\`. Use these only for short text without spaces or special characters. If the body contains an unencoded \`/\` (such as a URL), the extra segments are joined back into the body and \`warnings\` notes it, instead of silently dropping text.
- For spaces or \`&\`, \`#\`, \`+\`, \`%\`, \`/\` or \`?\`, use \`--data-urlencode\` or JSON instead of inserting text directly into the URL.
- A plain-text body also works: \`curl -d "Disk full"\` uses the entire text as the body.
- JSON with a title but no recognized body field uses the remaining fields as key/value lines. With a body but no title, \`subject\` becomes the title. Unrecognized JSON falls back to [generic JSON](#adapters).
- Recognized headers: \`Title\`, \`Subtitle\`, \`Priority\` (\`1\`–\`5\` or \`min\`, \`low\`, \`default\`, \`high\`, \`max\`, \`urgent\`), \`Tags\`, \`Click\` and \`Id\`. Titles and subtitles may include Chinese characters. When the same parameter appears in the query, a header and the body, the body wins, then the header.
- With no title (and no channel default title), if the first line of \`markdown\` is exactly a level-1 heading \`# Something\`, “Something” becomes the title (links in it keep only their text) and that line is removed from the body. If nothing else is left, the body is the title. \`##\` and deeper headings don't count, a plain-text \`body\` is never guessed from, and end-to-end encrypted content is left alone because the server can't read it.
- Boolean parameters (\`isArchive\`, \`autoCopy\`, \`call\`, \`delete\`, \`live\`) accept \`true\` / \`false\` / \`yes\` / \`no\` as equivalents of \`1\` / \`0\`.
- To keep the key out of URL logs, send \`Authorization: Bearer {key}\` to \`https://{site}/\`. A [sender token](#tokens) can replace the key wherever a push key is accepted.
- To reach a group of people, use the [group's](#groups) push URL: one URL reaches every member's devices and is not subject to the batch limit below.
- \`POST https://{site}/push\` accepts JSON, form, multipart, or JSON sent as \`text/plain\` (a body that starts with \`{\` and parses as an object is read as JSON whatever its Content-Type; a JSON array returns 400). Put the key in \`device_key\` / \`device_keys\` in the body or in \`?device_key=\`; \`Authorization: Bearer {key}\` is used when neither is present. \`device_key\` and \`device_keys\` only pick the channel and never appear in the notification. Other parameters work as above.
- Sending to several keys: \`device_keys\` can be a list or one string separated by commas, spaces or newlines; forms can repeat \`device_keys\` or use \`device_keys[]\`. They are merged with \`device_key\` and de-duplicated (order kept) before counting: up to 28 personal-channel keys per request (this fits when each person has one or two devices; people with more devices, or pushes with an \`id\` to people with Live Activities on, take more room). A group key counts by the members and devices it reaches, so large groups take more room. A batch that doesn't fit returns 400 saying how many of its first keys would. Per-key results appear in \`data.results\`: \`key\`, a numeric \`code\` (\`200\` sent; otherwise the status a single push would get, such as \`404\` unknown key, \`410\` rotated key or deleted token, \`403\` disabled token, \`429\` limit reached), \`error\` on failures, and \`id\`, \`warnings\`, \`truncated\` and \`live\` on success.
- More than 28 keys (up to 500), or a batch that doesn't fit: when the server has background queuing turned on, it returns \`202\` with the batch ID in \`data.batch\` and sends the batch in several rounds. Before accepting, the server checks a few keys picked at random; if none of them exist, the whole batch returns 404 and nothing is sent. Every key still gets its own checks and rate limits (when a batch has too many unknown keys, the extra ones return 429). The expiry (\`ttl\`) counts from when the batch was accepted, so a message that expires while queued is not sent (410), and a message without \`occurredAt\` uses the time it was accepted. Look up the results with \`GET https://{site}/push/batch/{id}\`, sending any one key from that batch (\`Authorization: Bearer {key}\` or \`?device_key=\`); they are kept for 24 hours. \`results\` has the same shape as above plus a position \`i\` (from 0, in the order you sent the keys), and lists only keys already sent. Only the key you looked up with is shown in full; the others show just their last four characters, and failures show only their \`code\`. To see the full reason for one of them, look up the batch with that key. \`pending\` is how many are left, and \`status\` is \`done\` when finished. The most recent round can take a few tens of seconds to show up. Servers without background queuing still return 400; send in smaller batches. The mainland China service takes up to 500 keys and sends them immediately, answering with the results. \`batch.max_keys\` in \`/info\` tells you how many keys a server accepts at once.

~~~
curl https://{site}/{key} -H "Title: Disk alert" -H "Priority: 4" -d "3% remaining"
curl https://{site}/ -H "Authorization: Bearer {key}" --data-urlencode "body=The key is not in the URL"
curl https://{site}/{key} -H 'content-type: application/json' -d '{"markdown":"## Daily report\\n- **3** tasks done\\n- \`make test\` passed"}'
curl https://{site}/{key} -d title=Code -d body=482913 -d ttl=600 -d autoCopy=1
curl https://{site}/push -H 'content-type: application/json' -d '{"device_keys":["{key}"],"markdown":"# Deploy finished\\n- v2.1 is live\\n- took **3** minutes"}'
curl https://{site}/push -H "Subtitle: Production" -d "device_keys={key}" --data-urlencode "body=v2.1 is live"
curl https://{site}/push/batch/{id} -H "Authorization: Bearer {key}"
~~~
`,
  },
  {
    id: "sounds",
    title: "Sounds",
    md: `
Set \`sound\` to one of these names (with or without \`.caf\`). The prefix tells the kind: \`alert_\` sounds are loud and urgent, for watching production, on-call and \`call=1\`; \`chime_\` sounds are for everyday notifications; \`soft_\` sounds are quiet and unobtrusive. A sound the recipient chose for the channel in the app takes priority. Sounds a recipient recorded or imported exist only on their phone; long-press one in the app's sound list to copy its parameter, or write the name it has in the app (case-insensitive, such as \`sound=My Alarm\`; except the names in the mapping table below).

| Name | Sounds like | Length |
|---|---|---|
| \`alert_urgent\` | Urgent: three quick high beeps | 0.7 s |
| \`alert_siren\` | Siren: sweeping tone, hardest to miss | 1.4 s |
| \`alert_radar\` | Radar: low pulses, steady for on-call | 1.0 s |
| \`alert_ringer\` | Alarm bell: an old-school bell ringing hard | 1.5 s |
| \`alert_klaxon\` | Horn: two loud, blaring honks | 1.0 s |
| \`alert_whistle\` | Steam whistle: one short, one long; loud but not shrill | 1.3 s |
| \`alert_morse\` | Morse: dots and dashes | 1.3 s |
| \`alert_digital\` | Digital: a quick run of electronic blips | 0.9 s |
| \`alert_bulletin\` | Bulletin: brassy chord stabs, like breaking news | 0.8 s |
| \`alert_buzz\` | Buzz: like a phone vibrating on a table | 1.0 s |
| \`alert_heartbeat\` | Heartbeat: a low thump-thump once a second, good for on-call | 1.5 s |
| \`alert_fail\` | Error tone: two sinking notes for errors and failed builds | 0.7 s |
| \`chime_soft\` | Clear chime: one clear note for everyday alerts | 0.5 s |
| \`chime_rise\` | Rising chime: three rising notes for done or recovered | 0.6 s |
| \`chime_bell\` | Bell: one strike with a long ring | 2.6 s |
| \`chime_windbell\` | Wind chimes: a few tubes knocking gently | 2.7 s |
| \`chime_crystal\` | Crystal: two clear taps on glass | 1.3 s |
| \`chime_marimba\` | Marimba: a light four-note phrase | 1.1 s |
| \`chime_harp\` | Arpeggio: plucked strings rippling upward | 2.0 s |
| \`chime_sparkle\` | Sparkle: a handful of glittering high notes | 1.4 s |
| \`chime_steps\` | Steps: five notes stepping up | 1.5 s |
| \`chime_fall\` | Descending: four notes going down, for wrapping up | 1.6 s |
| \`chime_door\` | Doorbell: ding-dong, someone's here | 2.0 s |
| \`chime_success\` | Success tone: a quick, bright jump up | 0.9 s |
| \`chime_fanfare\` | Fanfare: ta, ta, taaa for good news | 0.8 s |
| \`chime_gong\` | Gong: one low stroke with a dark ring | 2.8 s |
| \`soft_whoosh\` | Whoosh: like something just sent | 0.8 s |
| \`soft_night\` | Good Night: three soft notes drifting down | 2.2 s |
| \`soft_drop\` | Droplet: two drops of water, very light | 0.5 s |
| \`soft_tick\` | Tick-Tock: a few light wood taps | 0.6 s |
| \`soft_chirp\` | Chirp: a few crisp chirps | 0.7 s |
| \`soft_flute\` | Flute: a short, lilting phrase | 1.1 s |
| \`default\` | System default | — |
| \`none\` | Silent (\`silence\`, \`silent\` and \`mute\` also work) | — |

Scripts moved over from another push tool can keep that tool's sound names: the names below (with or without \`.caf\`) always play the closest built-in sound, even if the recipient gave one of their own sounds the same name in the app.

| Name sent | Plays |
|---|---|
| \`alarm\` | \`alert_ringer\` |
| \`anticipate\` | \`chime_rise\` |
| \`bell\` | \`chime_bell\` |
| \`birdsong\` | \`soft_chirp\` |
| \`bloom\` | \`soft_drop\` |
| \`calypso\` | \`chime_marimba\` |
| \`chime\` | \`chime_windbell\` |
| \`choo\` | \`alert_whistle\` |
| \`descent\` | \`chime_fall\` |
| \`electronic\` | \`alert_digital\` |
| \`fanfare\` | \`chime_fanfare\` |
| \`glass\` | \`chime_crystal\` |
| \`gotosleep\` | \`soft_night\` |
| \`healthnotification\` | \`chime_soft\` |
| \`horn\` | \`alert_klaxon\` |
| \`ladder\` | \`chime_steps\` |
| \`mailsent\` | \`soft_whoosh\` |
| \`minuet\` | \`chime_harp\` |
| \`multiwayinvitation\` | \`chime_door\` |
| \`newmail\` | \`chime_soft\` |
| \`newsflash\` | \`alert_bulletin\` |
| \`noir\` | \`chime_gong\` |
| \`paymentsuccess\` | \`chime_success\` |
| \`shake\` | \`alert_buzz\` |
| \`sherwoodforest\` | \`soft_flute\` |
| \`spell\` | \`chime_sparkle\` |
| \`suspense\` | \`alert_heartbeat\` |
| \`telegraph\` | \`alert_morse\` |
| \`tiptoes\` | \`soft_tick\` |
| \`typewriters\` | \`alert_urgent\` |
| \`update\` | \`soft_drop\` |

- Names outside these two tables that the recipient's phone doesn't have are still delivered, with the default sound; \`warnings\` notes it.
- Older app versions only have the first five: \`alert_urgent\`, \`alert_siren\`, \`alert_radar\`, \`chime_soft\` and \`chime_rise\`. Other built-in sounds, including the ones the mapping table points to, play the closest of those five on older versions; once the recipient updates the app, they play as listed above.
- \`call=1\` rings for about 30 seconds (newer app versions extend the sound on the phone), to wake someone up. With \`repeat\`, it rings like that every few minutes until someone taps “Got it”.
- \`soundUrl\`: an HTTP or HTTPS audio URL that newer app versions download and play as this notification's sound, such as a spoken alert generated per message, or Home Assistant text-to-speech (see the example under [images](#images)). CAF, M4A, MP3 and WAV up to 6 MB and 30 seconds; if it can't be downloaded within 10 seconds, \`sound\` is used. The phone caches it by address (deleted after 30 days unused) and doesn't download the same address again, so use a new address when the audio changes (text-to-speech addresses are derived from the text, so different text gets a different address). Older app versions don't play link sounds and use \`sound\`. It only takes effect on the recipient's own channels (and not when image loading is off for that channel); in a joined group, members don't download it and hear the sound they picked for that group. \`call=1\` is unaffected and still rings repeatedly in groups.
- Silent deliveries (\`passive\`, quiet hours, a recipient muting the channel) never ring, including \`call\` and \`soundUrl\`.
- Regular app notifications can't override the silent switch. That needs Apple's Critical Alerts entitlement; until it's granted, \`level=critical\` is delivered as time-sensitive.

~~~
curl https://{site}/{key} -d title=Server-room-too-hot -d sound=alert_siren -d call=1 -d level=timeSensitive
~~~
`,
  },
  {
    id: "images",
    title: "Images",
    md: `
\`image\` sends one large image; \`images\` adds more (up to 4 including \`image\`, newer app versions). The notification shows the first one on the right; long-press the notification to swipe through all of them. Every image stays in the app's history, where you can open it full screen and save, copy or share it.

~~~
curl https://{site}/{key} -H 'content-type: application/json' -d '{"title":"Someone at the door","image":"https://cam.example.com/a.jpg","images":["https://cam.example.com/b.jpg","https://cam.example.com/c.jpg"]}'
~~~

- Use HTTP or HTTPS addresses. The phone downloads each image itself; Pigeon's server never fetches or stores it. Each image can be up to 10 MB; newer app versions scale down large photos (JPEG, HEIC) up to 20 MB, and skip very large PNGs on the notification (they still open from the app's history).
- HTTP: public addresses and devices on your local network (cameras, NAS boxes, Home Assistant) both work, loaded as-is on the recipient's own channels. HTTP is unencrypted: anyone on the same network can see or change the image or audio. Local-network addresses only download while the phone is on the same network; the first time, allow “Local Network” for the app — Notification Checkup shows whether it's on.
- Joined groups: members' phones accept only HTTPS. HTTP addresses are tried over HTTPS at the same address and skipped if that fails; local-network addresses (private IPs, \`.local\`, names without a dot, \`.lan\`, \`.home.arpa\`) are never loaded, so a group owner's address can't make members' phones reach devices in their own homes. The owner's own phone loads them as written.
- Older app versions show only \`image\` and load only HTTPS: public HTTP is switched to HTTPS at the same address for them, and they don't show local-network HTTP. \`warnings\` says how many older devices there were.
- The phone downloads the image again for every push: a fixed address whose picture changes (a camera's \`snapshot.jpg\`) gives each notification the picture from the moment of that push, and that copy is kept on the phone. If it wasn't downloaded then (away from home, automatic loading off), opening it later in history fetches the picture as it is at that later time.
- If the 4 KB payload is too small, the images after the first are dropped first, and the body is shortened only if it still doesn't fit; \`warnings\` says so.

### Example: Home Assistant camera snapshots and spoken alerts

Home Assistant runs on your local network, so give it its own addresses for images and audio; nothing needs to be uploaded to the internet. First add two \`rest_command\`s to \`configuration.yaml\`: \`pigeon\` sends the push (replace \`{key}\` with the channel's push key), and \`tts_url\` has Home Assistant synthesize a sentence and return the MP3's address (its own REST API \`POST /api/tts_get_url\`):

~~~
rest_command:
  pigeon:
    url: "https://{site}/{key}"
    method: POST
    content_type: "application/json"
    payload: '{"title": "{{ title }}", "body": "{{ body }}", "image": "{{ image }}", "soundUrl": "{{ sound }}"}'
  tts_url:
    url: "http://localhost:8123/api/tts_get_url"
    method: POST
    headers:
      authorization: !secret ha_bearer
    content_type: "application/json"
    payload: '{"engine_id": "tts.google_translate_en_com", "message": "{{ message }}"}'
~~~

Put \`ha_bearer: "Bearer <long-lived access token>"\` in \`secrets.yaml\` (create the token at the bottom of your Home Assistant profile page), and set \`engine_id\` to your text-to-speech entity. In the automation, synthesize first, then push:

~~~
- action: rest_command.tts_url
  data:
    message: Someone is at the front door
  response_variable: tts
- action: rest_command.pigeon
  data:
    title: Someone at the door
    body: The front door camera saw someone
    image: "http://homeassistant.local:8123{{ state_attr('camera.front_door', 'entity_picture') }}"
    sound: "http://homeassistant.local:8123{{ tts.content.path }}"
~~~

- Snapshot: the token in the camera entity's \`entity_picture\` (\`/api/camera_proxy/…?token=…\`) changes every few minutes. The address read at push time works right away; the phone downloads it on arrival and keeps a copy, so you get the picture from the moment of the push, and history shows that saved copy later.
- Speech: \`tts.content.path\` is \`/api/tts_proxy/….mp3\`, derived from the spoken text, so the same sentence keeps the same address. The phone caches link sounds by address, so a sentence it has played before is not downloaded again.

While the phone is on your home Wi-Fi, the notification shows that snapshot and the sound speaks the sentence; on mobile data the downloads fail, and the notification still arrives with its usual sound.
`,
  },
  {
    id: "responses",
    title: "Responses and status codes",
    md: `
Responses are JSON: \`{"code": status_code, "message": "description", "data": {…}, "timestamp": seconds}\`. \`data.id\` is the message ID, generated if omitted. \`data.delivered\` / \`data.devices\` give the number delivered and total devices. \`data.warnings\` contains Chinese diagnostics about truncation or sender-token restrictions. \`data.ignored\` lists parameters with no effect. For Live Activities, \`data.live.started\` counts starts, and \`data.live.ended\` counts activities ended by recovery or retraction.

| Status | Meaning |
|---|---|
| 200 | Accepted. \`data.suppressed: "duplicate"\` means a recent duplicate was merged; do not resend. \`quieted\` indicates channel quiet hours. \`muted\` counts devices receiving silently because the recipient muted the channel, set a higher minimum alert level, or muted (or set to always-silent) this message's \`group\`. \`throttled: "quiet"\` means the channel sent too many this minute, so this one was delivered silently (see [how many per minute](#faq)). |
| 400 | Invalid request: no content, plaintext to an encryption-only channel, retraction without \`id\`, or invalid button/callback URL. See \`message\`. |
| 403 | The channel is suspended, or its owner disabled this sender token. |
| 404 | Unknown key; check the push URL. |
| 410 | Retired address: the channel key was rotated or the sender token deleted (reported this way for 30 days). It can also mean no device can receive for the channel; reopen the app to register again. \`message\` identifies the cause. |
| 413 | Request body exceeds 64 KB (1 MB for \`/hook\` and compatibility endpoints), or the payload still does not fit after text truncation. |
| 429 | Rate limit: messages beyond about 60 per channel per minute are still delivered, but silently (no sound or screen wake; \`throttled: "quiet"\` and \`warnings\` say so); beyond about 300 the server returns 429. A personal channel with High-Volume on allows about 300 and about 1,200. Sender tokens can have a lower per-minute limit. Includes \`Retry-After\`; see [how many per minute](#faq). |
| 502 | A server or Apple delivery problem, rather than an invalid request. Try later. |

Push responses carry a \`Server-Timing\` header: \`deliver\` is the milliseconds from handing the message to Apple until Apple answered, and \`total\` counts from receiving the request. \`curl -v\` shows where time went.

They also carry the standard \`RateLimit-Policy\` header (IETF RateLimit header fields draft) with the channel's two per-minute tiers: \`"ring";q=60;w=60, "max";q=300;w=60\`. \`ring\` is how many alert normally; \`max\` is how many are accepted. A silently delivered message adds \`RateLimit: "ring";r=0;t=60\`, and a 429 adds \`RateLimit: "max";r=0;t=60\`, so scripts can slow down without parsing text.

Common \`data.warnings\`: path segments with \`/\` joined back into the body; an image URL that isn't a URL, is a local-network HTTP address, or was switched to HTTPS for older app versions; a \`sound\` that isn't built in; \`level=critical\` delivered as time-sensitive for now; \`call=1\` on a silent message; \`ttl\` over 30 days; a silent delivery because the channel sent too many this minute; Markdown too long, so only the plain text was sent. They are notes only; the message is delivered.

Chat-bot requests use the original service's response format; see [compatibility](#compat). MCP uses JSON-RPC; see [MCP](#mcp).
`,
  },
  {
    id: "tokens",
    title: "Sender tokens: one address per source",
    md: `
A channel can issue up to 10 sender tokens: one for a NAS, one for Grafana, and one for a family member's web form. Each has a name shown as the notification source (\`from\` in the payload, including repeat reminders). Disable a token independently, cap its alert level or sending rate, and see which source sends most often. Tokens can send only: they cannot read other messages or change settings. Create one under Send Tokens in channel settings.

A token is \`st_\` followed by 43 characters. Use it anywhere a push key is accepted: paths, \`Authorization: Bearer\`, \`/push\`, \`/hook/{token}/…\`, chat-bot URLs, \`/mcp/{token}\`, receipt queries and the [encryption tool](#e2e).

~~~
curl https://{site}/st_xxxx/Backup-complete
curl https://{site}/ -H "Authorization: Bearer st_xxxx" -d "Disk full"
curl https://{site}/hook/st_xxxx/grafana -H 'content-type: application/json' -d @alert.json
~~~

- **Maximum level:** \`passive\`, \`active\` or \`timeSensitive\`. Higher requests are capped, with an explanation in \`warnings\`. Tokens capped at \`active\` or below cannot request repeat reminders.
- **Messages per minute:** 1–60. Excess requests return 429 without consuming the channel's allowance, so other sources can continue. Each separate Alertmanager notification counts.
- **Disable:** requests return 403 while disabled; re-enabling restores access.
- **Message IDs:** token messages automatically get a prefix (\`~\` + 8 characters + \`~\`); the response returns the prefixed ID. If that exceeds 64 bytes, a digest is used. The same token can later use either its original or returned ID for replacement, retraction, \`status=resolved\` or receipts. Different sources remain separate: a token cannot modify the owner's or another token's messages or query their receipts. Main-key queries of token messages need the prefixed ID.
- **Buttons:** tokens may include open-link, copy and address-free [buttons](#actions). Server-side request buttons (\`http\` and \`reply\` with a URL) return 400 because they carry the channel callback signature. Only the owner may choose those destinations and contents: send with the main key, or configure channel default buttons.
- **The plaintext token is shown only at creation.** The server stores its SHA-256 hash. Delete and recreate a lost token.
- **Web form:** \`https://{site}/s/{token}\` names the channel and accepts a title, body and alert level. Disabled/deleted tokens display their status. Add \`#k={channel_encryption_key}\` to the link and the browser encrypts the message before sending, so encryption-only channels work too; without the key, such channels show instructions instead of a plaintext form (see [web send](#web)).

**After using Change Push URL** ( \`POST /account/{id}/channels/{cid}/key\`), the old address immediately stops working. For 30 days it returns 410 rather than “unknown key.” The owner receives at most one silent reminder daily that an old address is still used, identifying the entry point and calling program, such as “/{key} · curl/8.4.0” or “/hook/{key}/grafana · Grafana/10.2.0”. Deleted tokens behave the same way.

**Changed it by mistake?** For those 30 days, the phone that changed the URL shows “Undo Change and Restore Old URL” in channel settings; on another device, tap “Paste Old URL to Restore” and paste the old URL (\`POST /account/{id}/channels/{cid}/key-restore\` with \`{"key": "old URL or key"}\`; owner only, at most 10 tries per account per hour). The server accepts only a URL this channel retired within the last 30 days; another channel's URL, a made-up key or an older one is refused, and after a channel becomes a group, URLs retired before that can no longer be restored. The URL in use until then is retired the same way and returns 410; the change takes effect everywhere within a minute. If you changed the URL because it leaked, whoever has the old URL can push again after you restore it. \`GET …/key-status\` lists until when each retired URL answers “address disabled” and when you were last reminded that it is still in use.

**Planned change? Keep the old URL for 7 days.** When changing a personal channel's push URL, choose “Keep Old URL for 7 Days” (request body \`{"grace_days": 7}\`, at most 7). For those 7 days both URLs push, so you can update each configuration without missing alerts. Pushes to the old URL are delivered as usual. Responses from path pushes, \`/push\`, \`/hook\`, chat-bot formats and MCP include a note in \`warnings\` that the old URL stops in X days (Alertmanager ignores response bodies, so its alert groups are pushed without the note), and you get at most one passive “old URL still in use” reminder a day naming the entry point and program. When the days are up it stops automatically and then behaves like any retired URL: 410, daily reminders, and restorable for 30 days counted from when it stopped. The first rejected push after it stops triggers a reminder right away, even if you got a grace-period reminder earlier that day. It is off by default, so the old URL stops immediately; a leaked or abused URL should stop immediately (with \`"leaked": true\` in the body the server always stops it immediately), and groups can't use it. The response includes \`grace_until\` (when the old URL stops, in milliseconds), or \`grace_refused\` (\`leaked\` or \`group\`) if you asked for it but it wasn't kept. Changing the URL again, restoring another old URL or turning the channel into a group stops the old URL at once; to stop it early yourself, tap “Stop Old URL Now” (\`DELETE /account/{id}/channels/{cid}/key-grace\`). In \`GET …/key-status\`, the entry still in its grace period has \`grace_until\`, and \`grace_days\` shows that the server supports this option.

Only owners may manage tokens; members receive 403. Authenticate with \`Authorization: Bearer {account_secret}\`:

| Endpoint | Meaning |
|---|---|
| \`GET /account/{id}/channels/{cid}/tokens\` | List without plaintext: \`{"tokens": [{id, name, hint, max_level?, per_minute?, disabled, created_at, count, last_used_at?}], "limit": 10}\` |
| \`POST /account/{id}/channels/{cid}/tokens\` | Create: \`{"name", "max_level"?, "per_minute"?}\`. Name: up to 20 characters, unique in the channel. Returns \`{"token", "value": "st_…", "push_url", "page_url"}\`. |
| \`PATCH /account/{id}/channels/{cid}/tokens/{tid}\` | Update \`name\`, \`max_level\`, \`per_minute\` (use \`null\` to remove a limit) or \`disabled\` |
| \`DELETE /account/{id}/channels/{cid}/tokens/{tid}\` | Delete; requests return 410 for 30 days |
`,
  },
  {
    id: "adapters",
    title: "Adapters: third-party webhooks",
    md: `
Use \`POST https://{site}/hook/{key}/{adapter}\` as the service's webhook destination. No conversion code is needed.

| Adapter | Events and setup |
|---|---|
| \`github\` | Failed builds, approvals, PRs, issues, releases and pushes. Select \`application/json\` and Workflow runs, Issues, Pull requests and Releases events. |
| \`grafana\` | Firing and recovered alerts; grouped alerts become one incident with a duration. Attach the contact point to Notification policies. |
| \`uptimekuma\` | Downtime, recovery and expiring certificates. Enable this notification for each monitor. |
| \`alertmanager\` | One message per fingerprint, with separate duration/recovery. Severity sets the level; tapping opens its runbook or source. |
| \`json\` | Common fields such as title, name, event and status form the title; up to 6 fields become key/value lines. |

Notifications name their source: “From: GitHub”, “From: Grafana”, “From: Uptime Kuma” or “From: Alertmanager” (\`json\` adds none). A [sender token](#tokens) can replace the key to identify and limit the source; notifications then show “From: {token name}”.

### Alertmanager

~~~
receivers:
  - name: pigeon
    webhook_configs:
      - url: https://{site}/hook/{key}/alertmanager
        send_resolved: true
~~~

- Each alert's \`id\` is \`am-{fingerprint}\`. Identically named alerts on different machines remain separate; recovery resolves only the matching one.
- \`severity=critical\` is time-sensitive, \`warning\` normal and \`info\` silent. Recovery is always silent.
- A grouped subtitle gives the firing count; Notification Center groups them. When alerts join or recover, only new/recovered alerts notify again; existing firing alerts are named in the new message. The server tracks delivered fingerprints and firing times per group. Undelivered alerts are not recorded and can be retried.
- An unchanged group resent at \`repeat_interval\` is delivered again: Alertmanager is reminding you that it remains unresolved.
- If channel limits or Apple rejection leave firing alerts undelivered, the response is 503 with \`Retry-After\`. A later group retry delivers missing alerts without ringing again for those already delivered.
- At most 10 notifications per request. Overflow is combined into the last message with the remaining count; that message does not repeat. Channel limits count each notification.
- Tapping opens \`runbook_url\`, falling back to \`generatorURL\`.

### Arbitrary JSON

~~~
curl https://{site}/hook/{key}/json -H 'content-type: application/json' -d '{"event":"Backup","status":"Failed","host":"nas","disk":"/data"}'
~~~

The title becomes “Backup · Failed,” with \`host: nas\` and \`disk: /data\` in the body. Credential-like fields (token, secret, password, sign…) are excluded. \`severity\`, \`level\` or \`priority\` sets alert strength: \`critical\` and \`high\` are time-sensitive; \`info\` and \`low\` are silent. Body fields \`id\` and \`repeat\` are not treated as push parameters. JSON sent to \`/{key}\` uses the same fallback when it has no recognized body field.
`,
  },
  {
    id: "compat",
    title: "Compatibility with other services",
    md: `
### Built-in push options in tools: key right after the hostname

Many dashboards, monitors and check-in tools offer an “iOS push” option that only asks for a server address and a key, or for one full push URL. Use \`https://{site}\` as the server and your Pigeon key (or a [sender token](#tokens)) as the key; if there's only one URL field, enter the full push URL \`https://{site}/{key}\`. The request shape stays the same. Pigeon accepts all of these:

| Request shape | Notes |
|---|---|
| \`GET /{key}/{body}\`, \`/{key}/{title}/{body}\`, \`/{key}/{title}/{subtitle}/{body}\` | Path style. If the body contains an unencoded \`/\`, the extra segments are joined back into the body. |
| \`GET /{key}?title=…&body=…\`, \`POST /{key}\` (form or JSON) | Same [parameters](#params) |
| \`POST /push\` with \`device_key\` or \`device_keys\` in the body (JSON or form) | Several keys in one request; see [Request formats](#params). For a group of people, use the group's push URL, which has no batch limit |
| A body with \`ciphertext\` + \`iv\` | Pigeon's own encryption format (AES-256-GCM); see [end-to-end encryption](#e2e) |

Where Pigeon may differ from the tool you used before:

| Parameter | What Pigeon does |
|---|---|
| \`call=1\` | Newer app versions ring for about 30 seconds |
| \`level=critical\` | Delivered as time-sensitive until Apple grants Critical Alerts; \`warnings\` says so |
| \`sound\` | [Built-in sound](#sounds) names. Common sound names from other tools (\`alarm\`, \`bell\`, \`glass\`, \`minuet\`…) play the closest built-in sound; see [Sounds](#sounds) for the mapping. Other names the phone doesn't have play the default sound with a note in \`warnings\`. \`silence\`, \`silent\` and \`mute\` are silent |
| \`soundUrl\` | Newer app versions download it as the notification sound |
| \`ttl\` | Lifetime: newer app versions remove it from history when it expires, and for 5 minutes or longer the Lock Screen copy is retracted too; older app versions keep it |
| \`action\` | \`none\` only opens the app; \`alert\` shows copy, share and more; \`copy\` copies on tap (\`alert\` in groups; newer app versions) |
| \`autoCopy\`, \`automaticallyCopy\` | Automatic copy; without \`copy\`, the body is copied |
| \`markdown\` | Plain text on the Lock Screen, formatted in the app |
| \`badge\` | Takes effect when the recipient has chosen in the app to let this channel set the icon number (only their own channels that are not groups); otherwise the icon keeps showing the unread count and \`warnings\` says so. \`0\` clears the icon number (iOS may also clear Pigeon's notifications from Notification Center; the history stays). No effect in groups |
| \`volume\` | No effect; listed in \`data.ignored\` |
| \`ciphertext\` | AES-256-GCM only (as used by Pigeon's encryption tool, command wrapper and web sender); other schemes can't be decrypted |

Plain-HTTP requests always get 400 without a redirect: the push URL and content would be visible on the way. This is intentional.

~~~
curl https://{site}/{key}/Backup-complete/NAS/took-3-minutes
curl https://{site}/push -H 'content-type: application/json' -d '{"device_key":"{key}","title":"Backup complete","body":"Took 3 minutes","sound":"chime_rise"}'
~~~

### Chat-bot webhook URLs

For dashboards, monitors, CI and scripts that only send to chat bots, replace the hostname with \`{site}\` and the key with a Pigeon key or [sender token](#tokens). Keep the body unchanged. Channel settings include Migrate from Another Tool with copyable URLs; paste an existing URL to identify its replacement.

| Original pattern | Replacement |
|---|---|
| \`https://…/cgi-bin/webhook/send?key=…\` | \`https://{site}/cgi-bin/webhook/send?key={key}\` |
| \`https://…/robot/send?access_token=…\` | \`https://{site}/robot/send?access_token={key}\` |
| \`https://…/open-apis/bot/v2/hook/…\` | \`https://{site}/open-apis/bot/v2/hook/{key}\` |
| \`https://…/api/webhooks/{number}/…\` | \`https://{site}/api/webhooks/0/{key}\` |
| \`https://…/services/…/…/…\` | \`https://{site}/services/x/{key}\` |

~~~
curl 'https://{site}/cgi-bin/webhook/send?key={key}' -H 'content-type: application/json' -d '{"msgtype":"text","text":{"content":"Deployment complete\\nv2.3 is live"}}'
~~~

- Recognized JSON families: \`{msgtype, text | markdown | link | actionCard | feedCard | news | template_card}\`; \`{msg_type, content: {text | post}, card}\`; \`{content, embeds: [{title, description, url, fields, image}]}\`; and \`{text, blocks, attachments}\`. These also work directly at \`https://{site}/{key}\`.
- Card/article titles become the title. In multiline text, the first line is the title and the rest the body. Button/title links become the tap URL, falling back to fields named as a URL, link or address. Images become large images; fields become name/value lines. Markdown headings/quotes lose their markers, lists use “•”, tables become “a · b”, and tags such as \`<font>\` are removed; bold and links remain. With multiple cards/articles, the first expands and remaining titles are listed.
- Everyone mentions (\`isAtAll\`, \`@all\`, \`<!channel>\`, \`@everyone\`…) request time-sensitive delivery.
- An embeds- or blocks-style message with a \`username\` shows “From: {username}”; when sent with a [sender token](#tokens), the token name is shown instead. In a group, the name follows the same content rules as the title and body.
- Incoming \`timestamp\` and \`sign\` are ignored. The Pigeon key in the URL is the credential.
- Responses match the original service: \`{"errcode":0,"errmsg":"ok"}\`, \`{"code":0,"msg":"success"}\`, \`204\` (or a message with \`id\` when \`?wait=true\` is present), or plain \`ok\`. Failures retain real HTTP statuses, including 403 for disabled tokens and 410 for rotated keys/deleted tokens. Error descriptions are Chinese.
- Append Pigeon parameters such as \`&level=passive\`, \`&repeat=5\` or \`&actions=…\` to override extracted values.
- Unsupported image, file or audio types produce a placeholder, such as an image placeholder.

### Other push-service parameter formats

Built-in formats in scripts, dashboards and RSS tools can keep working after replacing the hostname and key:

| Format | Interpretation |
|---|---|
| \`/{key}.send?title=…&desp=…\` | Ignore \`.send\`. \`desp\` is Markdown body: remove heading/quote markers, use “•” for lists and “a · b” for table rows. |
| \`text\` + \`desp\` | Title and body; with only \`text\`, it is the body |
| \`title\` + \`content\` | Title and body |
| \`content\` + \`summary\` | Body and subtitle |
| \`template\`, \`contentType\`, \`type\` | \`html\` (or \`contentType=2\`) becomes text; \`json\` becomes key/value lines; \`markdown\` (or \`contentType=3\`) follows \`desp\` processing; \`txt\` remains unchanged. For \`type=image\` the body is an image URL. |
| \`tags=a\\|b\` | Tags separated by a vertical bar |
| \`channel\` \`topic\` \`token\` \`openid\` \`callbackUrl\` \`uids\` … | Unused service-specific fields, listed in \`data.ignored\`; their values are not sent in the notification |

~~~
curl https://{site}/{key}.send --data-urlencode "title=Check-in complete" --data-urlencode "desp=12 consecutive days"
curl https://{site}/{key} --data-urlencode "text=Build complete" --data-urlencode "desp=**main** branch · 3 minutes"
~~~
`,
  },
  {
    id: "heartbeat",
    title: "Heartbeats: scheduled jobs",
    md: `
Create a Heartbeat in the app's monitors to get a check-in URL. Call it when a job finishes; a missed check-in alerts you.

~~~
curl -fsS https://{site}/hb/{id}
curl -fsS https://{site}/hb/{id}/fail -d "Disk full"
curl -fsS https://{site}/hb/{id}/start
curl -fsS https://{site}/hb/{id}/$?
~~~

- Check-ins accept GET, POST and HEAD. Explicit failures require POST (\`-d\` or \`-X POST\`) and alert immediately. Descriptions can also go in \`?msg=\`.
- Exit codes: \`/hb/{id}/0\` is success; \`1\`–\`255\` report failure with the exit code. The default GET from \`curl …/$?\` is accepted.
- \`/start\` records a run's start. The next check-in/failure/exit-code response includes \`duration_ms\` and alerts show its duration. A missing check-in then distinguishes a job that never started from one that is stuck. Starting is not a check-in; starts less than 4 minutes apart are ignored.
- No missing-check-in alert before the first check-in. A missed run alerts only once; the next check-in sends recovery.
- Monitor and heartbeat alerts are written by the server, and their titles and text appear in the language chosen in the app (Simplified Chinese, Traditional Chinese, English, Japanese, Korean, Italian or Turkish), so each group member reads them in their own language. A note sent by the job is shown as sent. Live Activity titles (Lock Screen, Dynamic Island) are still in Chinese for now.
- Link previews and browser prefetches neither check in nor report failure.
- With the [wrapper](#cli), \`pigeon run -- ./backup.sh && curl -fsS https://{site}/hb/{id}\` gives detailed failures and checks in after success.

A full job can report both start and exit:

~~~
curl -fsS https://{site}/hb/{id}/start
./backup.sh
curl -fsS https://{site}/hb/{id}/$?
~~~

Website monitors are also created in the app. Checks run from Cloudflare locations outside mainland China, time out after 5 seconds and require two consecutive failures before reporting downtime. See [monitor management](#watches) for pauses, weekly maintenance windows, immediate checks, history and uptime.
`,
  },
  {
    id: "watches",
    title: "Monitor management",
    md: `
These controls appear in the app's monitor details. The API uses account \`Authorization: Bearer {secret}\`. Only owners can access their monitors; others receive 404.

| Endpoint | Meaning |
|---|---|
| \`GET /account/{id}/watches\` | List owned monitors |
| \`POST /account/{id}/watches\` | Create with \`kind\` (\`up\` / \`keyword\` / \`heartbeat\`), \`channelId\`, \`url\`, \`keyword\`, \`present\`, \`intervalMinutes\`, \`graceMinutes\`, \`name\`, \`level\`, \`repeat\` and \`maintenance\` |
| \`PATCH /account/{id}/watches/{wid}\` | Edit supplied fields with creation-equivalent validation |
| \`POST /account/{id}/watches/{wid}/check\` | Check a website monitor now |
| \`GET /account/{id}/watches/{wid}/history?tz=Asia/Shanghai\` | History and uptime |
| \`DELETE /account/{id}/watches/{wid}\` | Delete and stop queued repeat reminders |

### Pauses and maintenance

- \`paused_until\`: a millisecond timestamp pauses until then (at most one year); \`0\` pauses indefinitely; \`null\` resumes. While paused, websites are not fetched and heartbeats are not marked missing. Resuming gives heartbeats a full interval plus grace period.
- \`maintenance\`: a weekly window, such as \`{"days": [7], "start": "03:00", "end": "04:00", "tz": "Asia/Shanghai"}\`; \`null\` removes it. \`days\` names the start days, 1 = Monday through 7 = Sunday. An \`end\` no later than \`start\` crosses midnight; equal times mean 24 hours. Checks/history continue but alerts are suppressed.
- If a suppressed failure remains unresolved when the pause/window ends, a notification explains when it began. If already recovered, nothing is sent. Recovery for a previously announced incident still arrives during these periods, silently.

### Editing rules

- \`up\` and \`keyword\` checks can convert to one another; website and heartbeat monitors cannot. Editing a heartbeat preserves its check-in URL.
- A new destination channel must also be owned by you, active and not encryption-only. Use \`null\` for \`level\` or \`0\` for \`repeat\` to remove these settings.
- Automatically generated names follow URL changes. A default heartbeat grace period is recalculated for a changed interval.
- Changing the type, keyword or presence condition resets it as newly created; the first check does not alert. Pausing, changing channels or changing the check stops the old incident's repeat reminders.

### Immediate checks and history

- Check-now returns \`{"result": {"status", "ok", "detail", "response_ms", "checked_at"}, "alerted", "watch"}\`. Real downtime still alerts once per incident. Limit: once per monitor per minute, including scheduled checks; excess returns 429. Heartbeats return 400 because they have no URL to check.
- History includes \`changes\` (20 state changes), \`checks\` (24 hours of checks/check-ins, heartbeat runtime in \`ms\`), \`daily\` (30 days grouped by \`tz\`), \`uptime_24h\`, \`uptime_7d\` and \`uptime_30d\`. Uptime is duration-based, excludes pauses and failures during maintenance, and is \`null\` without data.
- Alerts carry \`watch_id\` matching the monitor view's \`ref\`. Heartbeat \`ref\` values derive one-way from the check-in URL, so members do not receive check-in credentials.
`,
  },
  {
    id: "repeat",
    title: "Repeat reminders and acknowledgement",
    md: `
Keep reminding until someone handles an important incident:

~~~
curl https://{site}/{key} -d id=db-01 -d repeat=5 -d level=timeSensitive --data-urlencode "title=Primary database unavailable" --data-urlencode "body=db-01 is not responding"
curl https://{site}/{key} -d id=db-01 -d status=resolved --data-urlencode "body=db-01 has recovered"
curl https://{site}/{key} -d id=db-01 -d delete=1
~~~

- \`repeat\` is 5–60 minutes; \`1\` or \`true\` means 5. Reminders last at most one hour from the first notification. \`passive\` messages do not repeat.
- Stop by choosing Got it, stop reminding on a personal notification, choosing I’m on it in a group, sending \`status=resolved\` with the same \`id\`, or retracting with \`delete=1\`.
- The first group claim is broadcast to everyone, replacing the original notification with who is handling it. After resolution, the next incident using that ID needs a fresh claim.
- At most 10 messages per channel and 30 across one owner's channels can repeat simultaneously. Additional messages still deliver, with \`repeat_skipped\` in the response.
- If a \`callback\` exists and the final reminder remains unclaimed, an \`expired\` event is sent; see [callbacks](#receipts).
- Retraction replaces the Lock Screen/Notification Center message with a retraction notice and removes app history. It cannot undo what someone already saw.
`,
  },
  {
    id: "actions",
    title: "Notification buttons",
    md: `
\`actions\` adds up to 3 buttons. Long-press or expand a notification to act without opening the app. Buttons also appear on history cards and message details.

~~~
curl https://{site}/{key} -d id=deploy-42 --data-urlencode "title=Production deployment pending" --data-urlencode "actions=View=https://ci.example.com/run/42; !Rollback=POST https://ci.example.com/rollback/42"
curl https://{site}/{key} -H 'content-type: application/json' -d '{"title":"Verification code 482910","body":"A sign-in was requested","actions":[{"type":"copy","label":"Copy","value":"482910"},{"type":"reply","label":"Reply","url":"https://bot.example.com/reply"}]}'
~~~

Shorthand: \`label=target\`, separated by semicolons/newlines. Prefix the label with \`!\` for a destructive action, shown red and requiring phone unlock:

| Shorthand | Action |
|---|---|
| \`View=https://…\` | Open link. Another app's address works too: \`shortcuts://run-shortcut?name=…\`, \`tel:10086\` |
| \`Rollback=POST https://…\` | Server-side request; \`GET\`, \`PUT\`, \`PATCH\`, \`DELETE\` also work |
| \`Tracking=copy:SF1234\` | Copy |
| \`Reply=reply\` or \`Reply=reply https://…\` | Enter a reply; a supplied URL receives it |
| \`Received\` | A label alone records the action in receipts/callbacks |

JSON fields: \`type\` (\`open\`, \`http\`, \`copy\`, \`reply\`), \`label\` (required, up to 20 characters), \`url\`, \`method\`, \`headers\` (up to 8), \`body\`, \`value\` (copy text), \`destructive\` and \`auth\`. Server-controlled headers such as \`Host\` and \`X-Pigeon-*\` cannot be overridden. Definitions and headers go to every recipient's phone. \`Authorization\` and \`Cookie\` are rejected; never put credentials in other headers either. Destinations should verify Pigeon's [signature](#receipts).

- \`open\`/\`copy\` run on the phone. \`http\`/\`reply\` are forwarded by the server. The app returns signed definitions unchanged to \`POST /account/{id}/channels/{cid}/actions\` as \`{message_id, index, actions, act_sig, reply_text}\`, receiving \`{status, ok, error}\`. The server verifies the exact definitions using \`act_sig\` before requesting the destination.
- Groups only receive messages and do not support \`reply\` buttons: a push to a group drops them and explains why in \`warnings\`.
- Forwarded buttons (\`http\`, \`reply\`) accept only public HTTPS domain names, excluding IPs, internal hosts, credential-bearing URLs and Pigeon itself. Timeout: 5 seconds. Redirects: up to 3, HTTPS on the same host and port only.
- \`open\` runs on the phone: web links follow the same rules, and other apps' addresses are accepted too (\`shortcuts://\`, \`tel:\`, app deep links). \`javascript:\`, \`data:\`, \`file:\`, \`ftp:\` and credential-bearing URLs are rejected. Newer apps open them directly in your own channels and ask first in joined groups; older apps open HTTPS only.
- Definitions count toward the 4 KB payload and can use at most about 1.5 KB. Encryption-only channels reject buttons because their labels/URLs cannot be encrypted for this feature. Supplied or new default buttons return 400; older defaults stop being sent when encryption-only is enabled. Invalid definitions return 400.
- Forwarded requests carry \`X-Pigeon-Timestamp\`, \`X-Pigeon-Signature\` and \`X-Pigeon-Event: action\` or \`reply\`, signed using the channel callback secret and binding method, URL and event. Without an explicit \`body\`, \`POST\`/\`PUT\`/\`PATCH\` send \`{"event","channel_id","id","by","at","action","index"}\`. See [verification](#receipts).
- Results replace the notification, such as “Rollback · 200” or a failure reason; tap again to retry. In groups, results are broadcast in place with the person's name.
- Where slots remain, default buttons offer a 30-minute reminder and a one-hour channel mute (plus a one-hour group mute when the push has a \`group\`). Recipients can disable them in Settings → Notifications & Sounds. Notifications without custom buttons also offer Copy All, which that setting does not affect.
`,
  },
  {
    id: "receipts",
    title: "Receipts and callbacks",
    md: `
Use callbacks for immediate event delivery, or receipts for queries and long polling, to learn who handled an incident and when.

### Callbacks

Supply \`callback=https://…\` with a push, or as a channel default. The server POSTs signed JSON for these events; \`X-Pigeon-Event\` names the event:

| Event | Trigger | Extra fields |
|---|---|---|
| \`ack\` | First acknowledgement or claim | \`by\` |
| \`action\` | An \`http\` button is used | \`by\`, \`action\` (label) |
| \`reply\` | A \`reply\` button submits text | \`by\`, \`action\`, \`reply\` (submitted text) |
| \`expired\` | Final reminder expires without acknowledgement | \`reminders\` (count including original) |

~~~
{"event":"reply","channel_id":"…","id":"deploy-42","by":"Alex","at":1700000000000,"action":"Reply","reply":"One moment, checking"}
~~~

Callbacks contain event metadata, not the original message body. The callback URL is not in the push payload. Delivery is best-effort: 5-second timeout, no retries; use receipts as fallback. Owners can set \`defaults.callback\` under channel settings → Notification Buttons & Callbacks. A request's \`callback\` overrides it. Default \`callback\` and \`actions\` are validated on save; invalid values return 400.

### Receipts

\`GET https://{site}/{key}/receipt/{message_id}?wait=0..60&since=milliseconds\` authenticates with the push key or sender token. Tokens can query only messages they sent.

~~~
curl "https://{site}/{key}/receipt/deploy-42?wait=30"
~~~

Returns \`{acked_by, acked_at, actions: [{by, at, label, type, status, ok, reply}]}\`. Positive \`wait\` long-polls until an acknowledgement/action or timeout, then returns the current state. For subsequent events, pass the latest \`at\` as \`since\`. Distributed caches mean events elsewhere may take about a minute to appear. Polls check every 2–3 seconds initially, then every 10 seconds; use callbacks for immediate delivery. Limit: 60 receipt queries per channel per minute. Receipts last 7 days.

### Signatures

Callbacks and forwarded buttons use the channel callback secret, visible/resettable only by the owner under notification buttons and callbacks:

~~~
X-Pigeon-Timestamp: <Unix timestamp in seconds>
X-Pigeon-Signature: sha256=<hex(HMAC-SHA256(callback_secret, timestamp + "\\n" + method + "\\n" + full_url + "\\n" + event + "\\n" + body))>
X-Pigeon-Event: ack | action | reply | expired
User-Agent: Pigeon-Callback/1
~~~

The signature binds method, full destination URL and event. The URL is exactly what Pigeon requests: \`https://\` plus lowercase hostname, path and query, without the default port or fragment. A signature from another destination or with an altered event cannot verify. Use raw body bytes (empty when absent) and your public URL, not an internal reverse-proxy address. Reject timestamps over 5 minutes away:

~~~
import hashlib, hmac, time
def from_pigeon(secret, headers, method, url, raw_body):
    ts = headers["X-Pigeon-Timestamp"]
    signed = f"{ts}\\n{method}\\n{url}\\n{headers['X-Pigeon-Event']}\\n".encode() + raw_body
    expected = "sha256=" + hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, headers["X-Pigeon-Signature"]) and abs(time.time() - int(ts)) < 300
~~~

Owners can read or rotate the secret with \`GET\` / \`POST /account/{id}/channels/{cid}/callback-secret\` and \`Authorization: Bearer {account_secret}\`. POST invalidates the old secret immediately.
`,
  },
  {
    id: "live",
    title: "Live Activities and Dynamic Island",
    md: `
An incident can stay on the Lock Screen and Dynamic Island from failure to recovery, with a running duration. A group claim shows who is handling it. Recovery freezes the final duration and dismisses the activity after 15 minutes.

~~~
curl https://{site}/{key} -d id=db-01 -d status=firing -d live=1 -d level=timeSensitive --data-urlencode "title=Primary database unavailable"
curl https://{site}/{key} -d id=db-01 -d status=resolved --data-urlencode "body=Recovered"
~~~

- A sender-supplied \`id\` is required for recovery, acknowledgement and retraction. Another \`firing\` update with the same active ID does not create a second activity. Recovery/retraction need no \`live\` parameter; \`delete=1\` dismisses immediately.
- Recipients need iOS 17.2 or later, event Live Activities enabled in the app (on by default), and Live Activities allowed for Pigeon in system settings.
- Muting, higher minimum alert levels, channel quiet hours and \`passive\` delivery produce ordinary notifications without starting activities. A member's unauthorized \`critical\` request is downgraded to time-sensitive and can still start an activity.
- Owners can enable the channel's default \`live\` setting instead of adding \`live=1\` each time. All \`firing\` events with an \`id\` then qualify, including adapters/monitors. Use \`live=0\` to opt out for one message.
- The initial title is delivered to the phone, not retained on the server. Encrypted messages are decrypted on the phone before the real title is displayed.

The app registers activity tokens; senders do not need them. These endpoints document server storage. They require \`Authorization: Bearer {account_secret}\` and share a limit of 20 requests per account per minute:

| Request | Meaning |
|---|---|
| \`PUT /account/{id}/devices/{push_token}/activity-start-token\` | \`{"token"}\` registers the device's push-to-start token. Its account device view gains \`activity_start_token_prefix\`. |
| \`DELETE /account/{id}/devices/{push_token}/activity-start-token\` | The device disabled event Live Activities. |
| \`PUT /account/{id}/activities/{channel_id}/{message_id}\` | \`{"token", "device", "started_at"}\` registers this activity's update token. An already-ended event returns \`{"registered": false, "ended": true, …}\` and the app dismisses it. |
`,
  },
  {
    id: "groups",
    title: "Groups: shared receiving, claims and recipient controls",
    md: `
Invite others to receive a channel's notifications. Only its owner sees the push address or manages settings/members. Member calls to management endpoints return 403; API responses and notifications never reveal the address. Invite codes have 8 characters, last 7 days and require confirmation before joining. Group notifications offer a claim button; see [repeat reminders](#repeat).

Groups only receive. Every group message comes from the push address or a [sender token](#tokens); nobody can post to a group from the app. The Allow Members to Send Messages switch (\`"member_send": true\`) and the group message endpoint (\`POST /account/{id}/channels/{cid}/messages\`) that older app versions still use are retired and always return 403 with \`data.reason\` set to \`group_messages_retired\`.

### Recipients remain in control

Owners define the message; recipients choose alert behavior in their channel settings. These preferences are merged per entry using \`prefs_patch\` in \`PATCH /account/{id}\`:

- **Allow critical** (\`critical\`: \`{channel_id: true}\`) lets this group's critical requests override personal channel muting and quiet hours. An absent entry means not allowed: critical requests become time-sensitive and remain subject to those controls. Channels the recipient owns do not need this permission.
- **Minimum alert level** (\`minLevel\`: \`{channel_id: "passive" | "active" | "timeSensitive" | "critical"}\`) makes lower levels silent, keeping them in Notification Center/history. \`timeSensitive\` lets only important alerts sound; \`critical\` lets only critical requests sound. This is separate from muting: a critical request without override permission still receives time-sensitive delivery where applicable.
- **Group settings** (\`groups\`: \`{"channel_id:group_digest": {"mute": end in ms (0 = indefinitely), "quiet": true, "sound": "x.caf"}}\`) mute one kind of message (by the push's \`group\`) until a set time, or always deliver it silently; recipients set them under "Group" in the channel settings. The server applies them at delivery, so all of the recipient's devices and offline catch-up get the silent version. They follow the channel-mute rule: critical requests without override permission are silenced too. The digest is the first 16 bytes of SHA-256(channel ID + U+001F + the group name with surrounding whitespace removed), as 32 hex characters; the server does not store group names. Groups whose name appears only inside ciphertext cannot be matched by the server, so the app silences them on the device. A copy silenced only by group settings also carries \`ring\` (the original \`level\`, \`sound\` and \`call\`): newer app versions keep the original level in history, and if "Unmute" was just tapped on a phone and the server hasn't caught up yet (usually under a minute), that phone rings as usual.

\`muted\` in the response includes deliveries silenced by recipient controls. [Live Activities](#live) follow the same suppression.
`,
  },
  {
    id: "e2e",
    title: "End-to-end encryption",
    md: `
Encrypt the title, body, links, images, copy text and more before sending. Pigeon's server and Apple handle ciphertext; the receiving app decrypts it.

~~~
curl -sO https://{site}/tools/pigeon-send.mjs
PIGEON_KEY={channel_encryption_key} node pigeon-send.mjs https://{site}/{key} --title "Disk full" --body "3% remaining" --copy "df -h"
~~~

- The tool is byte-for-byte identical to \`tools/pigeon-send.mjs\` in the repository and uses only built-in Node modules. Copy the channel encryption key from its encryption settings into \`PIGEON_KEY\` (kept out of shell history), or pass \`--key\`. The URL key can be a [sender token](#tokens).
- Machines without Node (routers, NAS, cron jobs): the [command wrapper](#cli) \`pigeon.sh\` encrypts automatically when \`PIGEON_E2E_KEY\` is set (using node, or python3 if node is missing). People who don't code: add the key to a [web send](#web) link and the browser encrypts.
- Format: AES-256-GCM with a random 12-byte nonce. \`ciphertext\` = base64(ciphertext ‖ 16-byte authentication tag); \`iv\` = base64(nonce). Plaintext is a JSON object with any of: \`title\`, \`subtitle\`, \`body\`, \`markdown\`, \`url\`, \`tags\`, \`copy\`, \`autoCopy\`, \`image\`, \`images\` (an array of strings), \`icon\`, \`sound_url\`, \`group\`, \`sound\`, \`badge\`. Older app versions read only the first three plus \`url\` and \`tags\`; when sending only \`markdown\`, include a \`body\` too so older apps have text to show.
- \`level\`, \`id\`, \`status\`, \`group\`, \`sound\`, \`call\`, \`repeat\`, \`isArchive\`, \`ttl\`, \`action\`, \`delete\` and \`live\` stay outside the ciphertext for delivery (\`group\` and \`sound\` may also go inside; newer apps honor them, but then the server can't tell whether to play a sound or how to group). Button definitions and callback URLs cannot be encrypted because the server uses them to make requests.
- Encryption-only channels return 400 for missing ciphertext, for plaintext titles, bodies, links, copy text or sound URLs outside the ciphertext, or for buttons. Plaintext image and icon URLs are accepted with a note in \`warnings\`. Third-party webhooks, chat-bot formats and MCP send plaintext and cannot use such channels.
- If a key leaks (for example, a sample command ends up in a public log), tap **Change encryption key** in the channel's encryption settings in the app, then give your senders the new key. For 7 days, messages sent with the old key still open and are marked "old key" in history so you can spot senders you missed; after that they no longer decrypt. For groups, current members' devices switch to the new key automatically and existing invite links are revoked.

### Writing your own sender

Any language works with the format above. Each example reads the channel encryption key from the \`PIGEON_KEY\` environment variable, so the key never appears on the command line. Replace the push URL with your own.

Python (\`pip install cryptography requests\`):

~~~
import base64, json, os, requests
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

k = os.environ["PIGEON_KEY"].replace("-", "+").replace("_", "/")
key = base64.b64decode(k + "=" * (-len(k) % 4))
nonce = os.urandom(12)
plain = json.dumps({"title": "Disk full", "body": "3% remaining"}).encode()
sealed = AESGCM(key).encrypt(nonce, plain, None)
requests.post("https://{site}/{key}", json={
    "ciphertext": base64.b64encode(sealed).decode(),
    "iv": base64.b64encode(nonce).decode(),
    "level": "timeSensitive",
})
~~~

Go (standard library only):

~~~
package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"strings"
)

func main() {
	k := strings.TrimRight(strings.NewReplacer("-", "+", "_", "/").Replace(os.Getenv("PIGEON_KEY")), "=")
	key, _ := base64.RawStdEncoding.DecodeString(k)
	block, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(block)
	nonce := make([]byte, 12)
	rand.Read(nonce)
	plain, _ := json.Marshal(map[string]string{"title": "Disk full", "body": "3% remaining"})
	body, _ := json.Marshal(map[string]string{
		"ciphertext": base64.StdEncoding.EncodeToString(gcm.Seal(nil, nonce, plain, nil)),
		"iv":         base64.StdEncoding.EncodeToString(nonce),
	})
	http.Post("https://{site}/{key}", "application/json", bytes.NewReader(body))
}
~~~

PHP (built-in openssl extension):

~~~
$k = strtr(getenv('PIGEON_KEY'), '-_', '+/');
$key = base64_decode($k . str_repeat('=', (4 - strlen($k) % 4) % 4));
$nonce = random_bytes(12);
$plain = json_encode(['title' => 'Disk full', 'body' => '3% remaining']);
$sealed = openssl_encrypt($plain, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $nonce, $tag);
$ch = curl_init('https://{site}/{key}');
curl_setopt($ch, CURLOPT_HTTPHEADER, ['content-type: application/json']);
curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode(['ciphertext' => base64_encode($sealed . $tag), 'iv' => base64_encode($nonce)]));
curl_exec($ch);
~~~

A fixed test vector: key \`AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8\`, nonce \`oKGio6Slpqeoqaqr\` (bytes a0 through ab), plaintext \`{"title":"磁盘满了","body":"剩余 3%","tags":"warning"}\`. The resulting \`ciphertext\` must be exactly \`nToIRDGnZ51YR2Bwhp1bRpYX+PQoMWBAvmxJ4gaJTyM3/+4bErtzDnq+KOp9G+SKZSFkPwOidBcvOSkjWGWxUVsob+zLHnLJsROK3A==\`. If your code produces the same value, the app can decrypt it.
`,
  },
  {
    id: "relay",
    title: "Self-hosted encrypted relay",
    md: `
When a sender cannot encrypt (a router, a monitoring system, a tool that only takes one webhook URL) but you still want end-to-end encryption, run a relay on your own NAS or server. Senders keep sending the same way to the relay's address; the relay encrypts on your machine and hands the message to Pigeon with a [sender token](#tokens). The Pigeon server and Apple only handle ciphertext.

1. In the app, open “Integrations → Self-hosted encrypted relay” and pick one of your own personal channels. The app creates a sender token and builds the configuration (save it as a file straight into a shared folder on your NAS, or copy it, or scan the QR code). It can also set up a [heartbeat monitor](#heartbeat), so you get a push if the relay stops or loses its network, and it suggests turning on [encrypted messages only](#e2e) for the channel.
2. Download the relay and verify the checksum. It is one file that uses only Node's built-in modules (Node 18 or later) and installs nothing. It is built from \`relay/\` in the source repository; anyone can build it again (\`node relay/build.mjs\`) and get the same checksum.
3. Save the configuration as \`relay.json\` (\`chmod 600\`: it holds the channel encryption key and the sender token) and start the relay. With Docker you don't need Node; the offline queue lives in \`pigeon-relay-data\` in the current directory.
4. Point senders at \`http://relay-address:8080/{relay key}\` instead of \`https://{site}/{key}\`. Nothing else changes.

~~~
curl -fsSO https://{site}/tools/pigeon-relay.mjs
curl -fsSO https://{site}/tools/pigeon-relay.mjs.sha256
sha256sum -c pigeon-relay.mjs.sha256 || shasum -a 256 -c pigeon-relay.mjs.sha256
node pigeon-relay.mjs --config relay.json
~~~

~~~
docker run -d --name pigeon-relay --restart unless-stopped -p 8080:8080 -v "$PWD:/data" -w /data --user "$(id -u):$(id -g)" -e TZ=Asia/Shanghai node:22-alpine node pigeon-relay.mjs --config relay.json
~~~

- **Same formats as the server**: path, query, JSON, forms and headers, \`POST /push\`, \`/hook/{key}/{adapter}\` (GitHub, Grafana, Uptime Kuma, Alertmanager…), [chat-bot formats](#compat) and their compatible addresses. Parsing uses the server's own code, bundled in. You choose the relay key in the configuration: to change only the host name in old scripts, use the key from the old address.
- **What is encrypted**: title, subtitle, body, Markdown, link, tags, copy text, image, icon, sound URL and group name, in the [end-to-end encryption](#e2e) format. Older app versions decrypt the title, body and link; images, copy buttons and group names need the new version. Readable message \`id\`s (like \`db-01\`) are replaced with digests derived from the channel key, so replacing, retracting and resolving still work while the server cannot read the original. Group names travel only inside the ciphertext (newer app versions group by them after decrypting). Delivery fields such as level, sound name, \`status\`, repeat and \`ttl\` stay in plain text.
- **Offline queue**: when the Pigeon service is unreachable (network, DNS, server errors, rate limits), the relay answers 200 and queues the message, already encrypted, so nothing readable is written to disk. Only the latest version of each event (same \`id\`) is kept, so if an alert fired and then resolved, only the “resolved” is sent. When the service is back it sends them one by one in the order received, with the original time in \`occurred_at\` (newer app versions show “sent at … · delivered at …” and measure incident durations from it). Messages that waited more than 5 minutes no longer alert as they originally would: alerts that are still firing are sent unchanged; time-sensitive messages alert once, without repeats or call-style ringing; everything else (plain messages, resolutions) arrives silently and still shows up in history and Notification Center. A \`ttl\` counts from when the relay received the message, and messages that expire while queued are not sent. By default it keeps up to 200 messages for 24 hours (\`queue.max_messages\` 10–2000, \`queue.max_hours\` 1–72); beyond that it merges the oldest plain messages into one “Relay caught up N messages” notification listing them. Resolutions and retractions are never merged for being old, and are merged last when the queue is full. Messages for one channel are handed over one at a time, so they arrive in the order received.
- **Configuration**: \`listen\` (a port, or “address:port”), \`server\`, optional \`backup_server\` (used when the main address fails before the request is sent: DNS, connection refused, TLS, connection timeout; not when a connected request times out waiting for an answer, so the same message isn't pushed twice; when \`server\` is the official main address it can be left out and the built-in [backup entrance](#fallback) is used), \`language\` for the relay's own text, the catch-up summary and the note in its heartbeat failure reports (\`zh-Hans\` \`zh-Hant\` \`en\` \`ja\` \`it\` \`tr\` \`ko\`), \`queue\`, optional \`heartbeat\` (a [heartbeat monitor](#heartbeat) address: the relay checks in every 5 minutes, so you get a push if it stops or loses its network, and it reports a failure when queued messages are stuck for 15 minutes) and \`channels\` (each with \`name\` \`key\` \`token\` \`e2e_key\` and optional \`dedupe_seconds\` for local de-duplication). \`--check\` only validates the configuration; \`GET /healthz\` shows the queue and counters.
- **Limits**: this version works with your own personal channels only. Notification buttons (\`actions\`) and callbacks (\`callback\`) are not forwarded: the server would have to request those URLs, so they cannot be encrypted. Ask the Pigeon service directly for receipts. The relay itself speaks plain http and anyone who knows a key can push (just like a push address), so keep it on your local network; to accept pushes from outside, put HTTPS and access control in front of it.
- **What the server still sees**: when messages are sent (including the original time), level, which channel, the sender token's name, event status (firing, resolved, retracted), repeat interval, sound name, \`ttl\`, whether a Live Activity or call-style ringing is requested, whether the message is kept in history, what tapping does, the id digests (enough to tell whether two messages are the same event), the size of the ciphertext, and the IP address of the relay's network. Title, body, link, image, group name and the rest of the content are ciphertext only.
`,
  },
  {
    id: "fallback",
    title: "Backup entrance",
    md: `
${FALLBACK_LEAD_EN}: another domain for the same service. Accounts, channels, push keys and [sender tokens](#tokens) work on both, and pushes reach the same channel.

- **What it protects against**: problems with the main domain's DNS, network route or routing — for example when a network cannot reach the main domain, name resolution fails, or a route is misconfigured. **It does not protect against an outage of the whole service**: both entrances lead to the same backend, so they go down together; the [self-hosted encrypted relay](#relay) queues messages and catches up afterwards.
- **What switches on its own**: the Pigeon app, the [command wrapper](#cli), \`pigeon-send.mjs\` (see [end-to-end encryption](#e2e)) and the [self-hosted encrypted relay](#relay). They switch only when a request to the main address fails before it is sent (name resolution, connection refused, TLS, connection timeout). They do not switch when the server answers with 4xx or 5xx, or when a connection drops or times out after the request was sent, so the same message isn't pushed twice. After switching, the app keeps using the backup entrance and tries the main address again after 10 minutes, going back once it works.
- **Other senders**: the app's push URL page also lists a “Backup Push URL”, which differs only in the domain. Use it only as a fallback: in scripts, send to the backup URL when the main URL can't be reached (the request was never sent), or swap it in for the main URL during an incident. **Don't configure both URLs side by side in monitoring tools**: Alertmanager, Grafana, Uptime Kuma and similar tools send to every configured URL, so on a normal day, when both entrances work, every alert is pushed twice. If you must configure both, turn on “Merge Duplicate Messages” in the app's channel settings so an identical second copy within the window is not pushed.
- **Security**: the backup address is built into the app and the tools; the server never hands it out through its API, and account credentials are only sent to these two built-in addresses. Self-hosted servers never switch to the official backup entrance. The command wrapper and \`pigeon-send.mjs\` accept \`PIGEON_SERVER_FALLBACK\` to name a backup address for a self-hosted server (domain only).
- The mainland China service has no backup entrance.
`,
  },
  {
    id: "web",
    title: "Send from a browser",
    md: `
Share \`https://{site}/send#{key}\` to let someone fill a browser form without coding. The key follows \`#\`, so it is not included when the browser fetches the page.

Prefer a [sender-token](#tokens) form, \`https://{site}/s/{token}\`, for separate permissions. It names the receiving channel and accepts only title, body and alert level. Disable it independently or cap its level without sharing the main push address.

- **Encrypted sending**: append the channel encryption key — \`https://{site}/send#{key}&k={channel_encryption_key}\` or \`https://{site}/s/{token}#k={channel_encryption_key}\`. The browser encrypts the title and message with AES-256-GCM (the same format as the encryption tool) before sending; the key is after the \`#\` and never reaches the server. Encryption-only channels can then be used from the web; their token pages show instructions instead of a plaintext form when the link has no key.
- Without a key, messages sent from the page are plaintext: they pass through the server to Apple. If the channel uses repeat reminders, the message is held until they stop (about 70 minutes at most); if it goes to a personal channel whose receiving device has [Offline Catch-Up](#missed) on, a copy is held for that device until it reports receiving it (72 hours at most).
- The page appears in English or Chinese following the browser's language.
`,
  },
  {
    id: "connect",
    title: "Connect Pigeon: let a tool ask for an address",
    md: `
A tool that wants to notify its users (a NAS dashboard, home automation, your own app) doesn't have to make them copy and paste an address. Give them a link; they tap Allow in Pigeon, and the tool receives a push address.

~~~
pigeon://connect?name=Home%20NAS&state=random-string&callback=https://nas.example.com/pigeon/done
https://{site}/connect?name=Home%20NAS&state=random-string&callback=https://nas.example.com/pigeon/done
~~~

| Parameter | Meaning |
|---|---|
| \`name\` | The tool's name, up to 20 characters. Shown on the confirmation screen and used for the new channel and send token. Defaults to the \`callback\` host |
| \`state\` | A random string up to 512 characters, returned unchanged so you can match the response to your request |
| \`callback\` | Opened after the user allows or denies: an \`https://\` URL or your own app's scheme (such as \`homelab://pigeon\`). \`http:\`, \`tel:\`, \`sms:\`, \`mailto:\`, \`javascript:\` and similar are refused |
| \`icon\` | The tool's icon (https). Not loaded for now: the phone makes no request for an unconfirmed link |

- The user can create a channel named after the tool or pick one of their own. Groups can't be targets (groups only receive), and neither can encryption-only or suspended channels.
- On approval the app opens \`callback?push_url=…&server=…&key=…&state=…\`. \`push_url\` is the push address of a [send token](#tokens) named after the tool; POST to it to send. \`key\` is the token itself and \`server\` the server's base address, for tools that only take a server and a key. Existing parameters in \`callback\` are kept.
- On refusal it opens \`callback?error=denied&state=…\`.
- Only a send token is handed over: it can send notifications to that one channel, notifications show “From: {tool name}”, and the user can turn it off or delete it under Send Tokens in channel settings. The account, the channel's own key and encryption keys are never shared.
- The https form opens the app directly on an iPhone with Pigeon installed. Without the app, or on a computer, it shows a short page with “Open in Pigeon” and a download link. That page sets no cookies, isn't cached, and only passes the link's parameters on to the app.

### Shortcuts

Pigeon adds these actions to Shortcuts, so automations can get an address or send a notification without opening the app:

- **Send Notification with Pigeon**: expand it for link, sound, ring continuously, image URL, group, copy text, message id and repeat interval. It returns the message id, which later actions can use to update or retract the same message.
- **Get Pigeon Push Address**: a channel's push address, just the key, or the web send link. Works offline from this device.
- **Create Pigeon Channel**: returns the new channel's push address.
`,
  },
  {
    id: "mcp",
    title: "AI assistants (MCP)",
    md: `
An MCP-capable AI or coding assistant can notify you, or ask you a quick question on your phone, when a task finishes, fails or needs your decision. In the assistant's MCP settings, add a remote server with Streamable HTTP transport (sometimes labeled \`http\`) at this URL:

~~~
https://{site}/mcp/{key}
~~~

If the assistant uses a configuration file, merge in this entry (if it already has \`mcpServers\`, add only \`pigeon\`):

~~~
{
  "mcpServers": {
    "pigeon": { "type": "http", "url": "https://{site}/mcp/{key}" }
  }
}
~~~

In the app, Integrations → Development & Services → AI Coding Assistants copies the MCP URL and the configuration with the channel URL filled in. To keep the key out of the URL, use \`https://{site}/mcp\` plus the header \`Authorization: Bearer {key}\`:

~~~
{
  "mcpServers": {
    "pigeon": { "type": "http", "url": "https://{site}/mcp", "headers": { "Authorization": "Bearer {key}" } }
  }
}
~~~

After changing the push URL, or to switch to another channel, replace the URL (or the key in the header) of the pigeon entry in the assistant's MCP settings; if an entry with that name is already installed, remove the old one before adding the new one.

Five tools:

- \`notify\` sends a notification. It takes the push parameters: \`title\`, \`subtitle\`, \`body\`, \`markdown\`, \`level\`, \`url\`, \`id\`, \`status\` (\`firing\` / \`resolved\`), \`repeat\` in minutes, \`group\`, \`sound\`, \`image\`, \`call\`, \`ttl\`, \`copy\`, \`tags\` and \`isArchive\`. Other push parameters (\`icon\`, \`badge\`, \`actions\`…) are passed through and noted in \`warnings\`; unknown ones are ignored and noted too. Notifications to a group carry no buttons that collect members' choices or replies (\`http\`, \`reply\`); open-link and copy buttons stay, because groups are receive-only. \`level=critical\` is delivered as \`timeSensitive\`: assistants cannot send alerts that break through silent mode. The result includes the message \`id\` and \`sent_at\` in milliseconds.
- \`ask\` shows a question with 2–3 option buttons (\`question\`, \`options\`, optional \`detail\`, \`url\`, \`level\`, \`unlock\`) and waits up to 45 seconds (25 on the mainland China service), counted from the call, for a tap (\`wait\` can shorten it; 0 returns at once). The first line of the body lists the options, with \`detail\` below. By default the phone must be unlocked to tap an option, so someone holding your locked phone cannot decide for you; set \`unlock: false\` for harmless questions. It returns the \`answer\`, or the message \`id\` so the assistant can call \`check\` later. Personal channels only: groups are receive-only, so ask on a group channel returns a tool error. The options are report-only buttons and need a server with a signing key.
- \`check\` reports the response to a notification: buttons tapped (\`actions\`), who acknowledged or claimed it (\`acked_by\`) and the ask \`answer\` (if you changed your choice, the last tap counts and \`changed_from\` names the earlier one), the same as a [receipt query](#receipts). \`responded\` means someone responded. It cannot tell whether you only read it: read positions only sync your own devices and are never shown to senders. \`wait\` waits up to 45 seconds (25 on the mainland China service) for something new. It shares the receipt limit of 60 per channel per minute.
- \`retract\` withdraws a notification, like \`delete=1\`.
- \`resolve\` marks it resolved and stops repeat reminders. With \`title\` and \`body\` it replaces the notification with the resolved version (\`passive\` by default); without them it only stops the reminders and shares the check limit of 60 per minute.

Through a [sender token](#tokens), check, retract and resolve only reach that token's own messages. Everything follows the same deduplication, quiet hours, reminder, rate-limit and group rules as ordinary push.

~~~
curl https://{site}/mcp/{key} -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"notify","arguments":{"title":"Test","body":"Sent through MCP"}}}'
~~~

- Stateless: no session IDs or SSE streams; one JSON response per request. Supported versions: \`2026-07-28\` (version and \`MCP-Protocol-Version\`/\`Mcp-Method\` headers supplied on each request), plus \`2025-11-25\`, \`2025-06-18\` and \`2025-03-26\` (initial \`initialize\` handshake).
- MCP content passes through Pigeon's server as **plaintext**. Do not include passwords or secrets. Use [pigeon-send.mjs](#e2e) for encryption. Encryption-only channels do not support MCP.
- Give each assistant a [sender token](#tokens) at \`https://{site}/mcp/{token}\` to identify the source and limit level/rate. Deleting that token revokes access, returning 410.
`,
  },
  {
    id: "cli",
    title: "Command-line wrapper",
    md: `
A POSIX shell script requiring only \`sh\` and \`curl\`. The app's command-line integration has an installation command with the channel address filled in:

~~~
mkdir -p ~/.local/bin ~/.config/pigeon
curl -fsSL https://{site}/tools/pigeon.sh -o ~/.local/bin/pigeon
chmod +x ~/.local/bin/pigeon
echo '{key}' > ~/.config/pigeon/key && chmod 600 ~/.config/pigeon/key
~~~

macOS does not include \`~/.local/bin\` in the default \`PATH\`. Add \`export PATH="$HOME/.local/bin:$PATH"\` to \`~/.zshrc\`, or invoke \`~/.local/bin/pigeon\` directly.

~~~
pigeon send "Backup complete" "Finished in 3 minutes"
df -h | pigeon send "Disk usage" -
pigeon run -- make release
pigeon run --id nightly -- ./backup.sh
~~~

- \`pigeon run\` displays command output normally, then reports success/failure with exit code, duration, hostname and the last 5 lines. Failures are time-sensitive. It returns the original exit code, preserving script/cron behavior.
- With \`--id\`, failure sends \`status=firing\` and success \`status=resolved\`, stopping [reminders](#repeat) from a previous failure. \`--quiet\` makes success silent while failure still alerts.
- Other options: \`--level\`, \`--url\`, \`--group\`, \`--sound\` (see [sounds](#sounds)), \`--repeat\`, \`--status\`, \`--title\`, \`--encrypt\`.
- The key comes from \`PIGEON_KEY\`, then \`~/.config/pigeon/key\`. Either can hold a key, [sender token](#tokens) or full push URL. It is passed to curl on standard input, not in command-line arguments.
- **End-to-end encryption**: put the channel encryption key in \`PIGEON_E2E_KEY\` or \`~/.config/pigeon/e2e-key\`, and the title, body and link are encrypted on this machine before sending. It uses node, or python3 with \`cryptography\` if node is missing; with neither, it stops with an error instead of quietly sending plaintext. \`--encrypt\` makes encryption mandatory: no key is an error too. Very long bodies are shortened first so the ciphertext fits in one push.
- The downloaded file is byte-for-byte identical to repository \`tools/pigeon.sh\`. [Read it](/tools/pigeon.sh) before downloading.
`,
  },
  {
    id: "selftest",
    title: "Notification diagnostics and drills",
    md: `
The app's notification diagnostics investigate delivery when settings appear correct: unregistered devices, wrong APNs environment, invalid tokens or Apple rejection. It checks local settings, then requests a real push to measure server-to-device delivery time.

Endpoint: \`POST /account/{id}/selftest\` with \`Authorization: Bearer {account_secret}\`, up to 20 requests per account per minute. All body fields are optional:

| Field | Meaning |
|---|---|
| \`token_prefix\` | First 12 characters of the current device's push token, or the full token. Only it gets the test notification; others get background probes. |
| \`environment\` | Actual \`sandbox\` / \`production\` environment, checked against registration |
| \`drill\` | \`true\` starts an alert drill |
| \`channel_id\` | Drill channel; otherwise the first personal, non-encryption-only channel |
| \`drill_resolve\` | Drill message ID to resolve |

- **Delivery timing:** silent, not archived and expires after 10 minutes. The payload's \`selftest\` is a random identifier. Response: raw APNs results per device (\`devices\`), local registration (\`this_device\`), channels delivered silently (\`silenced\`: personal muting, quiet hours or higher minimum level), and \`problems\`: \`not_registered\`, \`environment_mismatch\`, \`device_invalid\`, \`push_failed\`, \`no_devices\`.
- **Drill:** sends a time-sensitive personal-channel test with acknowledgement. A following sweep repeats around one minute later (\`drill.remind_at\`). Acknowledgement follows the normal flow; \`drill_resolve\` sends recovery. Real controls still apply, with \`problems\` including \`quiet_hours\`, \`muted\`, \`min_level\` and \`repeat_skipped\`. Channel-default [Live Activities](#live) start and end with the drill. Group and encryption-only channels cannot be used.
- Diagnostic records contain only a random identifier, timestamp and channel ID, expiring after 10 minutes.
`,
  },
  {
    id: "readthrough",
    title: "Read status across devices",
    md: `
After a message is read on one device, others mark it read and remove the corresponding Notification Center entries on refresh. Account \`readThrough\` maps channel IDs to millisecond timestamps. Messages with \`sent_at\` no later than the channel's timestamp are read. Update via \`prefs_patch\` in \`PATCH /account/{id}\`.

- Values only move forward; older values are ignored in both per-entry and full updates. Older app versions omitting this field preserve it. Set an entry to \`null\` to remove it.
- Values more than 10 minutes ahead of server time are capped at that boundary, preventing a fast device clock from marking all future messages read.
- Only a timestamp is stored, not a list of read messages. Deleting a channel or leaving a group removes its entry.
`,
  },
  {
    id: "missed",
    title: "Offline catch-up",
    md: `
While a phone is switched off, has no signal or is in Airplane Mode, Apple keeps only the latest notification for each device and drops the earlier ones. For devices with Offline Catch-Up enabled (Settings → Privacy & Security in the app, on by default), the server keeps a copy of every message that a **personal channel** pushes to that device. When the app returns to the foreground it fetches what it missed, adds it to history and labels it as caught up. Senders do not need to change anything.

- Personal channels only: groups you join and groups you create are never stored. Messages the sender chose not to archive (\`isArchive=0\`, \`ttl\` ≤ 0), notification checkups and repeated-reminder resends are not stored.
- The stored copy is exactly the notification content sent to that device; end-to-end encrypted messages are stored as ciphertext only. Each device holds at most 200 messages, oldest dropped first. Copies are deleted after 72 hours, or at the message's own \`ttl\` expiry if sooner.
- A newer version with the same \`id\` replaces the older one. A retraction (\`delete=1\`) replaces the copy with a content-free retraction marker, so messages retracted while the device was offline are also removed from its history.
- Copies are deleted once received: the notification extension reports received IDs in batches, and the app reports them when it returns to the foreground. Older app versions never enable the feature, so nothing is stored for them.

The app calls these endpoints itself; senders do not need them. They are listed so you can verify what the server stores. All require \`Authorization: Bearer {account_secret}\`; \`{push_token}\` may be the full token or a prefix of at least 12 characters:

| Request | Meaning |
|---|---|
| \`PUT /account/{id}/devices/{push_token}/missed\` | Enables it. Returns \`{"missed": true, "keep_hours": 72, "max_messages": 200}\`. The account device view gains \`"missed": true\`. |
| \`DELETE /account/{id}/devices/{push_token}/missed\` | Disables it and deletes stored copies immediately (\`deleted\` is the count). |
| \`GET /account/{id}/devices/{push_token}/missed?since={ms}\` | Messages sent after \`since\`, oldest first, up to 200 per call: \`{"missed", "messages": [{"at", "payload"}], "more", "now"}\`. \`payload\` is identical to what the device was sent; a retraction marker's \`payload\` has \`delete: "1"\`. |
| \`POST /account/{id}/devices/{push_token}/received\` | \`{"messages": [{"channel_id", "id", "sent_at"}]}\`, up to 500 per call. Deletes those copies (only versions sent no later than \`sent_at\`) and returns \`{"removed"}\`. |
`,
  },
  {
    id: "backup",
    title: "Backup and restore for operators",
    md: `
KV is the service's only storage. There is no server export endpoint. Backups read KV using the local Wrangler login: only someone able to deploy this Worker can back up or restore it.

~~~
npm run backup
npm run backup -- --verify ~/pigeon-backups/pigeon-kv-20260927-031500.json.gz
npm run backup -- --restore <backup_file>
npm run backup -- --restore <backup_file> --apply
~~~

- **Export:** gzipped JSON under \`~/pigeon-backups/\` by default, mode 600, with a SHA-256 checksum. As sensitive as production data; the script refuses repository destinations. \`--prefix\` exports selected prefixes. Messages held by [offline catch-up](#missed) (\`miss:\`) are skipped unless you pass \`--prefix miss:\`.
- **Verify:** \`--verify\` checks version, count, checksum and record shapes; a one-byte change is detected.
- **Restore:** \`--restore\` defaults to a dry run showing creates, overwrites and expired skips. Only \`--apply\` writes; restore never deletes existing records.
- All operations accept \`--local\` for \`wrangler dev\` KV or \`--persist-to <directory>\` for another local store, allowing rehearsals without production access.
`,
  },
  {
    id: "faq",
    title: "Frequently asked questions",
    md: `
### Notifications are not arriving

- Run the app's [notification diagnostics](#selftest) to locate the failure.
- Allow Pigeon in iOS Settings → Notifications. Focus can suppress alerts; \`level=timeSensitive\` is for important messages, subject to system permissions.
- Check \`delivered\` (devices reached), \`muted\` (silent due to recipient muting, minimum level, or a muted/always-silent \`group\`) and \`quieted\` (channel quiet hours).

### My push address was exposed

Use Change Push URL in channel settings. The old address immediately stops working and returns 410 for 30 days. Update connected services. Assign [sender tokens](#tokens) per source so a later leak needs only one revocation.

### How many pushes per minute?

- Each channel alerts normally for about 60 messages a minute. Further messages are still delivered, silently: no sound or screen wake, still in Notification Center and history, with \`throttled: "quiet"\` in the response and a note in \`warnings\`. Beyond about 300 the server returns 429 with \`Retry-After\`; try again after a minute.
- For your own personal channel you can turn on High-Volume in the app's channel settings: about 300 a minute alert normally, and up to about 1,200 are delivered silently. Use it for bursty sources such as SMS forwarding or batch jobs. Groups cannot use it, because every push would ring on every member's phone. API: \`PATCH /account/{id}/channels/{cid}\` with \`{"burst": true}\` to turn it on or \`{"burst": false}\` to turn it off, changing nothing else; groups get 400. Through the API: \`PATCH /account/{id}/channels/{cid}\` with \`{"burst": true}\` to turn it on or \`{"burst": false}\` to turn it off (\`Authorization: Bearer {account_secret}\`, owner only; other policy settings stay as they are). A group returns 400 \`burst_personal_only\`.
- The numbers are approximate: counting happens separately at each edge location, so they are not exact quotas. Responses from path pushes, \`/push\` and \`/hook\` state the channel's tiers in \`RateLimit-Policy\` (see [responses](#responses)). When a personal channel without High-Volume is throttled, the response note and the owner's notice point to the switch.
- Messages beyond the normal tier are delivered silently, not dropped; only those beyond the limit are refused. Path pushes, \`/push\`, \`/hook\`, chat-bot formats, MCP and heartbeat alerts share one allowance. The channel owner gets one notice per hour when a channel is throttled.
- Pigeon never blocks your IP for sending errors. On the push path only lookups of unknown keys are counted per source IP (30 a minute; beyond that, 429 for that minute). Normal pushes are unaffected.
- For a runaway script, give it its own [sender token](#tokens) with a per-minute limit. It hits its own limit first without using the channel's allowance, so other sources keep working.
- Apple may also throttle a single device: when one phone receives too many in a short time, Apple delays delivery, and while a phone is offline Apple keeps only the latest notification per app. The server cannot control that layer; for personal channels, [Offline Catch-Up](#missed) restores what was missed. Send updates about the same event with the same \`id\` so they replace each other.

### How long can a notification be?

Apple's push limit is 4 KB, roughly 1,100 Chinese characters across title/body. The server truncates excess text, adds a marker and delivers with \`"truncated": true\` in the response.

### Can I use plain HTTP?

No. HTTP push requests return 400 because the address and content could be exposed in transit.

### What does the server store?

Bodies are not normally persisted. There are five exceptions: temporary storage during repeat reminders (about 70 minutes at most), messages from personal channels held for devices with [Offline Catch-Up](#missed) on until they report receiving them (72 hours at most), temporary storage while a sender's push to many keys waits in the background queue (deleted once sent, 24 hours at most; each key's result is kept encrypted for 24 hours, without content), content voluntarily attached to reports, and button labels/replies in 7-day action receipts. See the [privacy policy](/privacy) for the full inventory. The server is [open source](https://github.com/nibedge/pigeon-server), and \`/info\` identifies its deployed commit.

### Can I host the server myself?

You can deploy it for study and auditing. iOS pushes require the app developer's signing credentials, so the official Pigeon app receives pushes from {site}. Use [end-to-end encryption](#e2e) to keep content unreadable to the server.

More questions: [help and support](/support).
`,
  },
];

const EXTRA_STYLE = `
  :root{color-scheme:light dark}
  pre{
    margin:0 0 1rem;background:var(--surface);border:1px solid var(--line);border-radius:8px;
    padding:.8rem 1rem;overflow-x:auto;font:13px/1.65 ui-monospace,"SF Mono",Menlo,Consolas,monospace;color:var(--ink-2);
  }
  .table{overflow-x:auto;margin:0 0 1rem}
  .table table{margin:0}
  td code{overflow-wrap:anywhere}
  .toc{columns:2 12rem;column-gap:1.5rem;margin:0 0 1rem;padding-left:1.3rem;color:var(--ink-2)}
  .toc li{margin-bottom:.3rem;break-inside:avoid}
  section{scroll-margin-top:1rem}
  h2 a.self{color:inherit;text-decoration:none}
  h2 a.self:hover::after{content:" #";color:var(--ink-3)}
`;

export function docsPageEn(host: string): string {
  const site = escapeHtml(host);
  const toc = DOC_SECTIONS_EN.map(
    (section) => `<li><a href="#${escapeHtml(section.id)}">${escapeHtml(section.title)}</a></li>`,
  ).join("\n");
  const body = DOC_SECTIONS_EN.map(
    (section) =>
      `<section id="${escapeHtml(section.id)}">\n<h2><a class="self" href="#${escapeHtml(section.id)}">${escapeHtml(section.title)}</a></h2>\n${renderMarkdown(section.md.replaceAll("{site}", host))}\n</section>`,
  ).join("\n\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Documentation — Pigeon</title>
${pageMeta(host, "/docs", "Pigeon Documentation", "Push parameters, sender tokens, webhook adapters, monitoring, notification actions, receipts, Live Activities, groups, end-to-end encryption, MCP and command-line tools.", "en")}
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>${DOC_STYLE}${EXTRA_STYLE}</style>
</head>
<body>
<div class="wrap">
<h1>Documentation</h1>
<p class="meta">Pigeon · Feature reference updated ${DOCS_UPDATED} · English edition December 1, 2026</p>
<ul class="toc">
${toc}
</ul>
${body}
<footer>Pigeon · ${site} · <a href="/">Home</a> · <a href="/support">Help &amp; support</a> · <a href="/privacy">Privacy policy</a> · <a href="/terms">Terms of use</a></footer>
</div>
</body>
</html>`;
}
