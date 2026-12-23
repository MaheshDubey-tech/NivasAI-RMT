# Nivas AI — Revised Architecture and Implementation Plan

## Product and scope

Build one fully responsive web application for the Nivas AI Phase 1 demonstration society, Nivas Residency. Residents, administrators and maintenance authorities use the same website and codebase. After sign-in, role-aware navigation presents the relevant experience. Layouts must work on desktop, tablet and mobile browsers.

Phase 1 retains the original scope: complaint submission and tracking, resident registration and flat selection, administrator management and manual assignment, authority task updates, persisted history, the 50 predefined issues, real but optional AI recommendations, and database-backed dashboard metrics. AI stays advisory; authority assignment and status changes remain human actions. Future phases and listed exclusions remain out of scope.

## Repository inspection and reuse

The current workspace contains only a README and a small Express/TypeScript foundation:

- `backend/src/app.ts`: Express app, JSON body parser, permissive CORS, `/health`, JSON 404.
- `backend/src/server.ts`: dotenv loading and HTTP server startup.
- `backend/package.json` and `backend/tsconfig.json`: backend scripts, dependencies and strict TypeScript settings.
- `backend/.env.example` and `backend/.gitignore`.

There is no frontend, Prisma schema, migration, seed, authentication, or domain API. The backend app and health route are reusable. Extend them with modular routes, middleware and services; tighten CORS for the web deployment. Do not recreate the backend from scratch. No app dependencies have been installed.

## Proposed structure

```text
frontend/
  app/                    # App Router pages, layouts and route handlers
  components/             # Shared responsive UI and form components
  features/               # auth, resident, admin, authority, complaints
  lib/                    # API client, session helpers, validation
  styles/                 # Tailwind theme and global styles
backend/
  prisma/                 # schema, migrations, seed
  src/
    config/               # environment and shared configuration
    middleware/           # auth, role checks, validation, error handling
    modules/              # auth, users, society, issues, tickets, AI
    shared/               # Prisma client and shared types/utilities
    app.ts                # existing Express app, extended with API routes
    server.ts             # existing server entry point
```

Use Next.js App Router, React, TypeScript and Tailwind CSS for the frontend. Keep API and business rules in Express. Keep persistence in PostgreSQL through Prisma. Validate request payloads with Zod. Avoid duplicating permission decisions in the UI: frontend visibility is for navigation only; the API enforces every permission.

## Data model

All society-owned records carry a `societyId` scope from the beginning, but Phase 1 seeds and operates only Nivas Residency. Proposed models and core relationships:

- `Society` has many `Building`, `Department`, `User`, `IssueCategory`, `IssueKnowledgeBase` and `Ticket` records.
- `Building` has floors; `Floor` has flats; resident users have a flat association. Authorities may have a department association.
- `User` has a server-validated role: `RESIDENT`, `ADMIN` or `AUTHORITY`. The current demonstration build uses seeded identities selected by role and stores no passwords.
- `IssueCategory` has many knowledge-base issues. Seed exactly 50 active initial issues plus category metadata; custom complaints do not require a predefined issue.
- `Ticket` references its society, resident, flat, category and optional predefined issue. It stores description, priority, status and a transactionally generated unique `NIV-YYYY-0001` ticket number.
- `TicketAssignment` records manual assignment to an authority and department.
- `TicketUpdate` appends status changes and comments with actor and timestamp; status history is never represented by overwriting history.
- `TicketAttachment` records uploaded image metadata and storage references, not image bytes in the relational row.
- `AIAnalysis` stores the structured recommendation, model/provider metadata, fallback mode and timestamp, separately from human-selected ticket values.

Use foreign keys, uniqueness constraints and indexes for society scope, ticket number, status, resident, assignee, and commonly filtered fields. Ticket creation, number allocation and initial history creation must be atomic. Use a database-backed counter/sequence per year or an equivalent concurrency-safe mechanism.

## API and access design

Version feature routes under `/api/v1`; retain `GET /health`. Validate inputs and outputs, return consistent safe errors, and derive society scope and user identity from the authenticated server-side session/token, never from trusted client fields.

Proposed endpoints:

- `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`.
- `GET /society/structure`, `GET /issues/categories`, `GET /issues` for registration and complaint forms.
- `POST /ai/analyze` for non-binding recommendations; safe fallback result clearly marked as demo/fallback when no provider is configured.
- `POST /tickets`, `GET /tickets/mine`, `GET /tickets/:id`, `GET /tickets/:id/history`.
- Administrator: `GET /admin/dashboard`, `GET /admin/tickets`, `PATCH /admin/tickets/:id`, `POST /admin/tickets/:id/assign`; resident, building/flat, category/issue and authority management endpoints as needed.
- Authority: `GET /authority/tickets`, `GET /authority/tickets/:id`, `POST /authority/tickets/:id/updates`.

