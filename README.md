# Nivas AI

Nivas AI is a society grievance management web application. Phase 1 serves one demonstration society, Nivas Residency, with one responsive website and role-based Resident, Administrator and Authority experiences.

## Architecture

- `frontend/` — Next.js App Router, React, TypeScript and Tailwind CSS. Shared application with responsive layouts and role-aware navigation; no Flutter or Dart.
- `backend/` — Node.js, Express and TypeScript REST API. Extend the existing app and `/health` route rather than replacing them.
- PostgreSQL and Prisma — relational persistence, migrations and seeded demonstration data, to be added in the database milestone.

The backend is the source of truth for authentication, role permissions, complaint state and dashboards. AI recommendations are advisory. They do not assign authorities, change ticket status or prevent complaint submission.

## Revised plan

See [the architecture and implementation plan](docs/architecture-plan.md). Implementation is paused at the planning gate until that plan is approved.

## Local setup

1. Install Node.js 20.9+ and PostgreSQL, start PostgreSQL, and create a local database named `nivas_ai`.
2. Copy `backend/.env.example` to `backend/.env`. Set `DATABASE_URL` and replace the development `JWT_SECRET` with a random value.
3. Copy `frontend/.env.example` to `frontend/.env.local`. The default API URL is `http://localhost:4000`.
4. Run `npm install` in both `backend/` and `frontend/`.
5. From `backend/`, run `npx prisma generate`, `npx prisma migrate deploy`, then `npm run db:seed`.
6. Start the API from `backend/` with `npm run dev`; start the website from `frontend/` with `npm run dev`.

Open `http://localhost:3000`. Optional real AI analysis uses `OPENAI_API_KEY` and `OPENAI_MODEL`; with no key, the interface clearly labels its keyword-based demo suggestion. Uploaded demonstration photos are stored on the API server under `backend/uploads/` and served through permission-checked API routes.

### Demo accounts

The seed sets the development password `NivasDemo2026!` for the listed accounts:

- Resident: `resident@nivas.demo`
- Administrator: `admin@nivas.demo`
- Authority: `authority@nivas.demo`
- Additional authorities: `authority2@nivas.demo`, `authority3@nivas.demo`
- Additional residents: `resident2@nivas.demo` through `resident12@nivas.demo`

See [the architecture and implementation plan](docs/architecture-plan.md) for the product scope and security model.
