import { DOC_STYLE } from "./docstyle";
import { OFFICIAL_BACKUP_HOST } from "./entrances";
import { escapeHtml } from "./invite";
import { pageMeta } from "./seo";
import { CONTACT, SOURCE_URL, type Contact } from "./support";
import { contactListEn } from "./support.en";

/** Keep the data inventory, retention periods, and limits in sync with privacy.ts. */
export function privacyPageEn(host: string, contact: Contact = CONTACT): string {
  const updated = "2026-12-03";
  const site = escapeHtml(host);
  const operator = contact.operator
    ? `<h2>Who handles your information</h2>
<p>Pigeon (the App and the service at ${site}) is operated by <strong>${escapeHtml(contact.operator)}</strong>, the personal information processor referred to in this policy. Contact details are provided below.</p>
`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Privacy Policy — Pigeon</title>
${pageMeta(host, "/privacy", "Privacy Policy — Pigeon", "What Pigeon collects, how long it is retained, and who can access it, with details you can verify against the server source code.", "en")}
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>${DOC_STYLE}</style>
</head>
<body>
<div class="wrap">

<h1>Privacy Policy</h1>
<p class="meta">Pigeon · Last updated ${updated}</p>

<h2>Choose the policy for your service</h2>
<p>Pigeon's international service (<code>nfo.im</code>${OFFICIAL_BACKUP_HOST ? `, and its backup entrance <code>${escapeHtml(OFFICIAL_BACKUP_HOST)}</code>: the same service with the same data` : ""}) and mainland China service (<code>pigeon.fhr.cool</code>) use separate accounts and storage. Accounts, keys and history are not automatically transferred between them. The applicable policy depends on the service you select in the app, not your App Store country or browser location. For a self-hosted service, also consult its operator's policy.</p>
<p><strong>Mainland China service:</strong> personal notifications and synchronization between your own devices do not require a phone number. Before using groups across accounts, you must verify a phone number through Alibaba Cloud SMS authentication. Accounts and business data are processed separately on an Alibaba Cloud instance in mainland China, and any phone numbers you provide are encrypted in this service's database. Necessary security logs include source IP addresses, ports where available and operation results, and are retained for six calendar months plus one day. Necessary identity links retained after account deletion have restricted uses and are kept for no longer than that period. Report evidence is kept for 90 days after case closure, and encrypted backups for up to 14 days. Open cases and lawful preservation follow the full policy.</p>
<p>Mainland notifications also require Apple APNs to process push tokens and notification payloads; using a mainland server does not mean that all data processing occurs there. See the <a href="https://pigeon.fhr.cool/en/privacy">mainland China privacy policy</a> for the full data inventory, recipients, retention and rights, and <a href="https://pigeon.fhr.cool/en/support">mainland service support</a> for questions or rights requests. Check the app for registration availability.</p>
<h2>International service privacy policy</h2>
<p><strong>The remaining sections apply only to the international service.</strong> Their registration, Cloudflare storage, IP handling, report retention and deletion rules do not apply to the mainland China service.</p>

<div class="callout">
  <p>Pigeon’s international service lets you create an account without an email address or phone number. It has no ads or third-party analytics SDKs. To synchronize devices and support notification actions, the server stores necessary read positions, acknowledgments, and button interactions; these are not used for behavioral analytics or advertising. Notification history stays on your devices (if you turn on iCloud history, a copy is also kept in your own iCloud, which we cannot see). Push content passes through the server to Apple without a retained copy, with five exceptions: temporary storage for repeated reminders (up to approximately 70 minutes), messages from your own channels held for your devices by Offline Catch-Up (deleted once the device reports receiving them, at most 72 hours, and you can turn it off in the App), temporary storage while a sender's push to many recipients waits in the queue (deleted once sent, at most 24 hours), a message you choose to attach to a report (90 days), and button names or reply text recorded in receipts when someone uses a notification action (7 days).</p>
</div>

${operator}<h2>What we store</h2>
<p>The server stores only the records listed below, as needed to deliver notifications, operate groups, and prevent abuse. They are stored with Cloudflare (see “Who processes your data”).</p>
<p>To recover the service after a storage failure, the operator may export a copy of these records using the backup script in the public source repository (<code>npm run backup</code>). The copy is stored on the operator's own computer, accessible only to the operator, and used only to restore the service. It contains the same records that were online at the time of export, including any temporarily stored repeated reminders and reports (messages held by Offline Catch-Up are not exported). Data you delete remains in backups made before deletion until those backups are deleted.</p>

<h3>Accounts and devices</h3>
<table>
  <thead><tr><th>Data</th><th>Purpose and retention</th></tr></thead>
  <tbody>
    <tr>
      <td><strong>Device push tokens</strong></td>
      <td>Apple uses these to identify the app and device receiving notifications. Tokens are generated by the system and may be linked to an Apple Account; they are not anonymous data. We rely on Apple’s responses to determine when a token is invalid. During registration, the server first sends an invisible background push to check that the token works. Tokens are deleted when you remove a device or delete your account.</td>
    </tr>
    <tr>
      <td><strong>Device names</strong></td>
      <td>These help you identify devices in your list. If you are a group member, the owner can also see them in the member list. The default is the model name, such as “iPhone”; you can change it in the App. iOS does not give the App the personal name you assigned to your phone in system settings.</td>
    </tr>
    <tr>
      <td><strong>Account identifiers and credentials</strong></td>
      <td>Your account id is randomly generated. Credentials are stored only as irreversible SHA-256 hashes. The server has no plaintext copy, and we cannot recover it.</td>
    </tr>
    <tr>
      <td><strong>Display name (optional)</strong></td>
      <td>The name you choose is used only in groups: member lists, showing who is handling a message, and notifications telling the owner who joined. Invitation pages for groups you create display your name to anyone with the invitation link. Without a name, you appear with a default member label followed by the last four characters of your account id.</td>
    </tr>
    <tr>
      <td><strong>Personal preferences</strong></td>
      <td>Pins, mute settings, folders, per-channel and default sounds (file names only; sound files are not uploaded), personal group names, whether to load a group's images, minimum alert levels for each channel, whether a group's critical messages may override your mute setting, and sounds chosen per alert level, including whether they take precedence over per-channel sounds. It also includes your settings for message groups (the group push parameter): a digest of the group name (not the name itself), plus that group's mute end time, sound, and whether it is always delivered silently; when a push arrives, the server uses them to deliver that group's messages silently. For a group whose name appears only inside ciphertext, the settings stay on your device and not even the digest is uploaded. These keep your devices in sync.</td>
    </tr>
    <tr>
      <td><strong>Read positions</strong></td>
      <td>A timestamp marking how far you have read in each channel, without a list of individual messages or any content. Other devices use it to mark messages as read. It is deleted when you delete the channel or leave the group.</td>
    </tr>
    <tr>
      <td><strong>Blocked list (optional)</strong></td>
      <td>The account identifiers of owners you block, and their display names at the time. Used only to reject their future invitations. You can unblock them at any time.</td>
    </tr>
    <tr>
      <td><strong>Terms acceptance time</strong></td>
      <td>When you first agreed to the Terms of Use. The App asks you to confirm the terms before creating a group, converting a channel into a group, or generating an invitation.</td>
    </tr>
    <tr>
      <td><strong>Live Activity tokens (optional)</strong></td>
      <td>Devices with “Show Incidents as Live Activities” enabled (on by default) send Apple's Live Activity tokens to the server. One is attached to the device record to start an ongoing alert on the Lock Screen and Dynamic Island. Another is registered for each activity to update it to show who is handling it or that it has recovered. The event's start and end times and the assignee's display name are also stored. Titles and bodies are not stored: they are sent to the phone in the initial push and are not handled again. Activity tokens are deleted when an event recovers or is retracted; remaining activity data expires after at most 12 hours. The device-level token is deleted when the setting is disabled, the device is removed, or the account is deleted.</td>
    </tr>
    <tr>
      <td><strong>Apple Watch push tokens (optional)</strong></td>
      <td>When Pigeon is installed on the paired Apple Watch (in the iPhone's settings, “Watch Pushes” defaults to “Watch as Backup” and can be set to “Off”), Pigeon on the watch gets its own push token from Apple and the paired iPhone registers it with the server, together with the watch's name, which iPhone it is paired with, and the alert style you chose. Account credentials stay on the iPhone and are never sent to the watch. When the watch is set as a backup, the iPhone reports “received” for each notification: the server keeps only a hash of the channel and message identifiers and deletes it after 2 minutes. Only if no report arrives within about 20 seconds is the message pushed to the watch; a hash of what was pushed is kept for 72 hours so a later retraction also removes it from the watch. If a message is retracted before it reaches the watch, the same hash is kept with the time of the retraction for 2 minutes so it is no longer pushed to the watch. Notifications pushed to the watch pass through Apple just like those for the iPhone and are not stored; end-to-end encrypted messages are sent as ciphertext only. Deleted when you set “Watch Pushes” to “Off”, remove that iPhone, or delete the account.</td>
    </tr>
    <tr>
      <td><strong>Device-to-account associations</strong></td>
      <td>A SHA-256 hash of the device push token (not the token itself), mapped to account ids that registered it. This enforces the limit of 3 accounts per device. The association expires one year after the last registration. Deleting an account removes its id from the association.</td>
    </tr>
    <tr>
      <td><strong>Invalid-token and device-removal records</strong></td>
      <td>These also contain only SHA-256 token hashes and expire after 30 days. They record tokens Apple has declared invalid, so pushes stop going to them, and devices removed from an account on another device (including the account and removal time), so they cannot silently register themselves again.</td>
    </tr>
    <tr>
      <td><strong>Notification check records</strong></td>
      <td>When you run a notification check or alert drill in the App, the server records a random identifier, send time, and the drill channel so it can recognize the later request to end the drill. No notification content is stored. Records expire after 10 minutes.</td>
    </tr>
  </tbody>
</table>

<h3>Channels and groups</h3>
<table>
  <thead><tr><th>Data</th><th>Purpose and retention</th></tr></thead>
  <tbody>
    <tr>
      <td><strong>Channel settings</strong></td>
      <td>The name, icon, default push parameters (which may include a callback URL, notification actions, and whether to use Live Activities), quiet hours, deduplication window, encrypted-only setting, High-Volume setting, and when the channel became a group (used to decide whether push URLs replaced before then can still be restored). Push totals and the most recent push time help identify noisy sources. If you chose “Keep Old URL for 7 Days” when changing the push URL, the old URL is kept on the channel like the push URL itself, together with the time it stops working (it can still push until then); it is deleted the next time the channel is changed after it stops. Deleted when the channel is deleted.</td>
    </tr>
    <tr>
      <td><strong>Sender tokens (optional)</strong></td>
      <td>Push credentials the channel creator issues for individual sources: name, associated channel, level and rate limits, disabled status, usage count, and most recent use. The token itself is stored only as a SHA-256 hash and its last four plaintext characters, so you can identify it in the list. The full token is shown to the creator only once, on creation. Deleted when the token or channel is deleted; deleted tokens also leave a retired-address record described below.</td>
    </tr>
    <tr>
      <td><strong>Retired addresses</strong></td>
      <td>For replaced push URLs and deleted sender tokens, the server stores a SHA-256 hash, associated channel, replacement or deletion time, and the last time the creator was notified. Deleted tokens also retain their name so the notification can identify them. Replaced push URLs also record why they were replaced (replaced by the creator, converted to a group, or replaced by restoring an old address) and whether the channel was a group at the time. During the 30 days, the channel creator can restore a replaced address, except one replaced before the channel became a group; restoring deletes that address's record. Records expire 30 days after the address stops working. Deleting a channel also removes its 20 most recently retired addresses; older records expire at the end of 30 days. During this period, requests to a retired address receive an “address disabled” response, and the creator receives a reminder at most once a day. The reminder includes the request's entry point and sending program, such as curl/8.4.0; these details appear only in the reminder and are not stored. When changing the push URL of a personal channel, the creator can choose “Keep Old URL for 7 Days” (off by default, so the old URL stops immediately; not available for groups). For those 7 days the old URL keeps pushing: its record is created when it is replaced and also stores when it stops and when the creator was last reminded during those days. Pushes to the old URL are delivered as usual, and the creator receives at most one “old URL still in use” reminder a day, with the same entry-point and program details, which are not stored. The old URL stops when the 7 days end, or earlier if the push URL is changed again, another old URL is restored, the channel becomes a group, or the creator chooses “Stop Old URL Now”; the 30 days above count from that moment.</td>
    </tr>
    <tr>
      <td><strong>Group membership and banned lists</strong></td>
      <td>Members' account ids. Owners can see members' display names and device names to identify them; members cannot see the channel's push URL. If an owner removes a member and bans rejoining, that member's account id is recorded. Deleted when the group is deleted.</td>
    </tr>
    <tr>
      <td><strong>Invitation codes</strong></td>
      <td>The codes generated by owners, their associated groups, and creation and expiration times. Deleted automatically after 7 days; owners can revoke them at any time.</td>
    </tr>
    <tr>
      <td><strong>Wrapped group keys</strong></td>
      <td>For an end-to-end encrypted group you join, the server keeps a copy of its key for your devices. It is encrypted with the master key that exists only on your devices, so the server cannot decrypt it. When an owner changes the encryption key, the server also keeps the new key for current members (encrypted with the previous group key, so the server cannot decrypt it either; given only to people still in the group; at most the last 10 changes) and records how many times the channel's key has changed (a number). Deleted with the group.</td>
    </tr>
    <tr>
      <td><strong>Acknowledgment records</strong></td>
      <td>When you tap “I'm on it” in a group, or “Got It” in your own channel, the server records who acknowledged which message: display name, account id, and message id, with no notification content. This prevents two people from taking the same task. Deleted automatically after 24 hours, or earlier if the message recovers or is retracted.</td>
    </tr>
    <tr>
      <td><strong>Callback secrets (optional)</strong></td>
      <td>A random secret is generated the first time the channel creator views it, or the first time a callback or notification-action request needs to be sent. The server signs these requests for you, so it stores the original secret, not a hash. Only the creator can view or reset it. Deleted when the channel is deleted.</td>
    </tr>
    <tr>
      <td><strong>Suspension records</strong></td>
      <td>The time and reason a channel was suspended for violating the Terms of Use, retained to review appeals.</td>
    </tr>
    <tr>
      <td><strong>Monitors (optional)</strong></td>
      <td>Website and heartbeat monitors you create: name, URL or keyword to check, interval, alert intensity, paused status and maintenance windows, latest state, and latest check or heartbeat time. Availability history includes the 20 most recent state changes; results and response times for every check in the last 24 hours (task duration for heartbeats); and hourly healthy and unhealthy durations for the last 30 days. Descriptions attached to task-failure reports are not stored. Monitor data is deleted when the monitor, destination channel, or account is deleted. A deletion marker remains for 10 minutes to reject late heartbeats.</td>
    </tr>
  </tbody>
</table>

<h3>Messages and reports</h3>
<table>
  <thead><tr><th>Data</th><th>Purpose and retention</th></tr></thead>
  <tbody>
    <tr>
      <td><strong>Repeated reminders (optional)</strong></td>
      <td>If the sender requests repeated reminders, or they are set in the channel defaults, the server temporarily stores the message's push parameters, including its title and body, so it can resend it every few minutes. For end-to-end encrypted messages, only ciphertext is stored. Reminders stop and the record is deleted when someone acknowledges or takes the task, the message recovers or is retracted, or one hour has passed. Maximum retention is approximately 70 minutes.</td>
    </tr>
    <tr>
      <td><strong>Offline Catch-Up (can be turned off)</strong></td>
      <td>While a phone is switched off or has no signal, Apple keeps only the most recent notification for each device, and earlier ones are lost. So when a device has Offline Catch-Up turned on (<strong>Settings → Privacy &amp; Security</strong> in the App, on by default), the server keeps a copy of every message that <strong>your own channels</strong> push to that device: the notification content as sent to it, including the title and body (only ciphertext for end-to-end encrypted messages). When the App returns to the foreground it fetches what it missed while offline. The device reports what it has received (the notification extension in batches, and the App when it returns to the foreground), and the server then deletes those copies. Copies nobody fetches are deleted automatically after at most 72 hours, and each device holds at most 200. When a message is retracted, its copy is replaced by a retraction marker containing only the message identifier. Messages the sender chose not to archive, and messages whose lifetime has passed, are not stored. Groups you join and groups you create are never stored. Turning off Offline Catch-Up, removing the device, or deleting your account deletes the stored copies immediately.</td>
    </tr>
    <tr>
      <td><strong>Queued batch pushes (when a sender uses them)</strong></td>
      <td>When a sender pushes to more than 28 push addresses at once (up to 500), or to a batch that reaches too many people and devices to send in one request, the server hands the message's push parameters, including the title and body (only ciphertext for end-to-end encrypted messages), together with that batch's push addresses to Cloudflare's queue (Cloudflare Queues) and sends them out in several rounds, deleting them once sent. Anything still queued after 24 hours is not sent and is deleted. The result for each address (the address, status code, message identifier, how many devices received it, and why it failed, without any content) is kept for 24 hours so the sender can look it up; it is stored encrypted with a batch ID that is returned only to the sender and that the server no longer keeps once the batch is sent. The mainland China service does not queue; it sends the whole batch immediately.</td>
    </tr>
    <tr>
      <td><strong>Expiry retractions (optional)</strong></td>
      <td>If the sender gives a message a lifetime (<code>ttl</code>), the server records the channel ID, message ID, expiry time, and which devices received the message (only a digest of each device's push token) so it can push those devices a retraction that removes the notification from the Lock Screen and Notification Center when it expires. Only these fields are stored, not the title or body. Deleted once the retraction is sent, or when a newer version of the same ID is pushed or retracted. Lifetimes are capped at 30 days, and the record is kept at most 1 extra day.</td>
    </tr>
    <tr>
      <td><strong>Deduplication hashes (optional)</strong></td>
      <td>See the explanation below. Retained for at most 1 hour.</td>
    </tr>
    <tr>
      <td><strong>Grouped-alert records (optional)</strong></td>
      <td>For alerts received through the Alertmanager adapter, the server records which alerts in a group have already been pushed. It can then send only new alerts when the group changes, without repeatedly notifying you about alerts that are still firing. Records contain only Alertmanager's label-derived alert fingerprints and firing times, not alert content. Deleted when the entire group resolves, or automatically after 2 days without an update.</td>
    </tr>
    <tr>
      <td><strong>Receipts and callbacks (optional)</strong></td>
      <td>Created only for pushes with notification actions or a callback URL. If someone taps an action that makes a server-side request, or writes a reply, the server records their display name, the time, button name, outbound request status code, and reply text. If a push includes a callback URL, that URL and the callback send time are recorded. The push title and body are not included. Deleted automatically after 7 days.<br>When you use these buttons or acknowledge a message with a callback URL, the server sends your display name, interaction time, and button name (and reply text, if any) to the sender's specified URL. This tells the sender who handled the event and when.</td>
    </tr>
    <tr>
      <td><strong>Content reports (optional)</strong></td>
      <td>The reason and additional details you submit when reporting a group, any message content you choose to attach, the reported channel, and your account id. Used only to handle violations and deleted automatically after 90 days. Reports are also pushed to our moderation channel, including the first 200 characters of any attached content.</td>
    </tr>
    <tr>
      <td><strong>Abuse-prevention counters</strong></td>
      <td>Reports and attempts to restore an old push URL per account per hour (deleted after 2 hours), counters that combine report notifications for the same group (7 days), and markers indicating that the creator has already been notified of push rate limiting (1 hour). These contain only counts and times, without content.</td>
    </tr>
    <tr>
      <td><strong>Notification history</strong></td>
      <td>Used to browse and search past notifications. It is stored <strong>on your own devices</strong>, not on the server. If you turn on “Save History to My iCloud”, a copy is also kept in your own iCloud, likewise without passing through the server; see “Optional iCloud history” below.</td>
    </tr>
  </tbody>
</table>

<div class="callout">
  <p><strong>About deduplication hashes:</strong> if you enable duplicate-message merging for a channel, the server stores a <strong>truncated hash</strong> of recently pushed content. It calculates SHA-256 from the channel id and fields including title, subtitle, body, and level, and retains the first 24 hexadecimal characters (96 bits). The hash is used to detect duplicates and expires after your chosen window, at most 1 hour.</p>
  <p>The original text cannot be read directly from the hash. However, for short, predictable content such as verification codes, someone with access to the stored hash could calculate every possible value and find a match. Do not enable deduplication for channels forwarding such content, or use end-to-end encryption, which hashes different ciphertext each time. No such record is created when deduplication is disabled.</p>
</div>

<h2>What we do not store</h2>
<ul>
  <li><strong>Push content</strong> is not written to persistent storage. It passes through the server to Apple and is released after processing. The five exceptions are described above: temporary storage during repeated reminders, messages from your own channels held for your devices by Offline Catch-Up (deleted once reported as received, at most 72 hours), temporary storage while a batch push to many recipients waits in the queue (deleted once sent, at most 24 hours), a message you voluntarily attach to a report, and button names or reply text in action receipts (without the push title or body). Live Activity titles are sent only in the initial push and are not stored either.</li>
  <li>Account creation does not require an email address, phone number, legal name, date of birth, address, or payment information. You can choose a display name, used as described above.</li>
  <li>We do not collect location, contacts, photos, calendar, or health data.</li>
  <li>We do not perform behavioral analytics or use advertising identifiers or third-party analytics SDKs. Interaction records needed for device synchronization, acknowledgments, and notification-action receipts are listed above.</li>
  <li><strong>IP addresses</strong> are used temporarily for rate-limit counters, for example to prevent bulk account registration or guessing invitation codes. Cloudflare's rate-limiting feature retains counters for approximately one minute. We do not write IP addresses to our database or logs, or use them for profiling.</li>
  <li><strong>Operational logs:</strong> the server uses Cloudflare Workers Logs for troubleshooting, but records only error messages explicitly written by the application. It does not log request URLs, push keys, or push content. Cloudflare retains the logs for 7 days.</li>
</ul>

<h2>Prohibited-word filtering in groups</h2>
<p>Before delivery, plaintext group pushes (title, subtitle, and body) are compared against a prohibited-word list. Matches are rejected and not delivered. The comparison runs only in memory: we do not store the content or a record identifying the rejected message. The server cannot see end-to-end encrypted content, so it is not filtered. Channels only you can receive are not filtered either.</p>

<h2>End-to-end encryption</h2>
<p>Each account generates a master key on your device, from which channel encryption keys are derived. These keys are <strong>never uploaded to the server</strong>. The master key is stored in your device's Keychain and synchronized through iCloud Keychain to your other devices with the same Apple ID. Apple encrypts this synchronization end to end; we do not receive the key. The sender encrypts content with the channel key using AES-256-GCM before sending it. The server and Apple handle only ciphertext, which the App decrypts on your device. Group keys are carried after the <code>#</code> in invitation links; browsers do not send that part to the server.</p>
<p>The limits of this protection are:</p>
<ul>
  <li>Titles, subtitles, bodies, Markdown, links, and tags are encrypted, as are image and icon URLs, copy content, and sound URLs when the sender chooses to encrypt them (the app reads these from the ciphertext in newer versions). Channel names, push times, levels, message identifiers, event status, grouping, sounds, reminder intervals, lifetimes, and whether to start a Live Activity are not encrypted because delivery needs them. Image and icon URLs sent in plaintext pass through the server and Apple in plaintext. Notification button names and URLs, and callback URLs, cannot be encrypted because the server needs them to make requests. Encrypted-only channels therefore reject buttons, and buttons configured in channel defaults are not sent with pushes.</li>
  <li>Third-party webhooks such as GitHub, Grafana, Uptime Kuma, and Alertmanager do not encrypt for you; content sent to their adapters passes through the server in plaintext. Messages using group-bot formats, notifications sent by AI assistants over MCP (<code>/mcp</code>), the command wrapper (<code>pigeon.sh</code>), and web send pages (<code>/send</code> and sender-token pages at <code>/s/…</code>) are also plaintext by default. They are handled like other pushes: released after processing, or temporarily retained as described above if the channel uses repeated reminders or the receiving device uses Offline Catch-Up. When the command wrapper has a channel encryption key, or a web send link carries the key after the <code>#</code>, content is encrypted on that machine or in that browser before sending, and the server only handles ciphertext.</li>
  <li>You can also run Pigeon's <strong>self-hosted encrypted relay</strong> on your own device (a NAS or server). Senders that cannot encrypt (third-party webhooks, group-bot formats, scripts) send to the relay, which encrypts on your machine and hands the message to the server with a sender token, so the server only handles ciphertext. The server can still see: when the message was sent (and, when the relay catches up queued messages, when it originally happened), the level, which channel it goes to, the sender token's name, the event status, the repeat interval, the sound name, the expiry (ttl), whether a Live Activity or call-style alert is requested, whether the message is kept in history, what tapping the notification does, the digests the relay substitutes for message identifiers (which only show whether two messages belong to the same event, not what they say), the size of the ciphertext, and the IP address of the network the relay runs on. Title, body, link, image, group name and other content pass through the server only as ciphertext. While the relay queues messages offline, only ciphertext is stored on your machine. Its configuration file holds the channel encryption key and the sender token; you keep it, and it never passes through us.</li>
  <li>You can set a channel to accept only encrypted messages. The server then rejects pushes without ciphertext and pushes that include plaintext titles, subtitles, bodies, Markdown, links, tags, or copy content alongside ciphertext. Plaintext third-party webhooks, group-bot messages, and MCP messages are rejected.</li>
</ul>

<h2>Optional iCloud history</h2>
<p><strong>Settings → Message History → Save History to My iCloud</strong> in the App (also reachable from Settings → Privacy &amp; Security) is off by default. When you turn it on:</p>
<ul>
  <li>The message history on this device is also saved to <strong>the private iCloud database of your own Apple Account</strong> (Apple's CloudKit), so you can restore it on a new phone or after reinstalling by signing in to the same Apple Account. Each message is stored in full: title, subtitle, body, link, copy content and image URL, plus the channel name, sender, times, tags, acknowledgment and button records, and whether it is starred or marked Later, along with how far you have read in each channel. For end-to-end encrypted messages, the content the App decrypted is stored.</li>
  <li>All of this is kept in iCloud's encrypted fields; images themselves are not uploaded, only their URLs. The data goes directly from your device to Apple and <strong>never passes through Pigeon's servers; we cannot see or access it</strong>. For Apple Accounts in mainland China, iCloud is operated by GCBD (Guizhou-Cloud Big Data).</li>
  <li>It follows the history on your device: messages deleted, retracted or expired are removed from iCloud too; messages cleaned up by your retention setting are removed from iCloud only when every device with iCloud history on uses the same setting, otherwise the iCloud copy is kept. Channels with “Save to History” turned off are not uploaded.</li>
  <li>When turning it off you can choose “Turn Off and Delete from iCloud”. Deleting your account also deletes that account's history from iCloud. You can also delete it under <strong>Settings → Apple Account → iCloud</strong> in iOS when managing storage. If you only sign out, or turn it off and keep the copy, the copy stays in your iCloud so you can restore it later or on a new phone.</li>
</ul>

<h2>Supporting Pigeon (in-app purchases)</h2>
<p>Tips, Long-Term Supporter and Monthly Support under “Support Pigeon” in the App are Apple in-app purchases, and <strong>all payments are handled by Apple</strong>: Pigeon's servers receive no purchase information and do not know who has paid. To show a small supporter badge on that page, the App keeps a supporter record (transaction IDs, which tier, purchase times, when Monthly Support runs until, and whether it came through Family Sharing) on this device, with a copy in <strong>your own Apple Account's iCloud key-value storage</strong> so it is still recognized on a new phone or after reinstalling. The record goes directly from your device to Apple and never passes through Pigeon's servers. It follows your Apple Account, not your Pigeon account: signing out or deleting your account does not remove it.</p>

<h2>Images in notifications</h2>
<p>Pushes may include icon and image URLs. Your device downloads these images <strong>directly</strong> from the sender's URL without passing through us. That website can see your IP address and the download time. Image loading is enabled by default for channels you create and disabled by default for groups you join. You can enable “Load Images from This Group” in the group's settings. On channels you created, link sounds (soundUrl) are also downloaded directly from the sender's URL, like images, so that website can see your IP address and the download time; groups you join never download link sounds.</p>
<p>On channels you created, image, icon and link-sound URLs may use http (for example a camera, NAS or Home Assistant at home): <strong>http images and sounds are transmitted unencrypted between your phone and that address</strong>, so others on the same network could see or alter them. Groups you join load images only over https: an http address is tried over https at the same address, and local-network addresses are not loaded.</p>
<p>In newer app versions, notifications from a channel you created (not a group) can show an avatar on the left, as a message from that channel: an HTTPS icon in the push is shown there, and you can also choose an avatar for the channel in the App (the channel icon, or a photo from your library) that is shown even when the push has no icon. The bold line can show the channel name or the message title, chosen per channel. Channels created in the App (including the default channel that comes with a new account) use the channel icon and show the message title in bold by default; channels created earlier show no avatar and keep the channel name in bold. Both can be changed under “Notification Avatar” in the channel's settings. To do this:</p>
<ul>
  <li>The icon is <strong>cached on your device</strong> after it is downloaded, and the same URL is not downloaded again for 3 days. At most 64 icons and 8 MB in total are kept; icons unused for 30 days are deleted automatically.</li>
  <li>An avatar you choose in the App is <strong>stored only on your device</strong>: a photo from your library is cropped to a small square and kept on this device, never uploaded and excluded from iCloud and computer backups; the channel icon is drawn on the device when a notification arrives. Using it needs no network access.</li>
  <li>The channel name and avatar are <strong>registered with iOS on your device</strong> so the system can show them as the sender avatar. When the bold line shows the channel name, only the channel identifier, channel name, avatar (the icon or the photo you chose) and notification group are registered, <strong>never the message title or body</strong>. When it shows the message title (the default for channels created in the App), the <strong>title</strong> of each message on that channel is also registered with iOS as the sender's name; the body is still never registered. A message in which a verification code is recognized keeps the channel name in bold, so neither its title nor the code is registered.</li>
  <li>This all happens on your device and does not send any additional data to our server. If image loading is off for the channel, the icon is not downloaded; an avatar you chose in the App is still shown and registered. Groups you join and groups you created never show an avatar.</li>
  <li>When you change a channel's avatar or bold line, what it registered with iOS before is removed. When a channel is deleted or becomes a group, its registration with iOS and the avatar and photo you chose for it are removed. When you sign out or delete your account, the App deletes all cached icons and everything it registered with iOS, and every avatar and photo you chose.</li>
</ul>

<h2>SMS messages and verification codes</h2>
<p>SMS forwarding is a feature you configure yourself. Only after you create an automation in iOS Shortcuts and set up SMS rules in Pigeon are received messages forwarded as pushes to your chosen channel. They pass through the server like other pushes: encrypted channels carry ciphertext; plaintext is released after processing. SMS messages often contain verification codes or banking notices, so we recommend forwarding them only to your own encrypted channels, not to groups. Verification-code recognition and one-tap copying happen only on your device and are not uploaded.</p>

<h2>Who processes your data</h2>
<p>Pigeon's international server does not run in mainland China. To provide the service, your data is processed by these two providers outside China:</p>
<h3>Apple Inc. (United States) · Apple Push Notification service (APNs)</h3>
<p>Apple delivers notifications to your devices; all iOS pushes must pass through it. The data includes device push tokens, notification content (ciphertext for encrypted messages), and channel identifiers and names. When the sender gives a notification a lifetime (<code>ttl</code>), the server passes its expiry time to Apple as the APNs expiration, and Apple stops trying to deliver it after that time. Ordinary notifications without a lifetime do not set an expiration; under Apple’s storage policy, undelivered notifications may be stored for up to 30 days or less. Contact: <a href="https://www.apple.com/legal/privacy/contact/">privacy contact form</a>; <a href="https://www.apple.com/legal/privacy/">privacy policy</a>.</p>
<h3>Cloudflare, Inc. (United States) · Processing across its global data center network</h3>
<p>Cloudflare runs the server, stores all records listed under “What we store,” queues batch pushes (Cloudflare Queues), provides IP-based rate limiting, and retains operational logs. The data includes all records described above and request network information such as IP addresses. Contact: privacyquestions@cloudflare.com; <a href="https://www.cloudflare.com/privacypolicy/">privacy policy</a>.</p>
<p>Master-key synchronization through iCloud Keychain takes place between you and Apple. Notification images are downloaded directly from the sender's URLs as described above. If the sender configures a callback URL or a notification action that makes a server-side request, acknowledging the message or using that action sends your display name, the time, the button name, and any reply text to the sender's specified URL. This is the sender's own server; the sender is responsible for how the data is handled after receipt (see “Receipts and callbacks”). Apart from these cases, we do not provide data to third parties, sell it, share it, or use it for advertising. If you do not agree to this processing, you can choose not to use Pigeon or delete your account at any time.</p>

<h2>Your rights and how to exercise them</h2>
<ul>
  <li><strong>Access:</strong> most information the server holds about you is visible in the App, including devices, channels and their settings, group members, blocked people, and preferences.</li>
  <li><strong>Correction:</strong> you can edit your display name, device names, channel names, and settings directly in the App.</li>
  <li><strong>Deletion, withdrawal of consent, and account closure:</strong> you can do these in the App, as described below, with immediate effect. After account deletion, the server no longer processes your information.</li>
  <li><strong>A copy of your data, other requests, or complaints:</strong> contact us using the details below. We will respond within 15 working days.</li>
</ul>

<h2>Deleting your data</h2>
<ul>
  <li>Remove a device under <strong>Settings → My Devices</strong>. Its push token and any messages Offline Catch-Up holds for it are deleted from the server immediately; a removal record remains for 30 days as described above.</li>
  <li>Turn off Offline Catch-Up under <strong>Settings → Privacy &amp; Security</strong> to immediately delete the messages the server holds for that device and stop holding new ones.</li>
  <li>Delete a channel to immediately delete its key, settings, sender tokens, callback secret, invitations, banned list, and monitors that send to it. Previously configured push URLs stop working.</li>
  <li>Leave a group to immediately remove your account id from its member list and stop receiving its pushes.</li>
  <li>Under <strong>Settings → Account → Delete Account</strong>, delete your account to immediately remove the account, device push tokens, messages held by Offline Catch-Up, channels you created (including memberships, sender tokens, invitation codes, and banned lists), your monitors, and your name in other people's groups from the server. The App also clears the history on this device, its cached notification icons, the avatars and photos you chose, and what it registered with iOS; if iCloud history is on, that account's history in iCloud is deleted as well.</li>
  <li><strong>Uninstalling the App</strong> clears history on the device (a copy saved to your iCloud is not affected; see “Optional iCloud history” above to delete it), but the server does not learn about it immediately. On the next push, Apple reports that the token is invalid, and further pushes stop. An invalid-token record remains for 30 days. The token itself remains in the account record until another device on that account next opens the App; if it was the only device, it remains until the account is deleted. To remove your data fully, delete your account or remove the device in Settings before uninstalling.</li>
  <li>Records that expire automatically include invitation codes (7 days), acknowledgments (24 hours), receipts (7 days), Live Activity records and tokens (at most 12 hours), repeated reminders (up to approximately 70 minutes), messages held by Offline Catch-Up (at most 72 hours), queued batch pushes (deleted once sent, at most 24 hours), batch push results (24 hours), expiry retraction records (at most 31 days), deduplication hashes (at most 1 hour), abuse-prevention counters (1 hour to 7 days), invalid-token and removal records (30 days), retired addresses (30 days after they stop working; with “Keep Old URL for 7 Days”, counted from when the old URL stops; the copy of the old URL kept on the channel is not covered here and is deleted the next time the channel is changed after the old URL stops, as described under channel settings above), and device-to-account associations (1 year).</li>
  <li>Reports are not deleted with an account. They are retained as evidence for handling violations and expire after 90 days. After the account is deleted, the account id in a report no longer corresponds to anyone.</li>
</ul>

<h2>Children</h2>
<p>Pigeon is not intended for children under 14, and we do not knowingly collect their information. Children under 14 should use Pigeon only with the consent and guidance of a parent or other guardian. If a guardian discovers that a child used Pigeon without consent, they can delete the account on the child's device or contact us.</p>

<h2>You can verify this</h2>
<p>The server source code is public at <a href="${SOURCE_URL}">github.com/nibedge/pigeon-server</a> under AGPL-3.0. Production deployments run automatically through GitHub Actions from that repository's <code>main</code> branch, with public build logs. <a href="/info">/info</a> returns the currently running commit so you can compare it with the repository. Each statement on this page has a corresponding implementation in the source code.</p>
<p>Open source lets you inspect how we work. End-to-end encryption reduces the need to trust us with your content.</p>

<h2>Policy changes</h2>
<p>We will update the date at the top when this page changes materially. Changes to how data is processed will be announced in the App.</p>

<h2>Contact</h2>
${contactListEn(contact)}
<p>See the <a href="/terms">Terms of Use</a> for rules on group content, or <a href="/support">Help &amp; Support</a> for common questions.</p>

<footer>Pigeon · ${site} · <a href="/docs">Documentation</a> · <a href="/support">Help &amp; Support</a> · <a href="/terms">Terms of Use</a></footer>

</div>
</body>
</html>`;
}
