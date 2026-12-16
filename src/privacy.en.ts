import { DOC_STYLE } from "./docstyle";
import { escapeHtml } from "./invite";
import { pageMeta } from "./seo";
import { CONTACT, SOURCE_URL, type Contact } from "./support";
import { contactListEn } from "./support.en";

/** Keep the data inventory, retention periods, and limits in sync with privacy.ts. */
export function privacyPageEn(host: string, contact: Contact = CONTACT): string {
  const updated = "2026-12-01";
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
<p>Pigeon's international service (<code>nfo.im</code>) and mainland China service (<code>pigeon.fhr.cool</code>) use separate accounts and storage. Accounts, keys and history are not automatically transferred between them. The applicable policy depends on the service you select in the app, not your App Store country or browser location. For a self-hosted service, also consult its operator's policy.</p>
<p><strong>Mainland China service:</strong> personal notifications and synchronization between your own devices do not require a phone number. Before using groups across accounts, you must verify a phone number through Alibaba Cloud SMS authentication. Accounts and business data are processed separately on an Alibaba Cloud instance in mainland China, and any phone numbers you provide are encrypted in this service's database. Necessary security logs include source IP addresses, ports where available and operation results, and are retained for six calendar months plus one day. Necessary identity links retained after account deletion have restricted uses and are kept for no longer than that period. Report evidence is kept for 90 days after case closure, and encrypted backups for up to 14 days. Open cases and lawful preservation follow the full policy.</p>
<p>Mainland notifications also require Apple APNs to process push tokens and notification payloads; using a mainland server does not mean that all data processing occurs there. See the <a href="https://pigeon.fhr.cool/en/privacy">mainland China privacy policy</a> for the full data inventory, recipients, retention and rights, and <a href="https://pigeon.fhr.cool/en/support">mainland service support</a> for questions or rights requests. Check the app for registration availability.</p>
<h2>International service privacy policy</h2>
<p><strong>The remaining sections apply only to the international service.</strong> Their registration, Cloudflare storage, IP handling, report retention and deletion rules do not apply to the mainland China service.</p>

<div class="callout">
  <p>Pigeon’s international service lets you create an account without an email address or phone number. It has no ads or third-party analytics SDKs. To synchronize devices and support notification actions, the server stores necessary read positions, acknowledgments, and button interactions; these are not used for behavioral analytics or advertising. Notification history stays on your devices. Push content passes through the server to Apple without a retained copy, with three exceptions: temporary storage for repeated reminders (up to approximately 70 minutes), a message you choose to attach to a report (90 days), and button names or reply text recorded in receipts when someone uses a notification action (7 days).</p>
</div>

${operator}<h2>What we store</h2>
<p>The server stores only the records listed below, as needed to deliver notifications, operate groups, and prevent abuse. They are stored with Cloudflare (see “Who processes your data”).</p>
<p>To recover the service after a storage failure, the operator may export a copy of these records using the backup script in the public source repository (<code>npm run backup</code>). The copy is stored on the operator's own computer, accessible only to the operator, and used only to restore the service. It contains the same records that were online at the time of export, including any temporarily stored repeated reminders and reports. Data you delete remains in backups made before deletion until those backups are deleted.</p>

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
      <td>Pins, mute settings, folders, per-channel and default sounds (file names only; sound files are not uploaded), personal group names, whether to load a group's images, minimum alert levels for each channel, and whether a group's critical messages may override your mute setting. These keep your devices in sync.</td>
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
      <td>The name, icon, default push parameters (which may include a callback URL, notification actions, and whether to use Live Activities), quiet hours, deduplication window and encrypted-only setting. Push totals and the most recent push time help identify noisy sources. Deleted when the channel is deleted.</td>
    </tr>
    <tr>
      <td><strong>Sender tokens (optional)</strong></td>
      <td>Push credentials the channel creator issues for individual sources: name, associated channel, level and rate limits, disabled status, usage count, and most recent use. The token itself is stored only as a SHA-256 hash and its last four plaintext characters, so you can identify it in the list. The full token is shown to the creator only once, on creation. Deleted when the token or channel is deleted; deleted tokens also leave a retired-address record described below.</td>
    </tr>
    <tr>
      <td><strong>Retired addresses</strong></td>
      <td>For replaced push URLs and deleted sender tokens, the server stores a SHA-256 hash, associated channel, replacement or deletion time, and the last time the creator was notified. Deleted tokens also retain their name so the notification can identify them. Records expire after 30 days. Deleting a channel also removes its 20 most recently retired addresses; older records expire at the end of 30 days. During this period, requests to a retired address receive an “address disabled” response, and the creator receives a reminder at most once a day. The reminder includes the request's entry point and sending program, such as curl/8.4.0; these details appear only in the reminder and are not stored.</td>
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
      <td>For an end-to-end encrypted group you join, the server keeps a copy of its key for your devices. It is encrypted with the master key that exists only on your devices, so the server cannot decrypt it.</td>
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
      <td>Reports per account per hour (deleted after 2 hours), counters that combine report notifications for the same group (7 days), and markers indicating that the creator has already been notified of push rate limiting (1 hour). These contain only counts and times, without content.</td>
    </tr>
    <tr>
      <td><strong>Notification history</strong></td>
      <td>Used to browse and search past notifications. It exists <strong>only on your own devices</strong>, not on the server.</td>
    </tr>
  </tbody>
</table>

<div class="callout">
  <p><strong>About deduplication hashes:</strong> if you enable duplicate-message merging for a channel, the server stores a <strong>truncated hash</strong> of recently pushed content. It calculates SHA-256 from the channel id and fields including title, subtitle, body, and level, and retains the first 24 hexadecimal characters (96 bits). The hash is used to detect duplicates and expires after your chosen window, at most 1 hour.</p>
  <p>The original text cannot be read directly from the hash. However, for short, predictable content such as verification codes, someone with access to the stored hash could calculate every possible value and find a match. Do not enable deduplication for channels forwarding such content, or use end-to-end encryption, which hashes different ciphertext each time. No such record is created when deduplication is disabled.</p>
</div>

<h2>What we do not store</h2>
<ul>
  <li><strong>Push content</strong> is not written to persistent storage. It passes through the server to Apple and is released after processing. The three exceptions are described above: temporary storage during repeated reminders, a message you voluntarily attach to a report, and button names or reply text in action receipts (without the push title or body). Live Activity titles are sent only in the initial push and are not stored either.</li>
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
  <li>Titles, subtitles, bodies, links, and tags are encrypted. Channel names, push times, levels, message identifiers, event status, grouping, sounds, reminder intervals, and whether to start a Live Activity are not encrypted because delivery needs them. Extra fields for icons, image URLs, and “copy content” are currently also outside the ciphertext and pass through the server and Apple in plaintext. Notification button names and URLs, and callback URLs, cannot be encrypted because the server needs them to make requests. Encrypted-only channels therefore reject buttons, and buttons configured in channel defaults are not sent with pushes.</li>
  <li>Third-party webhooks such as GitHub, Grafana, Uptime Kuma, and Alertmanager do not encrypt for you; content sent to their adapters passes through the server in plaintext. Messages using group-bot formats, notifications sent by AI assistants over MCP (<code>/mcp</code>), the command wrapper (<code>pigeon.sh</code>), and web send pages (<code>/send</code> and sender-token pages at <code>/s/…</code>) are also plaintext. They are handled like other pushes: released after processing, or temporarily retained as described above if the channel uses repeated reminders.</li>
  <li>You can set a channel to accept only encrypted messages. The server then rejects pushes without ciphertext and pushes that include plaintext titles, subtitles, bodies, Markdown, links, tags, or copy content alongside ciphertext. Plaintext third-party webhooks, group-bot messages, and MCP messages are rejected.</li>
</ul>

<h2>Images in notifications</h2>
<p>Pushes may include icon and image URLs. Your device downloads these images <strong>directly</strong> from the sender's URL without passing through us. That website can see your IP address and the download time. Image loading is enabled by default for channels you create and disabled by default for groups you join. You can enable “Load Images from This Group” in the group's settings.</p>

<h2>SMS messages and verification codes</h2>
<p>SMS forwarding is a feature you configure yourself. Only after you create an automation in iOS Shortcuts and set up SMS rules in Pigeon are received messages forwarded as pushes to your chosen channel. They pass through the server like other pushes: encrypted channels carry ciphertext; plaintext is released after processing. SMS messages often contain verification codes or banking notices, so we recommend forwarding them only to your own encrypted channels, not to groups. Verification-code recognition and one-tap copying happen only on your device and are not uploaded.</p>

<h2>Who processes your data</h2>
<p>Pigeon's international server does not run in mainland China. To provide the service, your data is processed by these two providers outside China:</p>
<h3>Apple Inc. (United States) · Apple Push Notification service (APNs)</h3>
<p>Apple delivers notifications to your devices; all iOS pushes must pass through it. The data includes device push tokens, notification content (ciphertext for encrypted messages), and channel identifiers and names. Ordinary notifications do not explicitly set an APNs expiration time. Under Apple’s storage policy, undelivered notifications may be stored for up to 30 days or less; the app’s ttl field does not determine Apple’s retention period. Contact: <a href="https://www.apple.com/legal/privacy/contact/">privacy contact form</a>; <a href="https://www.apple.com/legal/privacy/">privacy policy</a>.</p>
<h3>Cloudflare, Inc. (United States) · Processing across its global data center network</h3>
<p>Cloudflare runs the server, stores all records listed under “What we store,” provides IP-based rate limiting, and retains operational logs. The data includes all records described above and request network information such as IP addresses. Contact: privacyquestions@cloudflare.com; <a href="https://www.cloudflare.com/privacypolicy/">privacy policy</a>.</p>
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
  <li>Remove a device under <strong>Settings → My Devices</strong>. Its push token is deleted from the server immediately; a removal record remains for 30 days as described above.</li>
  <li>Delete a channel to immediately delete its key, settings, sender tokens, callback secret, invitations, banned list, and monitors that send to it. Previously configured push URLs stop working.</li>
  <li>Leave a group to immediately remove your account id from its member list and stop receiving its pushes.</li>
  <li>Under <strong>Settings → Account → Delete Account</strong>, delete your account to immediately remove the account, device push tokens, channels you created (including memberships, sender tokens, invitation codes, and banned lists), your monitors, and your name in other people's groups from the server.</li>
  <li><strong>Uninstalling the App</strong> clears history on the device, but the server does not learn about it immediately. On the next push, Apple reports that the token is invalid, and further pushes stop. An invalid-token record remains for 30 days. The token itself remains in the account record until another device on that account next opens the App; if it was the only device, it remains until the account is deleted. To remove your data fully, delete your account or remove the device in Settings before uninstalling.</li>
  <li>Records that expire automatically include invitation codes (7 days), acknowledgments (24 hours), receipts (7 days), Live Activity records and tokens (at most 12 hours), repeated reminders (up to approximately 70 minutes), deduplication hashes (at most 1 hour), abuse-prevention counters (1 hour to 7 days), invalid-token and removal records (30 days), retired addresses (30 days), and device-to-account associations (1 year).</li>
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
