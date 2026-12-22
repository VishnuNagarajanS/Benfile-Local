# BENFILE integrations

Source documents: [BENFILE_APIS.pdf](./BENFILE_APIS.pdf) (75 APIs in 10 categories),
[BENFILE_APIS_PRICING_BY_CATEGORY.pdf](./BENFILE_APIS_PRICING_BY_CATEGORY.pdf) and
[BENFILE_APIS_PRICING_BY_TIER.pdf](./BENFILE_APIS_PRICING_BY_TIER.pdf) (commercial status, October 2026).
Machine-readable catalogue: `src/lib/integrations/catalog.ts`; pricing: `src/lib/integrations/pricing.ts`.
Live status is shown on **/admin → Integration catalogue**. What to buy: [PURCHASE_LIST.md](./PURCHASE_LIST.md).

## How it works

```
process.env (server only)
   └─ src/lib/integrations/catalog.ts     which env vars each API needs → LIVE / SANDBOX_FALLBACK / NOT_CONFIGURED / MANUAL
   └─ src/lib/external/live/index.ts      builds a live connector when its env vars exist and drops the sandbox it supersedes
   └─ src/lib/integrations/http.ts        timeout, retry (429/5xx), per-provider rate limit, secret scrubbing, injectable fetch
```

* Secrets are read from the server environment only (Netlify → Site configuration → Environment variables). They never
  reach the browser; the admin page only reports whether a variable is *set*.
* Every live connector implements the existing `ExternalConnector` interface, so findings still pass through consent
  checks, entity resolution, media classification, PENDING human review and the audit trail. Nothing attaches to a
  Client 360 profile without a reviewer.
* With no credentials configured the behaviour is unchanged: all sandbox connectors run and are labelled **Sandbox**.

## Live connectors (switch on by setting the variables)

| Connector key | Catalogue | Env vars | Supersedes | Notes |
| --- | --- | --- | --- | --- |
| `attestr-mca` | 5.1–5.4 | `ATTESTR_AUTH_TOKEN` (+ optional `ATTESTR_FETCH_DIRECTORS=false`) | `mca-sandbox` | Employer → MCA master via autocomplete; director match → DIRECTORSHIP with DIN. PAN from director rows is never stored. DPDP V3 consent applies. |
| `opensanctions` | 6.3, 6.5 | `OPENSANCTIONS_API_KEY` (+ optional `OPENSANCTIONS_DATASET`, `OPENSANCTIONS_THRESHOLD`) | `sanctions-sandbox` | Query-by-example `/match/default`; topics split into SANCTIONS_SCREEN and PEP_SCREEN (always stored, even on zero hits). |
| `dilisense` | 6.1, 6.2, 6.4 | `DILISENSE_API_KEY` (+ `DILISENSE_ADVERSE_MEDIA=true` once the Adverse Media product is subscribed; optional `DILISENSE_BASE_URL`, `DILISENSE_MEDIA_ENDPOINT`) | `sanctions-sandbox` | `checkIndividual` (dob as dd/mm/yyyy, fuzzy_search=1) grouped by `source_type`; adverse media from `/media/checkIndividual` grouped by category. Free tier 100 calls/month. |
| `complyadvantage` | 10.6 (alt. for 6.x) | `COMPLYADVANTAGE_API_KEY` (+ optional `COMPLYADVANTAGE_SEARCH_URL`, `COMPLYADVANTAGE_FUZZINESS`) | `sanctions-sandbox` | One search → SANCTIONS_SCREEN + PEP_SCREEN + one NEWS finding per adverse-media article. Enterprise contract pricing. |
| `ecourts` | 7.1–7.3, 9.13 | `ECOURTS_API_TOKEN` (+ optional `ECOURTS_BASE_URL`, `ECOURTS_SEARCH_PARAM`) | `courts-sandbox` | Partner docs are behind login: name search uses the `query` parameter (confirmed live 2026-12-14; `party_name` is ignored by the API). Results are free-text matches, so each case is scored against its listed petitioners / respondents. Legal records always need human review. |
| `brave-web` | 10.2 | `BRAVE_SEARCH_API_KEY` | `web-sandbox` | Query = quoted name + one corroborator (employer / city). Identifiers are never sent. |
| `brave-news` | 10.5 | `BRAVE_SEARCH_API_KEY` | `media-sandbox` | Last 12 months, India, routed through adverse-media classification. |
| `landlens` | 9.10, 9.14, 9.15 | `LANDLENS_API_KEY` (+ optional `LANDLENS_BASE_URL`) | – | Property side: **Inventory → project → Price intelligence → “Refresh guideline value from LandLens”** writes `guideline_value_per_sqft` and an OFFICIAL_GUIDELINE comparable; Layout intelligence has **Check approval (LandLens)** (ppa_approval → APPROVAL DD item) and **Fetch road width** (road_width → project road widths + ROAD_WIDTH DD item); both land as *pending review*. Tamil Nadu only. |
| India Property Register client | P.1-P.3 | `INDIA_PROPERTY_API_KEY` | – | **Inventory → project → Check land records**: up to 5 survey numbers, the RERA number and the approval number → DD items as *pending review* or *potential issue*. Never overwrites a person's entry. Projects only, never Client 360 (provider terms). LandLens stays for the free guideline value; its paid lookups need `LANDLENS_PAID_LOOKUPS=true`. EC is not covered. |

