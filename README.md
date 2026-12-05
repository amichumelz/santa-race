# Santa Race Live (Cloudflare)

A live Christmas Santa race. Everyone opens the link on their own phone, types a name and picks a suit colour. The host presses Start and every screen shows the same race at the same moment.

- `public/`: the page and the Santa running sprites
- `src/worker.js`: the Worker plus a Durable Object that keeps the race in sync over WebSockets
- `wrangler.jsonc`: Cloudflare config

## Deploy (about 5 minutes)

You need Node.js 18 or newer and a free Cloudflare account.

```bash
cd santa-race-cf
npm install
npx wrangler login                 # opens the browser to sign in to Cloudflare
npx wrangler secret put HOST_KEY   # type a secret host password, e.g. ami-xmas-2026
npx wrangler deploy
```

Wrangler prints your address, e.g. `https://santa-race.<your-subdomain>.workers.dev`.

The free Workers plan covers this, including the Durable Object.

## Links

| Who | Link |
|---|---|
| Players | `https://santa-race.<you>.workers.dev/` |
| Host (you) | `https://santa-race.<you>.workers.dev/?host=YOUR_HOST_KEY` |

Open the host link once. The page remembers the key on that device and removes it from the address bar, so you can screen-share safely. Only send the **players** link to everyone else. Without the key they never see the Start/Clear buttons or the host panel, and the server rejects host actions from them.

Several separate races at once (e.g. two classes): add `?room=class-a` to both the player and the host links. Each room has its own players and race.

## Own domain (optional)

Cloudflare dashboard → Workers & Pages → santa-race → Settings → Domains & Routes → Add a custom domain.

## Try it locally

```bash
echo "HOST_KEY=test123" > .dev.vars
npx wrangler dev
```

Open http://localhost:8787/?host=test123 as host and http://localhost:8787/ in another browser as a player.

## Notes

- Sound is generated in the browser. Each phone has to tap the page once to allow sound. iPhones on silent may stay quiet.
- Names stay in the list until the player presses Leave or the host removes them or clears the list.
- Up to 150 racers per room.
