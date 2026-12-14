# Nivas AI

## Phase 2 AI assistant setup

The Nivas AI workspace includes persistent role-based conversations, multilingual text chat, server-authorized read tools, confirmation-gated writes, administrator assignment notifications, and an optional browser voice session. AI requests use OpenAI Responses; browser voice uses Realtime WebRTC with a short-lived server-issued client secret. The permanent key stays on the backend.

To enable live AI, add an OpenAI API key to `backend/.env`:

```env
OPENAI_API_KEY=your_key
OPENAI_TEXT_MODEL=gpt-5.4-mini
OPENAI_REALTIME_MODEL=gpt-realtime-2.1
OPENAI_VOICE=marin
```

Restart the backend after changing the environment. Without a key, chat clearly reports `AI_NOT_CONFIGURED`; complaint intake remains available and its separate keyword suggestion is explicitly labelled as a demo fallback. Live voice also requires microphone permission and a secure browser context (`localhost` is supported).

### Assistant behavior

- Residents can ask about their own complaints, look up the issue catalogue, check assignment-safe community trends, and prepare a complaint. Complaint creation occurs only after the resident confirms the preview.
- Administrators can ask for real society-wide summaries, review department workloads, find available authority staff, and prepare status, priority, or assignment changes. The confirmation commits the action and creates an in-app notification for the assigned authority.
- Authorities can view only actively assigned work and prepare progress updates. A confirmed update adds a ticket timeline record and notifies the resident.
- Each conversation is private to its signed-in owner. API permissions and database scoping are enforced on the server; client role labels do not grant access.

Phase 2 database changes are in `backend/prisma/migrations/20261214102755_ai_conversations_and_actions/`. Apply them with `npx prisma migrate deploy` in `backend/` before starting the updated API.

Nivas AI is a society grievance management web application. It serves the Nivas Residency demonstration society through one responsive website with Resident, Administrator and Authority experiences.

## Architecture

- `frontend/` — Next.js App Router, React, TypeScript and Tailwind CSS. Shared application with responsive layouts and role-aware navigation; no Flutter or Dart.
- `backend/` — Node.js, Express and TypeScript REST API. Extend the existing app and `/health` route rather than replacing them.
- PostgreSQL and Prisma — relational persistence, migrations and seeded demonstration data, including Phase 2 conversation, action audit, voice session and notification records.

The backend is the source of truth for authentication, role permissions, complaint state and dashboards. AI recommendations are advisory; any AI-prepared ticket changes or authority assignments require explicit confirmation.

## Local setup

1. Install Node.js 20.9+ and PostgreSQL, start PostgreSQL, and create a local database named `nivas_ai`.
2. Copy `backend/.env.example` to `backend/.env`. Set `DATABASE_URL` and replace the development `JWT_SECRET` with a random value.
3. Copy `frontend/.env.example` to `frontend/.env.local`. The default API URL is `http://localhost:4000`.
4. Run `npm install` in both `backend/` and `frontend/`.
5. From `backend/`, run `npx prisma generate`, `npx prisma migrate deploy`, then `npm run db:seed` for a fresh database.
6. Start the API from `backend/` with `npm run dev`; start the website from `frontend/` with `npm run dev`.

Open `http://localhost:3000`. Set `OPENAI_API_KEY` and `OPENAI_TEXT_MODEL` for live assistant and analysis calls; with no key, assistant chat clearly reports that configuration is missing and the separate issue suggestion is labelled as a demo fallback. Uploaded demonstration photos are stored on the API server under `backend/uploads/` and served through permission-checked API routes.

### Demo accounts

The seed sets the development password `NivasDemo2026!` for the listed accounts:

- Resident: `resident@nivas.demo`
- Administrator: `admin@nivas.demo`
- Authority: `authority@nivas.demo`
- Additional authorities: `authority2@nivas.demo`, `authority3@nivas.demo`
- Additional residents: `resident2@nivas.demo` through `resident12@nivas.demo`

See [the architecture and implementation plan](docs/architecture-plan.md) for the product scope and security model.