## Live provider clients (src/lib/verification)

Each check runs only under an unexpired consent that covers its source, reads identifiers from sealed values
(portal declarations, declared contact, latest run) through the audited `reveal_sensitive` RPC, and records a **new
verification run** merged over the latest payload (india-kyc-composite shape). Nothing is overwritten.

| Where | Provider | Catalogue | Env vars | Contract source |
| --- | --- | --- | --- | --- |
| Verification History → Provider checks → Bank account | Setu penny drop | 1.6, 2.1 | `SETU_CLIENT_ID`, `SETU_CLIENT_SECRET`, `SETU_BAV_PRODUCT_INSTANCE_ID` (`SETU_ENV=production` for live hosts) | docs.setu.co (public). Never retried automatically. |
| … → PAN, Mobile | HyperVerge | 1.2, 1.7 | `HYPERVERGE_APP_ID`, `HYPERVERGE_APP_KEY` (+ `HYPERVERGE_BASE_URL`, `HYPERVERGE_MOBILE_URL`) | Current docs are behind HyperVerge's login; built on the public legacy `verifyPAN` spec. **Confirm with HyperVerge before going live.** |
| … → Address | Mappls address validation (falls back to Geocode when the reserved Address Validation API is not enabled for the key) | 1.9 | `MAPPLS_CLIENT_ID`, `MAPPLS_CLIENT_SECRET` (or `MAPPLS_REST_KEY`) | developer.mappls.com (public) |
| … → Employment, GST | Indiconnect BizStack (UAN lookup by mobile → UAN history; GST) | 4.2, 5.8 | `INDICONNECT_APP_ID`, `INDICONNECT_SERVICE_KEY`, `INDICONNECT_AUTH_TOKEN` (`<accessKey>:<code>`), `INDICONNECT_BASE_URL` for production | developer.indiconnect.in (public; staging URL only) |
| … → PAN, Bank account, GST, Credit report, Employment; Client portal → DigiLocker | Decentro (PAN_COMPARE with basic-PAN fallback; v3 bank check with name match; GSTIN; Equifax credit report; mobile → EPFO; DigiLocker e-Aadhaar + issued documents) | D.1 - D.6 | `DECENTRO_CLIENT_ID`, `DECENTRO_CLIENT_SECRET` (+ `DECENTRO_KYC_MODULE_SECRET`, `DECENTRO_BANKING_MODULE_SECRET` or `DECENTRO_CORE_BANKING_MODULE_SECRET`, `DECENTRO_PROVIDER_SECRET` when the account has per-module secrets; `DECENTRO_CONSUMER_URN` required for bank checks; `DECENTRO_ENV=production` for live hosts; optional `DECENTRO_BAV_TYPE`, `DECENTRO_CREDIT_INQUIRY_PURPOSE`) | docs.decentro.tech (public). First choice for these checks when its keys are set; DigiLocker runs through Decentro instead of API Setu when configured. Bank checks and credit pulls are never retried. |
| Client portal → Verify online | DigiLocker (OAuth + PKCE, e-Aadhaar HMAC checked) | 1.4 | `DIGILOCKER_CLIENT_ID`, `DIGILOCKER_CLIENT_SECRET` | Requester API spec v1.12 |
| Client portal → Verify online | Setu Aadhaar eKYC | 1.3 | `SETU_*` + `SETU_EKYC_PRODUCT_INSTANCE_ID` | docs.setu.co; GET response fields not published - parser is tolerant |
| Client portal → Verify online; staff fetch on Verification History | Setu Account Aggregator (accounts + balances) | 2.3–2.5 | `SETU_*` + `SETU_AA_PRODUCT_INSTANCE_ID` (+ `SETU_AA_VUA_SUFFIX`, `SETU_AA_BEARER_TOKEN`) | docs.setu.co; auth style differs between pages - confirm with Setu |
| Client portal → Verify online | MSG91 e-mail OTP widget | 1.8 | `MSG91_AUTHKEY`, `MSG91_WIDGET_ID`, `MSG91_TOKEN_AUTH` | Server verify endpoint from MSG91's integration guide - confirm in the MSG91 panel |
| Assets → Investments → Import holdings | Self-hosted `casparser` (MIT, `services/cas-parser`), paid CASParser as fallback | 8.1–8.5, 8.7, 8.9 (self-hosted); 8.6 AIF and insurance need the paid key | `CAS_PARSER_SERVICE_URL` + `CAS_PARSER_SERVICE_TOKEN`, and/or `CASPARSER_API_KEY` | Self-hosted first; paid API only when the service is down or cannot read the statement, never for a wrong password. See services/cas-parser/README.md. Password defaults to the PAN on file. |

