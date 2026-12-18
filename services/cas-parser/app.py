"""
BENFILE self-hosted CAS parser.

Wraps the open-source `casparser` library (MIT, github.com/codereverser/casparser) behind one
HTTP endpoint that answers in the same JSON shape as the paid casparser.in `/v4/smart/parse`
API, so the app's existing mapper (`src/lib/verification/providers/casparser.ts -> parseCas`)
reads both without change.

    POST /v4/smart/parse   header x-api-key: <CAS_SERVICE_TOKEN>
    body  { "pdf_file": "<base64 PDF>", "password": "<PAN>" }
    200   { meta, investor, summary, mutual_funds[], demat_accounts[], nps[], insurance, warnings[] }
    400   bad request (no PDF / not base64 / too large)
    401   missing or wrong service token
    422   wrong PDF password, or not a CAMS / KFintech / NSDL / CDSL statement

The PDF and its password are never written to disk or logged.
"""
from __future__ import annotations

import base64
import binascii
import hmac
import io
import logging
import os
from datetime import date, datetime
from decimal import Decimal
from typing import Any

import casparser
from casparser.exceptions import CASParseError, IncorrectPasswordError, ParserException
from fastapi import FastAPI, Header, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

MAX_PDF_BYTES = 10 * 1024 * 1024

log = logging.getLogger("cas-parser")
app = FastAPI(title="BENFILE CAS parser", version="1.0.0", docs_url=None, redoc_url=None, openapi_url=None)


class ParseRequest(BaseModel):
    pdf_file: str
    password: str | None = None


def _num(v: Any) -> float | None:
    if v is None:
        return None
    try:
        return float(v) if isinstance(v, (Decimal, int, float)) else float(str(v).replace(",", ""))
    except (TypeError, ValueError):
        return None


def _str(v: Any) -> str | None:
    if v is None:
        return None
    s = str(getattr(v, "value", v)).strip()
    return s or None


_DATE_FORMATS = ("%d-%b-%Y", "%d-%B-%Y", "%d/%m/%Y", "%d-%m-%Y", "%Y-%m-%d", "%d %b %Y", "%d %B %Y")


def _iso(v: Any) -> str | None:
    """Statement dates come as e.g. '30-Nov-2026'; the app stores ISO dates (YYYY-MM-DD)."""
    if v is None:
        return None
    if isinstance(v, (date, datetime)):
        return v.strftime("%Y-%m-%d")
    s = str(v).strip()
    for f in _DATE_FORMATS:
        try:
            return datetime.strptime(s, f).strftime("%Y-%m-%d")
        except ValueError:
            pass
    return None


def _get(obj: Any, *names: str) -> Any:
    """Read an attribute (pydantic model) or key (dict), first non-None wins."""
    for n in names:
        v = obj.get(n) if isinstance(obj, dict) else getattr(obj, n, None)
        if v is not None:
            return v
    return None


def _list(obj: Any, name: str) -> list:
    return list(_get(obj, name) or [])


