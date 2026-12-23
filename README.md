# Khmer Facebook / Messenger Chatbot (100% Free Stack)

A zero-dependency Node.js chatbot for your **Facebook Page / Messenger** that:
- **Reads Khmer text** (and English) naturally
- **Listens to Khmer voice notes** (`audio/mp4`, `audio/m4a`, `audio/aac`, `audio/ogg`, `audio/wav`, `audio/webm`) — **no separate paid Speech-to-Text API needed**
- **Reads images** (product photos, screenshots, receipts) as a bonus
- **Replies in polite, natural Khmer text** on Messenger
- **Remembers short chat history** per customer (reset anytime with `/reset` or `ចាប់ផ្តើមថ្មី`)
- **Costs $0/month** using free tiers only

---

## Free Tools Used

| Function | Tool | Cost |
|---|---|---|
| Chatbot Server | Built-in Node.js (`>=20`, zero npm dependencies) | **Free** |
| Read/Write Khmer + Listen to Khmer Voice | Google Gemini API (Google AI Studio free tier) | **Free** (no credit card) |
| Facebook Page / Messenger Webhook & Send API | Meta for Developers Platform | **Free** (24-hour reply window) |
| Local Testing HTTPS Tunnel | Cloudflare Quick Tunnel (`cloudflared`) | **Free** (no account needed) |
| 24/7 Cloud Hosting | Render Free Web Service (`render.yaml`) or Hugging Face Spaces (`Dockerfile`) | **Free** |
| Chat Memory | Local JSON file (`data/conversations.json`, temporary on Render free tier) | **Free** |

> **Free-tier notes:**
> - **Gemini API Free Tier** has rate limits (RPM/RPD per project) and inputs (including voice notes) may be used by Google to improve models. Don't send sensitive private data like passwords or ID cards.
> - **Meta Messenger API** is free for standard replies within 24 hours after a customer messages your Page. In **Development Mode**, only App Admins/Developers/Testers can message the bot. To serve the general public, submit for free **App Review** with `pages_messaging` permission.
> - **Render Free Tier** spins down after 15 minutes of inactivity (wakes up on the next request in ~30s) and uses an **ephemeral filesystem**, so `data/conversations.json` resets on spin-down, restart, or redeploy. For persistent memory on Render free, swap `src/store.js` for a free external DB (e.g., Supabase/Upstash Redis) or self-host on a free VM.
> - **Security:** `META_APP_SECRET` is required in `NODE_ENV=production` so forged webhook requests are rejected. Media downloads are restricted to HTTPS on trusted Meta CDN hosts (`fbsbx.com`, `fbcdn.net`, `facebook.com`, `messenger.com`).

---

## Step 1: Get a Free Gemini API Key

1. Open [Google AI Studio](https://aistudio.google.com/) and sign in with a Google account.
2. Click **Get API key** -> **Create API key** (no credit card required).
3. Copy `.env.example` to `.env`:
   ```powershell
   Copy-Item .env.example .env
   ```
4. Paste your key into `GEMINI_API_KEY=...` in `.env`.

*(You can check available free models in AI Studio and update `GEMINI_MODEL` / `GEMINI_FALLBACK_MODEL` if needed.)*

---

## Step 2: Customize Your Page Info (Khmer Persona)

Edit [`config/system-prompt.txt`](config/system-prompt.txt) to replace the placeholders with your Facebook Page's real details:
- Page / shop name
- Products / services & prices
- Opening hours & location
- Delivery info & phone/Telegram contact

---

## Step 3: Test Locally Right Now (Before Connecting Facebook!)

Start the server:
```powershell
npm start
```

Open **`http://localhost:3000`** in your browser!
- Type Khmer text and press Enter
- Click **🎤 ថតសំឡេង** to speak Khmer into your microphone
- Click **📎 ឯកសារ** to upload a Khmer voice clip or image

Run automated unit tests anytime:
```powershell
npm test
```

---

## Step 4: Connect to Your Facebook Page (Free)

1. Go to [Meta for Developers](https://developers.facebook.com/) and click **My Apps -> Create App**.
2. Choose **Business** (or **Other -> Business**).
3. Add the **Messenger** product to your app.
4. Under **Messenger -> API Setup** (or **Messenger Settings**):
   - Connect your **Facebook Page**.
   - Click **Generate Token** -> copy it into `META_PAGE_ACCESS_TOKEN` in `.env`.
5. Under **App Settings -> Basic**:
   - Copy **App Secret** into `META_APP_SECRET` in `.env`.
6. Invent a random secret string and put it in `META_VERIFY_TOKEN` in `.env`.
7. Expose your server over HTTPS (choose **Option A** for testing or **Option B** for 24/7):

### Option A: Quick Free Testing with Cloudflare Tunnel (No Account)
Install `cloudflared` (e.g., `winget install Cloudflare.cloudflared`), then run:
```powershell
cloudflared tunnel --url http://localhost:3000
```
Copy the `https://xxxx.trycloudflare.com` URL it prints.

### Option B: Free 24/7 Hosting on Render
1. Push this folder to a GitHub repository (`.env` is already gitignored!).
2. Sign up free at [render.com](https://render.com) -> **New -> Blueprint** -> select your repo.
3. Render reads [`render.yaml`](render.yaml) automatically.
4. Enter your secret env vars (`GEMINI_API_KEY`, `META_VERIFY_TOKEN`, `META_PAGE_ACCESS_TOKEN`, `META_APP_SECRET`).
5. Copy your Render URL (`https://your-app.onrender.com`).

*(Alternatively, deploy the included [`Dockerfile`](Dockerfile) to Hugging Face Spaces, Koyeb, or Oracle Cloud Always Free.)*

8. Back in Meta Developer Dashboard -> **Messenger -> Settings -> Webhooks**:
   - **Callback URL**: `https://YOUR-DOMAIN/webhook`
   - **Verify Token**: exact same string as `META_VERIFY_TOKEN`
   - Click **Verify and Save**
   - Subscribe your Page to **`messages`** and **`messaging_postbacks`**!
9. Send a Khmer text or voice note to your Facebook Page on Messenger!

> **Security Tip:** Keep `ENABLE_PLAYGROUND=false` on public deployments so nobody else can use your Gemini free-tier quota through `/api/test-chat`.

---

## Commands You Can Send in Messenger
- `/reset` or `ចាប់ផ្តើមថ្មី` or `សម្អាត` — clears that user's conversation history.

---

## Project Structure

- `src/server.js` — Zero-dependency HTTP server (`/webhook`, `/health`, optional local test playground)
- `src/handler.js` — Messenger event pipeline (deduplication, echo guard, voice/image download, Khmer reply)
- `src/gemini.js` — Google Gemini REST client with multimodal Khmer audio/image support & fallback model
- `src/messenger.js` — Meta Send API, HMAC-SHA256 webhook signature check, Khmer-safe 1900-char splitter
- `src/media.js` — Safe attachment downloader & magic-byte MIME normalizer (`video/mp4` -> `audio/m4a`, etc.)
- `src/store.js` — Lightweight JSON conversation history + bounded webhook deduplication
- `src/config.js` — `.env` loader & config reader
- `config/system-prompt.txt` — Editable Khmer bot persona & business FAQ
- `scripts/simulate-webhook.js` — Local Meta webhook simulator (`npm run simulate -- "សួស្តី"`)
- `tests/` — Built-in `node:test` suite
