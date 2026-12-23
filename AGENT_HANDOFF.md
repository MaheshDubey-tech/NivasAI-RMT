# Nivas AI handoff

## Current state

- Responsive Next.js App Router + React + TypeScript + Tailwind frontend, Express/TypeScript API, Prisma/PostgreSQL.
- Shared public demo role picker for Resident, Administrator and Authority; no login, registration, JWT middleware, password fields, password hashes, or password dependencies remain in source. Backend maps the role header to a seeded society user and enforces role, society and ownership checks. This is demo access, not production identity security.
- 50 predefined issues in 10 categories and 15 seed complaints. Demo database also contains 3 towers, residents, administrators and authority staff.
- AI uses Sarvam Token Factory chat completions, Saaras v4 speech recognition and Bulbul v4 Flash speech generation. Text tool calls remain role-aware and write actions are confirmation gated. Voice is turn based push-to-talk.
- `SARVAM_API_KEY` is configured in local `backend/.env`; do not print or commit it. The local API was restarted and reports Sarvam configured.
- Applied Prisma migrations for dropping legacy demo passwords and setting the voice provider default to Sarvam. The local PostgreSQL database has 50 issues, 16 accounts and 15 seeded sample complaints.
- Frontend `npm run typecheck && npm run build` and backend `npm run build && npm test` passed after the Sarvam chat and push-to-talk migration (3 backend permission tests pass). Prisma migrations are applied and database status is up to date. A live streamed chat request succeeded with Sarvam. A live ordinary kitchen leak analysis returned HIGH and `safetyConcern: false` after the safety normalization was added.
- Workspace has no usable `.git` metadata. Earlier session reported commit `3b34c2f` pushed, but this session could not inspect current diff/status or push.

## Next actions

1. Exercise Saaras STT and Bulbul TTS with a real microphone turn in the browser; chat and structured complaint analysis have been verified live.
3. Re-establish repository metadata only if publishing changes is required.

## Useful commands

- Backend: `cd backend && npx prisma validate && npx prisma migrate deploy && npm run db:seed && npm run build && npm test`
- Frontend: `cd frontend && npm run typecheck && npm run build`
- Demo URLs: `http://localhost:3000` (web), `http://localhost:4000/health` (API)
