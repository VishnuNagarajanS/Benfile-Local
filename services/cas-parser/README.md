# BENFILE CAS parser (self-hosted)

A small FastAPI service around the open-source [`casparser`](https://github.com/codereverser/casparser) library
(MIT, © 2020 Sandeep Somasekharan). It reads CAS PDFs from CAMS, KFintech, NSDL and CDSL and answers in the same
JSON shape as the paid casparser.in `/v4/smart/parse` API, so the app's mapper reads both.

Statements are parsed in memory. They are never written to disk or logged.

## What it covers
| Covered | Not covered (use the paid key) |
|---|---|
| Mutual funds from CAMS / KFintech CAS (detailed and summary) | Insurance policies |
| Demat equity, bonds and MF holdings from NSDL / CDSL CAS | AIF holdings |
| NPS (when the CDSL CAS has an NPS section) | MF Central statements; re-printed or re-saved PDFs |

## Run locally
```powershell
cd services/cas-parser
py -3.12 -m venv .venv
.venv\Scripts\python -m pip install -r requirements-dev.txt
$env:CAS_SERVICE_TOKEN = "<long random string>"
.venv\Scripts\python -m uvicorn app:app --port 8765
```
In the app's `.env.local`, set `CAS_PARSER_SERVICE_URL=http://127.0.0.1:8765` and set `CAS_PARSER_SERVICE_TOKEN` to the same string.

## Deploy
Netlify cannot run this service. Deploy the `Dockerfile` to any container host, such as Render, Railway, Fly.io or Cloud Run.
- Set `CAS_SERVICE_TOKEN` on the host. The service refuses every parse request when the token is unset.
- Use HTTPS only.
- Set `CAS_PARSER_SERVICE_URL` and `CAS_PARSER_SERVICE_TOKEN` in Netlify, then redeploy the app.

## Endpoints
- `GET /health`
- `POST /v4/smart/parse` with header `x-api-key: <token>` and body `{ "pdf_file": "<base64>", "password": "<PAN>" }`

| Status | Meaning |
|---|---|
| 400 | Bad input |
| 401 | Bad token |
| 422 | `detail.code` is `WRONG_PASSWORD`, `UNSUPPORTED` or `UNREADABLE` |
| 503 | No token configured |

The app tries this service first. It falls back to the paid API (if `CASPARSER_API_KEY` is set) when the service is down or returns `UNSUPPORTED` or `UNREADABLE`. It never falls back on a wrong password.

## Tests
```powershell
.venv\Scripts\python -m pytest -q
```
`tests/test_app.py` also checks that `fixtures/cas-selfhosted-sample.json` matches the service's real output. The app's `tests/cas-parser.test.ts` reads that file, so the two sides cannot drift apart. If you change the output shape, regenerate the fixture (see the test's docstring).

Run `pip install -U casparser` from time to time to pick up fixes for statement format changes.
