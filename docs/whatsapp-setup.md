# Nivas AI WhatsApp setup

## Meta configuration

Create a Meta Business app and configure its WhatsApp Business Platform Cloud API. Register the business phone number and subscribe the app to the WhatsApp `messages` webhook field.

Set the callback URL to:

```text
https://<public-api-domain>/api/v1/integrations/whatsapp/webhook
```

Set the webhook verify token to a new random secret and configure the same value as `WHATSAPP_VERIFY_TOKEN`. Copy the Meta app secret to `WHATSAPP_APP_SECRET`. Set the Cloud API system-user access token, phone-number ID and Graph API version in the backend environment. Keep every value on the backend.

## Backend behavior

- GET verifies Meta’s challenge and verify token.
- POST validates Meta’s `X-Hub-Signature-256` against the exact raw request body.
- Resident matching uses the resident profile mobile in E.164 format. Unknown or ambiguous senders cannot create complaints.
- FAQ and safety answers return immediately without calling Sarvam.
- Other text uses the existing Sarvam assistant and catalogue tools.
- Complaint confirmation is handled by replying `YES` or `NO` after Sarvam prepares the complaint. No complaint is created before explicit confirmation.
- Duplicate Meta message IDs are ignored. Outbound follow-ups outside the WhatsApp customer-service window require a Meta-approved template; this integration currently sends replies inside the inbound conversation.

## Required environment

```dotenv
WHATSAPP_VERIFY_TOKEN=
WHATSAPP_APP_SECRET=
WHATSAPP_ACCESS_TOKEN=
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_GRAPH_API_VERSION=v27.0
```

See the current [Meta WhatsApp Business Platform docs](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview) for account creation, number registration and permissions.
