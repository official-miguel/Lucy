# Live voice assistant

A hands-free, full-screen voice mode for Google Chrome (desktop and Android).
You speak; when you go quiet, Gemini writes the reply and Chrome reads it aloud
sentence by sentence while it is still being written. Start talking (or tap the
orb) and it stops at once.

```
.
├── server.js        Express server: serves the page, streams Gemini's reply (SSE)
├── public/
│   └── index.html   The whole app: orb, speech in/out, turn-taking, settings
├── package.json
├── .env.example     Copy to .env and add your API key
├── .gitignore
└── cert/            Self-signed HTTPS certificate (created on first run)
```

## Setup (Windows PowerShell)

1. Install Node.js 20 or newer (`node -v` to check).
2. In this folder:

   ```powershell
   npm install
   ```

   ```powershell
   Copy-Item .env.example .env
   ```

3. Open `.env` and set `GEMINI_API_KEY` to your key from
   https://aistudio.google.com/apikey (Create API key). The free tier works;
   it just has lower rate limits.
4. Start it:

   ```powershell
   npm start
   ```

5. On this computer open **http://localhost:3000** in Chrome and tap **Tap to start**.

## Using it on your phone (same Wi-Fi)

Chrome only gives a page the microphone on **HTTPS** or **localhost**, so the
server also runs HTTPS on port 3443 with a self-signed certificate.

1. Start the server. It prints a line like `On your phone: https://192.168.0.134:3443`.
2. Open that address in **Chrome on Android**.
3. Chrome warns the connection is not private (the certificate is self-signed).
   Tap **Advanced**, then **Proceed to 192.168.x.x (unsafe)**. This is your own
   computer on your own network.
4. Tap **Tap to start** and allow the microphone.

If the phone can't connect, allow Node.js through Windows Firewall
(Windows asks the first time; choose **Private networks**), or run this once in an
**administrator** PowerShell:

```powershell
New-NetFirewallRule -DisplayName "Voice assistant" -Direction Inbound -Protocol TCP -LocalPort 3000,3443 -Action Allow -Profile Private
```

## Deploying to Vercel

The same code runs on Vercel with no changes: Vercel serves `public/` from its CDN,
runs `server.js` as a function, and provides HTTPS (so the mic works on phones).

1. Import the GitHub repo in Vercel (framework preset: Other / Express).
2. In **Project > Settings > Environment Variables**, add `GEMINI_API_KEY` with your
   key (all environments). Optional: `DEFAULT_MODEL`, `THINKING_LEVEL`.
3. Redeploy. Without the key the page still loads but tells you the key is missing.

## How the turn-taking works

| State | What happens |
|---|---|
| idle | Muted, or not started. Orb breathes slowly. |
| listening | Speech is coming in. Orb follows your mic volume; ripples when loud. |
| waiting | Silence timer running (default 1000 ms). Any new word resets it. |
| thinking | Your text was sent. Orb turns cyan and swirls. |
| speaking | Each finished sentence is spoken as soon as it arrives. |

- Any new word while it is thinking or speaking cancels the speech and the request.
- What you said before is kept and merged with what you say next, so Gemini
  answers one complete thought. Your pending words are cleared only after a reply
  plays to the end.
- If you cut a reply off after hearing part of it, the next request tells Gemini
  exactly what you heard.
- Tap the orb to stop it talking.

## Settings (gear icon)

- **Silence before replying** 500–2500 ms (default 800 ms).
- **Voice**:
  - *Auto* (default) uses your browser's natural voice if it has one (Edge's
    "Microsoft … Online (Natural)" voices are excellent and start instantly), otherwise
    a Gemini voice.
  - *Gemini voices* (Kore, Sulafat, Puck, …) sound the most human. They're streamed
    from Gemini's text-to-speech and start about a second later. If one is busy or out
    of quota, that reply falls back to the browser voice.
  - *Browser voices* start instantly; ★ marks natural ones.
- **Speech rate** for browser voices.
- **Using headphones**. Off (default): the mic pauses while the assistant talks so
  it doesn't hear itself; tap the orb to interrupt. On: the mic stays open, so you
  can interrupt just by talking.
- **Model**: the Gemini text models your key can use, fetched from Google when the
  server starts. **Flash Lite is the default**: in testing it started talking in
  0.6–2 s. Flash and Pro are smarter but slower, and the newest Flash models are
  often overloaded.

If a model is busy, rate-limited, retired, or hasn't said a word within 12 seconds,
the server quietly tries up to two other fast models before giving up.

## Tuning the silence delay

- **700–900 ms**: snappy, good for short questions. May jump in if you pause to think.
- **1000 ms** (default): a good balance for most people.
- **1400–2000 ms**: for longer, thoughtful questions or slower speakers.
- If it often answers half a sentence, raise it. If it feels sluggish, lower it.
  Flash or Flash Lite reply fastest; pair them with a shorter delay for a very quick feel.
- Server-side, thinking is kept to a minimum (`MINIMAL` on Gemini 3 Flash, `LOW` on Pro,
  off on 2.5 Flash) so the first word arrives sooner. Set `THINKING_LEVEL` in `.env`
  if you want deeper answers at the cost of speed.

## Known limitations

- **Chrome only.** `webkitSpeechRecognition` is Chrome's; Firefox has none, and
  Safari's is unreliable. Recognition goes through Google's servers, so it needs
  internet.
- **No real voice levels while speaking.** `speechSynthesis` gives no audio data,
  so the orb pulses on word-boundary events, plus a smooth noise rhythm for voices
  (many of Chrome's online "Google" voices) that send no boundary events.
- **Echo without headphones.** Speakers can feed the assistant's voice back into
  the mic, so with headphones off the mic pauses while it talks. Use headphones to
  interrupt by voice.
- **Android mic sharing.** Some Android phones won't let the orb's volume meter and
  speech recognition use the mic at the same time. The app then gives the mic to
  recognition and animates the orb from your words instead (you'll see a short notice).
- **Android uses one-utterance sessions** (continuous mode repeats words there); the
  app restarts recognition automatically, so this is invisible apart from a tiny gap.
- **Chrome's long-utterance cutoff.** Replies are spoken a sentence at a time, and
  very long sentences are split at about 220 characters, with a pause/resume
  keep-alive on desktop.
- **Recognition timing.** Chrome sometimes finalises your words a moment after you
  stop. The app sends the latest text it has and ignores late repeats of the same
  words, but a very short silence delay can occasionally cut off your last word.
- **Self-signed HTTPS** shows a warning on the phone each time the certificate changes
  (for example if your computer's local IP address changes).
- **Cost and limits.** Each reply is a Gemini API call (free tier has per-minute and
  per-day limits; you'll hear an apology if you hit one), and the full conversation is sent
  each time, so long sessions cost more. Ending the session clears the history.
