# PayGuard — verify the change, not the caller

**Track 1: The Voice AI Agent**

## The problem

Business-email compromise and cloned voices now beat the classic defense of "call the vendor to confirm". When a fraudster emails or phones accounts payable to "update our bank details", the caller ID can be spoofed and the voice can be synthetic. A single approved change sends every future invoice payment to the fraudster, and the money is usually gone before anyone notices.

## Who it's for

Accounts-payable clerks and controllers at small and mid-size companies who approve vendor bank-account changes and have no fraud team. They need a callback that is fast enough to use every time and strict enough that a good actor on the phone cannot talk their way through it.

## What it does

PayGuard is a voice agent that runs the verification callback for them, on Twilio ConversationRelay.

- **Direction Lock.** An inbound request can never approve a change, whoever calls. Dial the PayGuard number and the agent will explain how verification works and answer questions, but it refuses every attempt to approve or change an account. Approval only happens on an outbound callback that PayGuard itself starts to the contact on file.
- **A real conversation on the callback.** The vendor contact hears the case read out (vendor, invoice, amount, old and new account endings) and can interrupt at any point: "hold on, who asked for this change?". The LLM answers from the case facts only, then resumes the readout from the interrupted clause through to the keypad options.
- **The keypad decides, not the model.** Consent is `1`, freeze is `9`, defer is `2`, and approval needs the vendor's pre-registered 4-digit PIN on the keypad. During PIN entry, speech is dropped before it can reach the LLM or any log, so prompt injection cannot approve anything. Three wrong PINs freeze the case and tell the initiator "Change NOT approved; contact vendor via original directory".

## Try it

The live judge bench is at **https://payguard.gggodlin.com**. You need one browser with a microphone; no phone, no account, no API key.

1. Open the page and allow the microphone. You get a private session with two synthetic cases and the synthetic vendor PIN.
2. Click **Run verification callback**. Direction Lock first refuses a simulated inbound request, then a real Twilio call rings your browser.
3. Press `1` to consent, ask a question out loud, press `1` again and enter the PIN to **APPROVE**. On the second case, enter a wrong PIN three times to see it **FREEZE**.

The PayGuard phone number for the inbound line is in the private testing instructions.

## How we built it

- **Twilio ConversationRelay** handles speech-to-text, text-to-speech, interruptions and DTMF over a WebSocket to a Fastify server. We set `reportInputDuringAgentSpeech="dtmf"` so keypad presses made during the greeting are not lost, while speech during agent playback stays suppressed.
- **Twilio Voice JavaScript SDK** turns the judge's browser into the callee (`client:<sessionId>`), so judges can hear a live callback without international calling costs or a second device.
- **One writer for state.** A SQLite engine owns every case and callback attempt. Twilio events, the browser and the LLM can only propose transitions; stale or replayed events are ignored, and the intent to dial is recorded before dialing so a crash never calls twice. A property-based test suite checks that no sequence without the correct PIN on an outbound attempt ever reaches `APPROVED`.
- **Fast, grounded answers.** Groq serves the LLM (`qwen3.8-27b`, falling back to `gpt-oss-20b`). If the first token takes more than 800 ms the line plays a scripted sentence instead of dead air; across 31 live answers the first token arrived in 142–536 ms (median 172 ms), and one slower answer fell back to the scripted sentence.
- **Signed everything.** Every webhook and the WebSocket handshake must carry a valid `X-Twilio-Signature`; forged requests get `403`.
- **Bounded cost.** The public bench can only ring its own browser session; per-session, per-caller and daily caps plus hard call-length limits keep a public demo from burning credit.
- **Diagnosable at 3 AM.** `pnpm diag --sid <CallSid>` joins local receipts with Twilio's call events and never prints PINs or credentials.

## Challenges we ran into

- ConversationRelay's default ignores keypad input while the agent is speaking, so early PIN digits vanished. We now report DTMF during agent speech only.
- The relay `end` frame did not reliably hang up the call, so a terminal verdict now also ends the call through the REST API.
- Interrupting repeatedly made Twilio re-send the same interrupt; a short identical-replay guard stops the agent from repeating itself.
- Recording the demo caught two bugs that unit tests had missed. The 15-second consent timer started when the call connected, but the greeting itself takes about 17 seconds to speak, so a caller who listened politely was frozen before pressing `1`; the silence window now opens only after the prompt has played. And when a caller cut in mid-sentence, the agent replayed that one sentence and never read the amount or the keypad options; it now resumes through the end of the readout. Both have regression tests.
- Our individual Twilio account outside the US cannot dial `+1` numbers, which is why the callback rings the judge's browser and the phone number serves the inbound Direction-Lock line.

## What's next

Vendor-directory integration so the callback target always comes from the system of record, a second channel (SMS one-time code) for vendors without keypad access, and audit exports for SOC 2 evidence.

## Built with

Twilio ConversationRelay, Twilio Voice JavaScript SDK, Twilio REST API, TypeScript, Node.js, Fastify, SQLite, Groq, Vitest, fast-check, Cloudflare Tunnel.

## Links

- Live judge bench: https://payguard.gggodlin.com
- Demo video: https://youtu.be/B4olK5_mYns
- Source code (MIT): https://github.com/GGGODLIN/payguard

## Gallery

![A live verification callback in progress: case facts, the browser phone keypad and the case timeline](https://raw.githubusercontent.com/GGGODLIN/payguard/main/devpost/gallery/01-callback-in-progress.jpg)
A live callback in progress. The browser is the phone, and every step lands on the case timeline.

![Case DEMO-1042 approved after the vendor keyed the correct PIN](https://raw.githubusercontent.com/GGGODLIN/payguard/main/devpost/gallery/02-approved.jpg)
Approved only after the correct PIN on the keypad of an outbound callback.

![Case DEMO-2076 frozen after three wrong PINs, with the initiator notice](https://raw.githubusercontent.com/GGGODLIN/payguard/main/devpost/gallery/03-frozen.jpg)
Three wrong PINs freeze the change and tell the initiator to use the original directory.

![The inbound AI phone line page during a live call](https://raw.githubusercontent.com/GGGODLIN/payguard/main/devpost/gallery/04-inbound-ai-line.jpg)
The AI line on the Twilio number explains verification and refuses every approval.

![Architecture: browser, Twilio ConversationRelay, PayGuard server, single-writer engine, Groq LLM, inbound Direction Lock](https://raw.githubusercontent.com/GGGODLIN/payguard/main/devpost/gallery/05-architecture.png)
Twilio carries the call; PayGuard's single-writer engine owns the decision.