Portal flows need `SUPABASE_SERVICE_ROLE_KEY` and **migration 0010** (`provider_sessions`, service-role ingest).
Aadhaar eKYC, DigiLocker and AA are offered only under Part B consent; e-mail OTP under Part A or B.
Register these redirect URLs with the providers: `<site>/api/connect/digilocker/callback`, `<site>/api/connect/setu-ekyc/callback`, `<site>/api/connect/setu-aa/callback`.

## Contract-only providers (no API client in code)

These providers give their API specification only after a commercial agreement, so no client could be written from
public documents. Setting their keys shows **Keys set - webhook ingest only** on /admin. Their results enter through
`POST /api/ingest` with `Authorization: Bearer <BENFILE_INGEST_API_KEY>` and an existing `clientId`
(needs `SUPABASE_SERVICE_ROLE_KEY` + migration 0010), in the india-kyc-composite shape.

| Category | Providers | Why |
| --- | --- | --- |
| KYC (1.1, 1.5) | Protean PAN (needs DSC signing), HyperVerge OCR | Spec / certificates issued at onboarding |
| Banking (2.2, 2.6–2.8) | Setu Insights, Perfios | Insights needs AA data piping (not built); Perfios spec not public |
| Credit (3.x) | TransUnion CIBIL, CRIF | Spec via KAM only; mutual TLS / IP whitelisting |
| Employment (4.3–4.7) | Attestr UAN, Scofit, FastKYC | Not public |
| Corporate (5.5–5.7) | HyperVerge GST, Indiconnect Udyam | Not built / not public |
| Property (9.8, 9.9, 9.12) | Profiden, Landeed | Docs not reachable / base URL not published |
| Public profiles (10.1, 10.3, 10.4) | LinkedIn, Meta | LinkedIn's API terms forbid KYC / credit use; Meta login not built |

## Manual / portal-only sources

TamilNilam (Patta / Chitta / FMB / A-Register / transfer history), TNREGINET (EC / registration records) and NIC
Property Chain publish no public developer API. They are catalogued as **Manual / portal** and are handled through the
document centre (upload → classify → DD item) until authorised stakeholder access is granted.

## Adding a live connector

1. Implement `ExternalConnector` in `src/lib/external/live/<provider>.ts` using `httpRequest` (inject `fetchImpl` in tests).
2. Register a factory in `src/lib/external/live/index.ts` with its `envVars` and the sandbox keys it `supersedes`.
3. Add / update the catalogue rows in `src/lib/integrations/catalog.ts` (`implementation: 'LIVE_CONNECTOR'`, `connectorKey`).
4. Add tests in `tests/integrations.test.ts` with a fake fetch; never call the network from tests.
5. Add the variable names to `.env.example`; set the values in Netlify.
