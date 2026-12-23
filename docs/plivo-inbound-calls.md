# Nivas AI inbound phone assistant

The backend exposes Plivo Voice XML webhooks and a bidirectional WebSocket:

- `POST /api/v1/integrations/plivo/answer` answers an inbound call.
- `GET /api/v1/integrations/plivo/stream` streams caller audio to Sarvam Realtime and returns synthesized audio to Plivo.
- `POST /api/v1/integrations/plivo/turn` remains available for the non-streaming recording fallback.

Plivo streams 8 kHz μ-law audio in both directions. Sarvam Saaras v4 performs live English/Hindi/Hinglish speech recognition. English replies use ElevenLabs Flash when configured; Hindi/Hinglish replies and the fallback voice use Sarvam Bulbul v4 Flash. Residents are matched by their registered caller number. The assistant prepares and reads back a complaint, then submits it only after the caller clearly confirms. Ticket number and priority remain hidden from the caller. Calls do not dial or transfer to anyone.

Set these values in the **backend** environment only:

```dotenv
PLIVO_AUTH_TOKEN=your-current-plivo-auth-token
PLIVO_PHONE_NUMBERS=+918065492686
PLIVO_ALLOWED_CALLERS=8097074146,8668998536
PUBLIC_API_URL=https://your-public-api-host
SARVAM_API_KEY=your-sarvam-key
ELEVENLABS_API_KEY=your-elevenlabs-key
ELEVENLABS_VOICE_ID=your-elevenlabs-voice-id
```

`PUBLIC_API_URL` must be the externally reachable origin of the Nivas backend, with no trailing slash. Keep these secrets out of the frontend and source control. Plivo V3 webhook signatures are validated on both routes using the configured Auth Token.

The live phone flow uses a public bidirectional WebSocket. Keep the backend running and the public HTTPS/WebSocket URL valid while testing. A free host that does not accept inbound WebSockets cannot run this live call flow.

Callers in `PLIVO_ALLOWED_CALLERS` can reach general Nivas assistance even if their phone is not linked to a resident account. They cannot access private records or submit complaints until their number is linked to a resident account with a flat.

In the Plivo console, point the voice application attached to the number at:

```text
https://your-public-api-host/api/v1/integrations/plivo/answer
```

Use `POST`. The Nivas backend must be reachable from Plivo for both this answer URL and the follow-up action URL. A local backend needs a public HTTPS tunnel during a local call test. The application status endpoint is `GET /api/v1/integrations/plivo/status`.
