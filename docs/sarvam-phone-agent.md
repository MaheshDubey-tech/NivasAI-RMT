# Nivas AI phone agent setup

## Plivo line

The existing Plivo line is **08031453147** (India format: **+918031453147**). Do not buy or rent another number. The Plivo Auth ID and Auth Token are entered into the secure Plivo connection form in Sarvam Voice Agents; they do not belong in the Nivas website or a browser variable.

In Sarvam Voice Agents, open **Deploy → Phone Numbers → Add Connection → Plivo**. Add the credentials in the secure form, then add `+918031453147`. In Plivo, create an application with Sarvam’s inbound answer URL `https://apps.sarvam.ai/api/app-runtime/v1/channels/plivo`, attach it to the number, then create an inbound deployment to the Nivas complaint agent.

## Agent instructions

Use this as the agent’s instruction text:

> You are Nivas AI, the phone assistant for a residential community. Speak warmly and briefly in the caller’s language; handle English, Hindi and Hinglish. Answer common questions from the attached Nivas FAQ immediately without calling an API. Do not promise repair times. The portal is not an emergency service. For fire, gas, exposed live wires, someone trapped in a lift, violence or immediate danger, tell the caller to contact emergency services or building security now. For a complaint, collect what happened and the exact building/flat/common-area location. Read back a concise summary and ask whether the caller confirms submission. Never submit before an explicit yes. After confirmation, call the `submit_nivas_phone_complaint` API tool once with the caller phone number, Sarvam interaction ID, and full confirmed description. If the backend says the caller number is not registered, ask them to contact their administrator; do not create an anonymous complaint. Tell them the community team received the concern, without speaking a ticket number or priority. If the backend cannot categorize the concern, ask one specific follow-up and retry only after the caller confirms again.

## API tool

- Name: `submit_nivas_phone_complaint`
- Method: `POST`
- URL: `https://<public-api-domain>/api/v1/integrations/voice/complaints`
- Header: `Authorization: Bearer <VOICE_AGENT_TOOL_TOKEN>`
- Body JSON:

```json
{
  "callerPhone": "@User Identifier",
  "interactionId": "@Interaction ID",
  "description": "<confirmed complaint, including location>",
  "confirmed": true
}
```

Configure the tool to run only after the caller confirms. The backend matches the caller number to exactly one resident, stores the complaint using Sarvam analysis, and returns a short confirmation with no ticket number or priority. It deduplicates repeated calls by Sarvam interaction ID.

The Nivas callback must be reachable over public HTTPS. Set `VOICE_AGENT_TOOL_TOKEN` in the backend environment and use the same value in Sarvam’s masked API-tool auth configuration. Add each resident’s mobile phone in **Administrator → People & teams** using E.164 format, such as `+919876543210`, before expecting their call to create a ticket.

## Fast answers

Upload [nivas-phone-faq.md](nivas-phone-faq.md) as the agent knowledge base so common questions can be answered without the complaint API call.
