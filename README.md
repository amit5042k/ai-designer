# AI Designer (Design Studio)

A ChatGPT/Claude-style chat for your clients, where the "AI" answering them is **your own designer**:
your Claude Desktop (Cowork + Canva) today, Gemini or anything else tomorrow. Clients register, describe a
greeting card or wallpaper, and the finished image is delivered back into their chat. They can download it
or ask for changes in the same chat.

```
client's browser ──► server.js ──► ~/Desktop/Design-Studio/requests/<id>.json  (status: pending)
                                                │
                       designer (Cowork, Gemini, …) answers it: designs, saves the image, marks it done
                                                │
client's chat  ◄── server.js ◄── clients/<user>/images/<id>.png  +  request marked "done"
```

The server never calls an AI itself. It only reads and writes files, so you can switch designers without
changing the app.

## Run

```bash
node server.js
```

Open http://localhost:8080. Node 20+, no packages to install.

- Settings: `PORT` (default 8080), `HOST` (default: all interfaces) and `STUDIO_DIR`
  (default `~/Desktop/Design-Studio`).

## Accounts and the admin page

Open **`/admin`** (for example `https://your-site/admin`). It's turned on by two environment variables
(in Hostinger: your Node.js app → Environment variables), and then a restart:

| Variable | Example | |
|---|---|---|
| `ADMIN_USERNAME` | `studio` | optional, default `admin` |
| `ADMIN_PASSWORD` | a long password you choose | required, at least 8 characters |

On the admin page you can:
- **Add client accounts:** one per line. A username alone gets a generated password; "username password"
  sets it yourself. **Copy all** gives you the site link and logins to send to clients. Passwords are
  stored scrambled, so copy them before leaving the page. Afterwards you can only reset them.
- **Reset a password** (signs that client out) or **remove an account**. A removed client's chats and
  images stay in the studio folder, and creating the account again restores them.
- **Close sign-up**, so only accounts you create can sign in. The "Create an account" button disappears.
- **Switch the designer** (Cowork, Gemini or another worker) instead of editing `studio.json`.

Sign-ins last 30 days and survive restarts. After 10 wrong passwords from one address, sign-in pauses
for 15 minutes.

## Hosting (Hostinger and similar)

On Hostinger's Node.js hosting, set the entry file to `server.js`, use Node 20 or newer, and leave the
build command empty (there's nothing to install). It reads the `PORT` the host provides.

**Where the files live matters.** The studio folder is on whichever computer runs `server.js`. On
Hostinger, that's Hostinger's server, not your desktop, so:

- **Gemini designer:** works on Hostinger as-is. Set `GEMINI_API_KEY` in the app's environment
  variables and put `{ "designer": "gemini" }` in `studio.json`.
- **Cowork designer:** Claude Desktop on your PC can't see Hostinger's disk. Run `server.js` on the same
  PC as Claude Desktop instead, and make it reachable for clients with a tunnel (for example Cloudflare
  Tunnel), which you can point a domain at.

## What's in the desktop folder

```
~/Desktop/Design-Studio/
  studio.json                 { "designer": "cowork", "allowSignup": true }
  PROTOCOL.md                 the rules designers follow (copied here for Cowork to read)
  requests/<id>.json          one file per client message: the queue
  clients/<username>/
    <username>.txt            readable history of everything the client asked and received
    images/<id>.png           every delivered design
    .chats.json               the chat threads (managed by the server)
  .users.json                 accounts (passwords are hashed)
  .sessions.json              who is signed in (hashed)
```

## Choosing the designer

Edit `studio.json`. Changes apply to the next message, no restart needed.

| `"designer"` | Who designs | Setup |
|---|---|---|
| `"cowork"` (default) | Your Claude Desktop, using the Canva connector, on a scheduled task that runs every minute | [workers/cowork/COWORK-TASK.md](workers/cowork/COWORK-TASK.md) |
| `"gemini"` | Google's Gemini image model, built in | Start the server with `GEMINI_API_KEY=...` (optional `GEMINI_MODEL`, default `gemini-2.5-flash-image`) |
| anything else | Your own worker | Follow [workers/PROTOCOL.md](workers/PROTOCOL.md) and answer requests addressed to that name |

Each designer only picks up requests addressed to it, so after a switch any messages still waiting stay
with the designer they were sent to.

## How a chat works

- **New design:** a client picks a size (card, square, phone or desktop wallpaper, or any) and describes it.
- **Waiting:** the chat shows "Sent to your designer…" and then "Designing now…" once a designer claims it.
- **Delivery:** the reply text and image appear in the chat, with **Download**, **Change this design**,
  and **Open in Canva** when the designer provides a link.
- **Changes:** any later message in the same chat changes the latest design. "Change this design" picks
  an earlier one. The designer receives the previous image, its Canva design ID and the recent
  conversation, so it edits the design instead of starting over.
- A designer can also reply with just text, for example to ask a question.

## Test

```bash
npm test
```

The tests cover the request → working → done flow, an image arriving after the request is marked done,
modifications, failures, switching designer, isolation between clients, and the Gemini worker (with a
stand-in for Google's API).
