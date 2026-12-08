# PayGuard — verify the change, not the caller

PayGuard is a callback engine for accounts-payable teams. When a vendor asks to change the bank account that invoices are paid to, PayGuard refuses to approve anything on the inbound request. It places a separate callback on Twilio ConversationRelay and approves only when the callee enters the vendor's pre-registered PIN on the keypad.

Voice cloning and business-email compromise beat caller ID and voice recognition. PayGuard does not try to tell a real voice from a fake one. It changes the channel instead: an inbound call can never approve a change, and the deciding input is a keypad PIN that never reaches the language model.

**Live judge bench:** [payguard.gggodlin.com](https://payguard.gggodlin.com). It runs in `LIVE` mode on real Twilio. The callback rings your own browser, so you need one browser with a microphone and no phone.

**Demo video (under 3 minutes):** [youtu.be/B4olK5_mYns](https://youtu.be/B4olK5_mYns).

## Try it in two minutes

1. Open [payguard.gggodlin.com](https://payguard.gggodlin.com) and allow the microphone. The page creates a private session with two synthetic accounts-payable cases and shows the synthetic vendor PIN.
2. Click **Run verification callback**. The timeline first shows **Direction Lock** refusing a simulated inbound impersonation request. Then a real Twilio call rings your browser and is answered automatically.
3. Listen to the greeting, then use the on-screen keypad:
   - `1` consents to voice assistance. You can now ask a question out loud, for example "which invoice is this?", and an LLM answers from the case facts only.
   - `1` again starts PIN entry. Speech is ignored from here on, and nothing you say reaches the LLM.
   - In PIN entry, enter the PIN shown on the page to **APPROVE** the case. Press `*` to clear the digits or `#` to return to Q&A. Three wrong PINs **FREEZE** the case.
   - During the greeting or Q&A, press `9` to **FREEZE** the case. A frozen case shows the initiator notice "Change NOT approved; contact vendor via original directory".
4. Pick the second case and try the failure path. A frozen or approved case cannot be called back again.

## How it works

```
judge browser ──HTTPS──► Fastify app ──REST──► Twilio Calls API ──rings──► client:<sessionId> (Voice JS SDK)
                              ▲                                                    │ answered
                              │ signed webhooks /twiml/*                           ▼
                              └──────── WSS /ws ◄──── Twilio ConversationRelay (STT, TTS, DTMF)
                                    │
                          SQLite state machine (single writer)
```

- **Direction Lock.** Every inbound call or simulated inbound request is recorded and refused. Approval can only happen on an outbound callback that the server started.
- **One writer for state.** A SQLite engine owns every case and every callback attempt. The LLM, the browser and Twilio events can only propose transitions, and stale or out-of-order events are ignored. The engine records the intent to call before dialing, so a crash or restart never dials the same case twice.
- **The keypad decides, not the LLM.** Consent (`1`), freeze (`9`), defer (`2`) and the 4-digit PIN are handled by the state machine. During PIN entry, speech is dropped before it can reach the LLM or any log. The PIN is checked in constant time against an HMAC of the stored code, and receipts record only "digit accepted" and match or mismatch.
- **Grounded answers, fast.** The LLM sees only the synthetic case facts: vendor, invoice, amount, the last four digits of the old and new accounts, and the requester. It runs on Groq (`qwen3.8-27b`, falling back to `gpt-oss-20b`). If the first token takes longer than 800 ms, the line plays a scripted sentence instead of going silent. Across 31 live answers the first token arrived in 142–536 ms (median 172 ms); one slower answer hit the deadline and played the scripted sentence.
- **Every Twilio request is signed.** `/twiml/*` webhooks and the ConversationRelay WebSocket handshake must carry a valid `X-Twilio-Signature`; forged or missing signatures get `403`. Twilio signs the WebSocket handshake over its `wss://` URL.
- **Bounded cost.** The public bench can only ring the session's own `client:<sessionId>`. Requests targeting a phone number return `403`. The bench allows 30 new sessions per rolling 10 minutes and 25 live public callback reservations per rolling 24 hours across sessions by default (`PAYGUARD_DAILY_CALLBACK_CAP`). Each session may request 3 callbacks per 10 minutes. Up to 2 calls can be open at once, and each call has a time limit. After approval, freeze, or deferral, the server requests a REST hangup to end the call after the goodbye message.
- **Diagnosable at 3 AM.** `pnpm diag --sid <CallSid>` joins local receipts with Twilio call events: signature verdicts, WebSocket lifecycle, state transitions, LLM timing and the allowed DTMF stages. It never prints PINs or credentials.

## Run it locally (no Twilio account needed)

```bash
pnpm install
pnpm test          # Includes a property-based state-machine suite
pnpm build
PORT=3420 PAYGUARD_PUBLIC_BASE_URL=https://example.test \
PAYGUARD_DB_PATH=./payguard.sqlite PAYGUARD_PIN_HMAC_KEY=change-me \
node dist/server-main.js
```

Without Twilio credentials, the bench runs in `DETERMINISTIC_REPLAY` mode. A seeded fixture plays the approve and freeze flows, and every receipt is labeled `SEEDED_FIXTURE`, so nothing looks like a live call.

To run it live, set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` and `TWILIO_PHONE_NUMBER` (the caller ID). Point the number's voice webhook at `/twiml/inbound`, and optionally set `GROQ_API_KEY`. `ops/` holds the systemd units and a Cloudflare Tunnel config template. The service needs an always-on host, because Twilio's webhook timeout is 15 s and a sleeping free-tier host would miss it.

## Operations

- `pnpm diag --sid <CallSid>` or `pnpm diag --since <UTC>` — correlated timeline for one call or a time window.
- `pnpm teardown --dry-run` — preview the post-judging kill switch: block new calls, hang up active calls, unbind the number's webhooks and, with `--release-number`, release the number.

## Known limits

- The deployed account is an individual account outside the US and Canada. Twilio requires a Business compliance profile for such accounts to call `+1` numbers, so live callbacks go to the browser only. The admin endpoint for calling an allowlisted phone number is implemented and tested as a gate: one-time tokens, exact `+1` allowlist, 3 calls per 10 minutes. It cannot dial live from this account.
- All data is synthetic. No real vendor, bank account or person is involved.

## License

[MIT](LICENSE)