def to_smart_parse(data: Any) -> dict:
    """Convert casparser's CASData / NSDLCASData into the casparser.in smart-parse response shape."""
    period = _get(data, "statement_period")
    investor = _get(data, "investor_info")
    file_type = _str(_get(data, "file_type"))
    cas_type = _str(_get(data, "cas_type"))
    pans: list[str] = []
    total = 0.0
    seen_value = False

    mutual_funds = []
    for folio in _list(data, "folios"):
        if _str(_get(folio, "PAN")):
            pans.append(_str(_get(folio, "PAN")))  # type: ignore[arg-type]
        schemes = []
        registrar = None
        for s in _list(folio, "schemes"):
            val = _get(s, "valuation")
            value = _num(_get(val, "value")) if val is not None else None
            cost = _num(_get(val, "cost")) if val is not None else None
            if value is not None:
                total += value
                seen_value = True
            registrar = registrar or _str(_get(s, "rta"))
            gain_abs = value - cost if value is not None and cost is not None else None
            schemes.append({
                "name": _str(_get(s, "scheme")),
                "isin": _str(_get(s, "isin")),
                "amfi": _str(_get(s, "amfi")),
                "type": _str(_get(s, "type")),
                "units": _num(_get(s, "close")),
                "nav": _num(_get(val, "nav")) if val is not None else None,
                "value": value,
                "cost": cost,
                "valuation_date": _iso(_get(val, "date")) if val is not None else None,
                "gain": {
                    "absolute": round(gain_abs, 2) if gain_abs is not None else None,
                    "percentage": round(gain_abs / cost * 100, 2) if gain_abs is not None and cost else None,
                },
                "transactions_count": len(_list(s, "transactions")),
            })
        mutual_funds.append({
            "folio_number": _str(_get(folio, "folio")),
            "amc": _str(_get(folio, "amc")),
            "registrar": registrar,
            "schemes": schemes,
        })

    demat_accounts = []
    for acc in _list(data, "accounts"):
        for o in _list(acc, "owners"):
            if _str(_get(o, "PAN")):
                pans.append(_str(_get(o, "PAN")))  # type: ignore[arg-type]
        equities, bonds, mfs = [], [], []
        for e in _list(acc, "equities"):
            equities.append({"name": _str(_get(e, "name")), "isin": _str(_get(e, "isin")), "units": _num(_get(e, "num_shares")), "price": _num(_get(e, "price")), "value": _num(_get(e, "value")), "symbol": _str(_get(e, "symbol"))})
        for b in _list(acc, "bonds"):
            bonds.append({"name": _str(_get(b, "name")), "isin": _str(_get(b, "isin")), "units": _num(_get(b, "num_bonds")), "price": _num(_get(b, "market_price", "face_value")), "value": _num(_get(b, "value")), "coupon_rate": _num(_get(b, "coupon_rate")), "maturity_date": _str(_get(b, "maturity_date"))})
        for m in _list(acc, "mutual_funds"):
            mfs.append({"name": _str(_get(m, "name")), "isin": _str(_get(m, "isin")), "units": _num(_get(m, "balance")), "price": _num(_get(m, "nav")), "value": _num(_get(m, "value")), "cost": _num(_get(m, "total_cost"))})
        for row in (*equities, *bonds, *mfs):
            if row["value"] is not None:
                total += row["value"]
                seen_value = True
        demat_accounts.append({
            "dp_id": _str(_get(acc, "dp_id")),
            "client_id": _str(_get(acc, "client_id")),
            "dp_name": _str(_get(acc, "name")),
            "account_type": _str(_get(acc, "type")),
            "holdings": {"equities": equities, "bonds": bonds, "demat_mutual_funds": mfs},
        })

    nps = []
    n = _get(data, "nps")
    if n is not None:
        value = _num(_get(n, "value"))
        if value is not None:
            total += value
            seen_value = True
        nps.append({
            "pran": _str(_get(n, "pran")),
            "cra": _str(_get(n, "nps_sp")),
            "value": value,
            "schemes": [{"name": _str(_get(s, "scheme")), "tier": _str(_get(s, "tier")), "asset_class": _str(_get(s, "asset_class")), "units": _num(_get(s, "units")), "nav": _num(_get(s, "nav")), "value": _num(_get(s, "value"))} for s in _list(n, "schemes")],
        })

    return {
        "meta": {
            "cas_type": file_type,
            "statement_type": cas_type,
            "statement_period": {"from": _iso(_get(period, "from_", "from")), "to": _iso(_get(period, "to"))} if period is not None else {},
            "parser": f"casparser {casparser.__version__} (self-hosted)",
        },
        "investor": {
            "name": _str(_get(investor, "name")) if investor is not None else None,
            "pan": pans[0] if pans else None,
        },
        "summary": {"total_value": round(total, 2) if seen_value else None},
        "mutual_funds": mutual_funds,
        "demat_accounts": demat_accounts,
        "nps": nps,
        "insurance": {"life_insurance_policies": []},
        "warnings": [str(w) for w in _list(data, "parse_warnings")],
    }


def _check_token(given: str | None) -> None:
    expected = os.environ.get("CAS_SERVICE_TOKEN", "").strip()
    if not expected:
        # Refuse to run open: a parser that reads PAN-protected statements must not be public.
        raise HTTPException(status_code=503, detail="CAS_SERVICE_TOKEN is not set on the service.")
    if not given or not hmac.compare_digest(given.strip().encode(), expected.encode()):
        raise HTTPException(status_code=401, detail="Invalid service token.")


@app.get("/health")
def health() -> dict:
    return {"ok": True, "parser": f"casparser {casparser.__version__}"}


@app.post("/v4/smart/parse")
async def smart_parse(req: ParseRequest, x_api_key: str | None = Header(default=None)) -> dict:
    _check_token(x_api_key)
    try:
        pdf = base64.b64decode(req.pdf_file, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=400, detail="pdf_file is not valid base64.")
    if not pdf:
        raise HTTPException(status_code=400, detail="pdf_file is empty.")
    if len(pdf) > MAX_PDF_BYTES:
        raise HTTPException(status_code=400, detail="The PDF is larger than 10 MB.")
    if not pdf.startswith(b"%PDF"):
        raise HTTPException(status_code=400, detail="pdf_file is not a PDF.")

    try:
        data = await run_in_threadpool(casparser.read_cas_pdf, io.BytesIO(pdf), req.password or "", "dict")
    except IncorrectPasswordError:
        raise HTTPException(status_code=422, detail={"code": "WRONG_PASSWORD", "message": "The PDF password is wrong (it is usually the PAN in capitals)."})
    except CASParseError as e:
        raise HTTPException(status_code=422, detail={"code": "UNSUPPORTED", "message": f"Could not read this statement: {e}"})
    except ParserException as e:
        raise HTTPException(status_code=422, detail={"code": "UNSUPPORTED", "message": f"Could not read this statement: {e}"})
    except Exception as e:  # pdfium errors etc. - log the type only, never the content
        log.warning("cas parse failed: %s", type(e).__name__)
        raise HTTPException(status_code=422, detail={"code": "UNREADABLE", "message": "The PDF could not be opened as a CAS statement."})
    return to_smart_parse(data)
