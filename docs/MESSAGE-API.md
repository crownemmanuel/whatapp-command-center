# Displays and message subscriptions

The desktop host serves port **3399** on the local network. The application must remain running. Open the **Display links & subscriptions** section for the computer's network addresses and a group/tag picker. On another machine, replace `localhost` with the host's LAN IP. Management pages and account APIs accept requests only from the host computer.

## Independent displays

- `/web`: watched groups using the dashboard's global display preferences.
- `/web/production-team`: messages from the group named “Production Team”.
- `/web/production-team?tag=foh`: only messages containing the exact hashtag `#foh` from that group.
- `/web?tag=foh`: `#foh` messages across all watched groups.

Tags are case-insensitive: `#FOH` matches `foh`; `#foh2` does not. Put the tag in a query parameter as `tag=foh` or `tag=%23foh`, because an unescaped `#` begins a URL fragment. Each browser instance keeps its own URL filter. Scoped feeds are independent of the main screen's keyword preferences.

Group URLs use lowercase names with punctuation/spaces replaced by hyphens. `/api/display-links` returns canonical paths and network addresses. Duplicate slugs use the URL-encoded WhatsApp group ID; an ambiguous name matches no messages. Group IDs can always be supplied through `?group=...`.

## REST

```js
const host = 'http://192.168.1.20:3399';
const query = new URLSearchParams({group: 'production-team', tag: 'foh'});
const {messages} = await fetch(`${host}/api/messages?${query}`).then(r => r.json());
```

`GET /api/messages` returns `{messages, subscription}`. `GET /api/state` returns the display state with the same `group` and `tag` parameters. History is the latest 500 watched messages held in memory; it is cleared on restart or account reset. This is a read subscription API, not a WhatsApp send API.

## WebSocket

```js
const socket = new WebSocket('ws://192.168.1.20:3399/ws?group=production-team&tag=foh');
socket.onmessage = ({data}) => {
  const event = JSON.parse(data);
  if (event.type === 'state') renderAll(event.payload.messages);
  if (event.type === 'new-message') append(event.payload.message);
};
```

The first `state` event contains matching history. `new-message` events carry `{message, flash}`. Later `state` events replace the current state, including on account reset. Reconnect to get a fresh history snapshot; consumers should deduplicate by message ID. Messages include `id`, `chatId`, `groupName`, `sender`, `text`, `ts`, and optional attachment metadata/URLs. Relative attachment URLs resolve against the host.

The public feed omits the full group directory, group management rules, and webhook credentials. Displays and message APIs expose the selected watched messages to computers on your local network. Use a trusted LAN. The PIN protects local management; it is not a password on audience displays.

For a browser app on a different origin, configure an explicit comma-separated `WACC_ALLOWED_ORIGINS`, for example `https://foh.example.com,http://localhost:5173`, in the host process environment. Wildcard origins are ignored. CORS applies only to public read APIs and never grants management access. HTTPS pages also require an HTTPS/WSS reverse proxy to avoid browser mixed-content blocking. Server-side clients do not need CORS.

## PIN and account recovery

Create a 4–8 digit PIN during onboarding, scan the QR shown in the app, then select groups. Group discovery, selection, and settings changes require the PIN. The PIN is salted and hashed locally.

**Forgot PIN** opens an explicit reset dialog. Reset unlinks the active WhatsApp session, deletes local credentials, groups, messages, downloaded media, and webhooks, then begins fresh QR onboarding. It cannot reveal the previous account's group directory. Link the desired WhatsApp account and create a new PIN.
