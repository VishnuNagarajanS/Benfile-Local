# BENFILE - working notes for Claude sessions

Client financial intelligence platform (India). Next.js 15 + Supabase (project `fxashuozglfcevdivtud`) + Netlify (`benfile.netlify.app`).

## How to ship
- `npm run typecheck && npm test && npm run build` before every commit. Tests use fake fetch only - never the network.
- No global git identity on this machine: pass the committer with `-c user.name=... -c user.email=...` (GitHub noreply address).
- Netlify is **not** git-linked. Deploy with `netlify deploy --build --prod --message "..."` from the project folder.
- Schema changes: write `supabase/migrations/000N_*.sql` **and** apply the same SQL with the Supabase MCP `apply_migration`. Applied so far: 0001-0009. **0010 (machine ingest + provider_sessions)**: applied 2026-12-14 to the local dev project `benfile-dev` (`lqkzptjmbrnoioagtbvz`, used by .env.local); NOT yet applied to production `fxashuozglfcevdivtud`.
- The desktop app copies any `@file` PDF into `public/`; remove it before committing (public/ is served).
- After a deploy, a browser that still has the old build shows "Application error: a client-side exception"; a reload fixes it.

## Product decisions already made (do not re-open without the owner)
- **Consent first, always.** No lookup of any kind runs on a person before they accept Part A. There is no covert mode and none should be added.
- **Two-stage consent** (`src/lib/portal/consent-stages.ts`, RPC `portal_consent`): Part A preliminary screening (30 days; identity name match, phone/e-mail ownership, sanctions/PEP, corporate, court, news, nominated profiles only) and Part B full verification (365 days). The server clamps ticked categories to the stage; the typed name + terms version + device + time are the evidence.
- **Portal links are handed over by a person.** The prospect form offers WhatsApp / mailto drafts on the RM's own device; BENFILE never sends the link itself. The owner explicitly declined adding OTP or other authentication to the link.
- **Identifiers never go into search forms.** PAN, Aadhaar, phone, e-mail enter only through verification ingest (hashed + masked, full value sealed in `sensitive_values`). Matching details on the External tab are employer, occupation, cities (comma-separated, union), DOB, nominated profile URLs.
- **Declared contact** (mobile/e-mail typed by the RM at prospect creation or via Contact tab → Add/Edit contact) is masked + hashed on `clients`, full value sealed when the role has `verification:ingest`, labelled "client declared" until an ownership check confirms it.
- **Self-declared details on the portal** (0008, RPC `portal_declare_details`, table `client_declarations`, `src/lib/portal/declared-details.ts`): the person may type name, DOB, PAN, Aadhaar, passport, voter ID, DL, mobiles, e-mails, addresses - all optional, only after Part A/B consent. Same masking + hashing as ingest (`bf_*` SQL helpers mirror `masking.ts`), full value sealed in `sensitive_values` - **including Aadhaar** (owner decision 2026-10-14, migration 0009; consent terms version bumped to 2026-10-14 so Part A no longer promises "no storage of your Aadhaar number"). Items stay CLIENT DECLARED; accept = reviewer noted, reject = retired, new value = earlier SUPERSEDED. Shown on Contact tab + Documents → Portal submissions (masked only).
- **External search re-runs re-score PENDING findings** with the latest matching details; reviewed findings are never touched.
- `ActionForm` includes the clicked submit button's name/value (multi-button decision forms depend on it).

## Where things are
- Provider clients (KYC checks, portal DigiLocker / eKYC / AA / e-mail OTP, CAS import): `src/lib/verification/*`, actions `src/lib/actions-verification.ts`, routes `/api/portal/*`, `/api/connect/[flow]/callback`. Catalogue status `LIVE_CLIENT`; contract-only providers stay `INTEGRATION_POINT` (shown as "webhook ingest only" when keys are set). See docs/INTEGRATIONS.md.
- Integration catalogue + pricing: `src/lib/integrations/{catalog,pricing}.ts`; live connectors `src/lib/external/live/*`; status on `/admin`. Purchase guidance `docs/PURCHASE_LIST.md`.
- **Provider keys live only in Netlify env vars** (Site configuration → Environment variables, or `netlify env:set`). The owner adds keys themselves; Claude never types or pastes a key anywhere - it checks presence with `netlify env:list --json` (names only), then redeploys (`netlify deploy --build --prod`, required for the server to see a new variable).
- Keys set as of 2026-10-14: `DILISENSE_API_KEY` (Screening API, free 100 calls/month then EUR 0.10; adverse media is a separate product - set `DILISENSE_ADVERSE_MEDIA=true` only once subscribed), `ATTESTR_AUTH_TOKEN` (the console "API Token", sent as `Authorization: Basic`), `OPENSANCTIONS_API_KEY`, `ECOURTS_API_TOKEN` (name search param is `query`, confirmed 2026-12-14; response has petitioners[] / respondents[] arrays). Brave / ComplyAdvantage / everything else still sandbox. Dilisense contract: GET /v1/checkIndividual, `x-api-key`, dob dd/mm/yyyy, fuzzy_search=1; media GET /v1/media/checkIndividual with fetch_articles=true → news_exposures by category.
- When a live connector supersedes a sandbox, that sandbox's PENDING findings are marked SUPERSEDED on the next run (finding_review enum value added in 0007).
- **Sandbox external connectors are off by default** (made-up records built from the client's own name). `EXTERNAL_SANDBOX=true` turns them on for demos only. A search lists uncovered sources as skipped and retires earlier PENDING sandbox findings.
- **External findings scored NOT_A_MATCH are not stored** (sanctions / PEP screens always are, graded by match: a hit that scores as someone else is LOW and sits in the weak list for a reviewer to reject; a clean screen shows CLEAR; a newer screen from the same source retires earlier PENDING ones); earlier PENDING non-matches are retired on re-run. LOW_CONFIDENCE ones sit in a collapsed "probably not this client" list. Web / news hits score only the name, employer and city their own text shows (`src/lib/external/live/text-candidate.ts`).
- Prospect flow: `/clients/new` right panel → `createProspect` (`src/lib/actions.ts`) → portal `/portal/[token]` (`src/components/portal/portal-app.tsx`, session-less Supabase client) → External Intel tab search works with no verification run (`src/lib/external/prospect-subject.ts`).
- Staff how-to: `docs/HOW_TO_USE.md`. Consent form text: Claude doc "BENFILE Client Consent & Screening Authorisation".

## Test data
- A real-person test record exists in Supabase (see the clients table, created 2026-10-12). Treat its data as personal data and never copy its details into the repo.
- Demo accounts in README (admin@benfile.local etc.).