Residents can read and update only their own permitted records. Authorities can read and update only tickets assigned to them. Administrators can manage records only within their society. Role checks and ownership checks are mandatory backend middleware/service rules for every protected route.

For browser authentication, use a server-managed session with an HttpOnly, Secure-in-production, SameSite cookie. Keep credentials and bearer tokens out of browser local storage. A Next.js server-side API proxy can forward authenticated requests to Express while keeping tokens out of client JavaScript; if a direct browser-to-API topology is selected instead, configure exact CORS origins and cookie/CSRF protections. The implementation milestone should settle one topology before auth is built.

## Role experiences and responsive navigation

- **Resident:** overview, new complaint flow, my complaints, complaint details/history, profile and flat. The submission flow supports category/issue or Other, description, optional photos, AI review/edit, and submission even if AI fails.
- **Administrator:** society overview, searchable/filterable complaint queue and detail, manual assignment/status actions, residents, buildings/flats, issues/categories and authorities. Metrics come from database queries.
- **Authority:** assigned task list, task details with resident/location/attachments, progress comments, status updates and completed tasks. Data is limited to assignments.

Use one shared shell and design system with navigation adapted to role and viewport (desktop sidebar/top bar and compact mobile navigation as appropriate). Use accessible forms, touch targets, loading/empty/error states, and status labels. Never create three separate websites.

## AI design

Provide a provider-independent service interface and a replaceable adapter configured only through server environment variables. The adapter returns schema-validated structured data: likely category, matched issue when applicable, priority, department recommendation, concise summary, safety concern flag and explanation/uncertainty. Persist the analysis separately. Clearly label recommendations and fallback/demo responses. AI errors must not block ticket creation. No provider is selected or configured yet; provider selection can wait until the AI milestone.

## Revised implementation milestones

1. **Approve this plan.** No feature implementation before approval.
2. **Workspace foundations:** initialize Next.js frontend with App Router, TypeScript and Tailwind; verify and minimally extend the existing Express backend; document local run configuration. No replacement of existing backend files without need.
3. **Database and demo data:** Prisma schema, migrations, Nivas Residency hierarchy, roles, departments, sample accounts, exactly 50 issues and at least 15 varied sample tickets.
4. **Role permissions:** demo role selection, server-side actor mapping, and server-enforced role/ownership/society checks. Add a production identity provider before using this with real residents.
5. **Shared web system:** responsive shell, theme, accessible reusable components and role-aware route protection.
6. **Resident workflow:** structure selection, complaint creation, attachments, AI review integration, ticket list/details/history and profile.
7. **AI analysis:** provider abstraction, schema validation, configured provider integration and clearly labelled fallback mode; submission remains available if AI fails.
8. **Administrator workflow:** dashboard metrics, queue search/filters, detail, manual assignment/status, resident/structure/issue/authority management.
9. **Authority workflow and history:** assigned queue, detail, updates/comments, completed tasks and complete audit history.
10. **Integration validation:** API permissions, responsive browser flows, migrations/seeds, frontend/backend builds, accessibility and security review.

After each milestone, report delivered files/modules, validation performed, known issues and the next milestone. Do not represent incomplete or simulated integrations as working production features.

## Environment and external dependencies

Expected configuration includes `DATABASE_URL`, `PORT`, `FRONTEND_URL`/allowed origins, and—only when configured—AI provider credentials. Development attachment storage needs a documented local strategy; production object storage is not selected. Do not commit `.env` files or production secrets. PostgreSQL and AI credentials are not currently supplied.

## Assumptions and decisions

Confirmed by the user: web application only; Next.js App Router, React, TypeScript and Tailwind; retain Express/TypeScript and PostgreSQL/Prisma; one shared responsive site for all three roles; preserve Phase 1 requirements; wait for approval of this revised plan.

Proposed for approval: Next.js server-side proxy with HttpOnly cookie-backed authentication; society-scoped authorization; modular feature folders; provider-neutral AI integration. These choices fit the requested security and architecture and can be refined during the relevant milestone. AI vendor and production attachment storage can be chosen later and do not block approval of the architecture.

## Acceptance approach

Acceptance checks include migration and seed repeatability, exactly 50 seeded issues, concurrent ticket-number uniqueness, role and ownership access boundaries, resident submission with and without AI availability, admin assignment/overrides, authority assignment isolation, persisted status/comment history, database-backed metrics, responsive layouts at mobile/tablet/desktop sizes, accessible validation and error states, and clean frontend/backend builds. Build and schema validation are being recorded in the implementation handoff.

## Development demo logins

After seeding, all demo accounts use `NivasDemo2026!`:

- Resident: `resident@nivas.demo`
- Administrator: `admin@nivas.demo`
- Authority: `authority@nivas.demo`
- Additional authorities: `authority2@nivas.demo`, `authority3@nivas.demo`
- Additional residents: `resident2@nivas.demo` through `resident12@nivas.demo`
