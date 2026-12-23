# Nivas AI

## AI, calls, and WhatsApp

The Nivas assistant uses Sarvam for chat, complaint analysis, and Hindi/Hinglish speech recognition and speech generation. English live-call replies use ElevenLabs Flash when configured, with Sarvam as the fallback. Provider keys stay in the backend environment.

Inbound calls use Plivo Voice XML and a bidirectional 8 kHz μ-law audio WebSocket. Sarvam Saaras v4 transcribes English/Hindi/Hinglish, and the assistant can prepare a complaint and submit it only after the resident confirms by voice. Calls do not dial or transfer to anyone. See [the inbound call setup](docs/plivo-inbound-calls.md).

The Meta WhatsApp Cloud API webhook routes resident text messages to the same assistant and complaint confirmation flow. See [the WhatsApp setup](docs/whatsapp-setup.md). Both channels need a public HTTPS backend and provider account setup.

To enable AI locally, add provider keys to `backend/.env`:

```env
SARVAM_API_KEY=your_key
SARVAM_TEXT_MODEL=sarvam-105b
SARVAM_STT_MODEL=saaras:v4
SARVAM_TTS_MODEL=bulbul:v4-flash
SARVAM_TTS_SPEAKER=neha_en_customer
SARVAM_TTS_HI_SPEAKER=kavya_hi_conversational
ELEVENLABS_API_KEY=your_key
ELEVENLABS_VOICE_ID=your_voice_id
```

Restart the backend after changing the environment. The phone assistant uses resident account matching and requires explicit confirmation before creating a complaint. Sarvam provides tool-enabled chat completions, Saaras speech-to-text and Bulbul text-to-speech through its official APIs: [Chat Completions](https://docs.sarvam.ai/api/token-factory/chat-completions), [Speech-to-Text](https://docs.sarvam.ai/api/api-guides-tutorials/speech-to-text/rest-api), [Text-to-Speech](https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/rest-api).

### Assistant behavior

- Residents can ask about their own complaints, look up the issue catalogue, check assignment-safe community trends, and prepare a complaint. Complaint creation occurs only after the resident confirms the preview.
- Administrators can ask for real society-wide summaries, review department workloads, find available authority staff, and prepare status, priority, or assignment changes. The confirmation commits the action and creates an in-app notification for the assigned authority.
- Authorities can view only actively assigned work and prepare progress updates. A confirmed update adds a ticket timeline record and notifies the resident.
- Each conversation is private to the demo actor selected for that browser. API role, society and record scoping are enforced on the server. The public role selector is for local demonstration only and does not provide production identity security.

Phase 2 database changes are in `backend/prisma/migrations/20261214102755_ai_conversations_and_actions/`. Apply them with `npx prisma migrate deploy` in `backend/` before starting the updated API.

Nivas AI is a society grievance management web application. It serves the Nivas Residency demonstration society through one responsive website with Resident, Administrator and Authority experiences.

## Architecture

- `frontend/` — Next.js App Router, React, TypeScript and Tailwind CSS. Shared application with responsive layouts and role-aware navigation; no Flutter or Dart.
- `backend/` — Node.js, Express and TypeScript REST API. Extend the existing app and `/health` route rather than replacing them.
- PostgreSQL and Prisma — relational persistence, migrations and seeded demonstration data, including Phase 2 conversation, action audit, voice session and notification records.

The backend is the source of truth for role-specific permissions, complaint state and dashboards. The public role selector uses shared demo records and is not production authentication. AI recommendations are advisory; any AI-prepared ticket changes or authority assignments require explicit confirmation.

## Local setup

1. Install Node.js 20.9+ and PostgreSQL, start PostgreSQL, and create a local database named `nivas_ai`.
2. Copy `backend/.env.example` to `backend/.env` and set `DATABASE_URL`.
3. Copy `frontend/.env.example` to `frontend/.env.local`. The default API URL is `http://localhost:4000`.
4. Run `npm install` in both `backend/` and `frontend/`.
5. From `backend/`, run `npx prisma generate`, `npx prisma migrate deploy`, then `npm run db:seed` for a fresh database.
6. Start the API from `backend/` with `npm run dev`; start the website from `frontend/` with `npm run dev`.

Open `http://localhost:3000`. Set `SARVAM_API_KEY` and `SARVAM_TEXT_MODEL` for live assistant and analysis calls; with no key, assistant chat clearly reports that configuration is missing and the separate issue suggestion is labelled as a demo fallback. Uploaded demonstration photos are stored on the API server under `backend/uploads/` and served through permission-checked API routes.

### Demo accounts

Choose a demo role from the landing page. Nivas AI loads the matching seeded sample user without asking for a password:

- Resident: `resident@nivas.demo`
- Administrator: `admin@nivas.demo`
- Authority: `authority@nivas.demo`
- Additional authorities: `authority2@nivas.demo`, `authority3@nivas.demo`
- Additional residents: `resident2@nivas.demo` through `resident12@nivas.demo`

See [the architecture and implementation plan](docs/architecture-plan.md) for the product scope and security model.
