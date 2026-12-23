# Nivas AI: privacy, phone and WhatsApp rollout

## Privacy change implemented

- Residents and authorities do not receive the human-readable ticket number or complaint priority from ticket APIs, screens, notifications or assistant tool results.
- Residents see category, issue, status, location, team and progress. Administrators retain the ticket number and priority in their queue and detail view.
- Resident AI intake omits priority from its response. The backend performs and stores its own Sarvam analysis when the complaint is submitted.
- The web app still uses an opaque database record key for authenticated detail and update requests. It is not displayed as a ticket number.

## Phone call assistant: implementation and activation

Use Sarvam Voice Agents to run the conversation, with a Plivo inbound number connected as its telephony provider. Sarvam’s hosted platform handles live speech recognition, reasoning, speech generation and call orchestration; its API tools can call a Nivas endpoint during the conversation. This avoids building and operating a real-time audio WebSocket bridge in the Nivas API. Sarvam documents Plivo as a supported bring-your-own telephony provider and documents API tools for calling an external backend.

Implemented the protected `/api/v1/integrations/voice/complaints` endpoint. It accepts a caller number, interaction ID, confirmed description and `confirmed: true`; checks that the E.164 caller phone matches one resident with a flat; asks Sarvam to categorize and save the complaint; and deduplicates by interaction ID. It never returns the complaint number or priority. `VOICE_AGENT_TOOL_TOKEN` is generated locally in ignored `backend/.env` with mode `0600`.

The endpoint needs a publicly reachable HTTPS backend before Sarvam can call it. Register the resident mobile number in Administrator → People & teams so caller matching succeeds. The API Tool and FAQ text are prepared in [the phone-agent setup guide](docs/sarvam-phone-agent.md) and [the short FAQ pack](docs/nivas-phone-faq.md).

The provided Plivo line `08031453147` (international format `+918031453147`) is ready to connect. Required provider setup: Sarvam Voice Agents enabled for the account, enter the Plivo credentials in its masked Plivo connection form, attach Sarvam’s inbound answer application to the existing number, and deploy the Nivas API to a public HTTPS URL. The credential values are not required in the Nivas frontend or Plivo-facing code.

## WhatsApp complaint assistant: implementation and activation

Use Meta WhatsApp Cloud API directly for inbound messages and replies. It avoids adding a second messaging provider. Plivo’s published WhatsApp requirements include Meta business verification, WABA setup and a ₹1,00,000 monthly minimum commitment for India, so it is not the suitable low-complexity option here.

Implemented `/api/v1/integrations/whatsapp/webhook`: Meta challenge verification, HMAC signature verification over raw request bytes, resident phone matching, fast FAQ replies, Sarvam assistant conversations, YES/NO complaint confirmation and message-ID deduplication. Configuration steps are in [the WhatsApp setup guide](docs/whatsapp-setup.md). It requires Meta app credentials and a deployed public HTTPS endpoint before it can receive messages.

Required provider setup: a Meta Business Portfolio, verified business, WhatsApp Business Account and registered number, a Meta app with a system-user access token, app secret, phone-number ID, webhook verify token and a deployed public HTTPS callback URL. Meta’s Cloud API is hosted and removes the need to run WhatsApp infrastructure.

## Implementation order after provider access

1. Add a server-owned complaint intake service shared by the website, phone and WhatsApp paths, with resident/society validation and idempotency.
2. Add the signed Sarvam call-result and authenticated Sarvam API-tool endpoints; configure and test the hosted voice agent with a Plivo line.
3. Add Meta webhook verification, inbound text handling, message deduplication, resident phone matching and outbound replies.
4. Exercise both channels end to end on test numbers before enabling the production numbers.

## Integration environment variables

Phone: `VOICE_AGENT_TOOL_TOKEN`, `SARVAM_VOICE_WEBHOOK_SECRET`, `PUBLIC_API_URL`. Keep Plivo credentials in Sarvam’s telephony connection when using bring-your-own telephony.

WhatsApp: `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_GRAPH_API_VERSION`, `PUBLIC_API_URL`.

Never put these credentials in frontend environment variables or commit them to git.
