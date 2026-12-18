"""Tests for the self-hosted CAS parser. No network, no real statements: real casparser models and
generated PDFs only. Run: .venv/Scripts/python -m pytest -q (from services/cas-parser)."""
import base64
import io
import sys
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pypdf import PdfWriter

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app as svc  # noqa: E402
from casparser.types import (  # noqa: E402
    CASData,
    DematAccount,
    DematOwner,
    Equity,
    Folio,
    InvestorInfo,
    MutualFund,
    Bond,
    NPSAccount,
    NPSScheme,
    NSDLCASData,
    Scheme,
    SchemeValuation,
    StatementPeriod,
)

TOKEN = "test-token"
INVESTOR = InvestorInfo(name="Test Investor", email="t@example.com", address="Chennai", mobile="9000000000")


def cams_data() -> CASData:
    return CASData(
        statement_period=StatementPeriod(**{"from": "01-Apr-2025", "to": "30-Nov-2026"}),
        investor_info=INVESTOR,
        cas_type="DETAILED",
        file_type="CAMS",
        parse_warnings=["scheme X: balance mismatch"],
        folios=[
            Folio(
                folio="1234567/89",
                amc="Example Mutual Fund",
                PAN="ABCDE1234F",
                schemes=[
                    Scheme(
                        scheme="Example Flexi Cap Fund - Direct Growth",
                        rta_code="EX01",
                        rta="CAMS",
                        type="EQUITY",
                        isin="INF000A01AB1",
                        amfi="100001",
                        open=Decimal("0"),
                        close=Decimal("150.5"),
                        close_calculated=Decimal("150.5"),
                        valuation=SchemeValuation(date="2026-11-30", nav=Decimal("100"), cost=Decimal("12000"), value=Decimal("15050")),
                        transactions=[],
                    )
                ],
            )
        ],
    )


def nsdl_data() -> NSDLCASData:
    return NSDLCASData(
        statement_period=StatementPeriod(**{"from": "01-Nov-2026", "to": "30-Nov-2026"}),
        investor_info=INVESTOR,
        file_type="NSDL",
        accounts=[
            DematAccount(
                name="Example Securities Ltd",
                type="NSDL",
                dp_id="IN300000",
                client_id="12345678",
                folios=1,
                balance=Decimal("0"),
                owners=[DematOwner(name="Test Investor", PAN="ABCDE1234F")],
                equities=[Equity(name="EXAMPLE LTD", isin="INE000A01011", num_shares=Decimal("10"), price=Decimal("2500"), value=Decimal("25000"), symbol="EXAMPLE")],
                mutual_funds=[MutualFund(name="Example Liquid Fund", isin="INF000A01XY9", balance=Decimal("5"), nav=Decimal("1000"), value=Decimal("5000"), total_cost=Decimal("4800"))],
                bonds=[Bond(name="EXAMPLE 8% 2030", isin="INE000A07012", num_bonds=Decimal("2"), value=Decimal("2000"), face_value=Decimal("1000"), coupon_rate=Decimal("8"))],
            )
        ],
        nps=NPSAccount(pran="XXXXXXXX9012", nps_sp="PROT", value=Decimal("100000"), schemes=[NPSScheme(scheme="SBI Pension Fund Scheme E", tier="I", asset_class="E", units=Decimal("2000"), nav=Decimal("50"), value=Decimal("100000"))]),
    )


def pdf_bytes(password: str | None = None) -> bytes:
    w = PdfWriter()
    w.add_blank_page(width=200, height=200)
    if password:
        w.encrypt(password)
    buf = io.BytesIO()
    w.write(buf)
    return buf.getvalue()


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setenv("CAS_SERVICE_TOKEN", TOKEN)
    return TestClient(svc.app)


def post(client, pdf: bytes | str, password="ABCDE1234F", token=TOKEN):
    body = {"pdf_file": pdf if isinstance(pdf, str) else base64.b64encode(pdf).decode(), "password": password}
    return client.post("/v4/smart/parse", json=body, headers={"x-api-key": token} if token else {})


# ---------- mapping ----------

def test_cams_maps_to_smart_parse_shape():
    r = svc.to_smart_parse(cams_data())
    assert r["meta"]["cas_type"] == "CAMS"
    assert r["meta"]["statement_type"] == "DETAILED"
    assert r["meta"]["statement_period"] == {"from": "2025-04-01", "to": "2026-11-30"}
    assert r["mutual_funds"][0]["schemes"][0]["valuation_date"] == "2026-11-30"
    assert r["investor"] == {"name": "Test Investor", "pan": "ABCDE1234F"}
    mf = r["mutual_funds"][0]
    assert mf["folio_number"] == "1234567/89" and mf["amc"] == "Example Mutual Fund" and mf["registrar"] == "CAMS"
    s = mf["schemes"][0]
    assert s["isin"] == "INF000A01AB1" and s["units"] == 150.5 and s["nav"] == 100 and s["value"] == 15050 and s["cost"] == 12000
    assert s["gain"] == {"absolute": 3050.0, "percentage": 25.42}
    assert r["summary"]["total_value"] == 15050
    assert r["warnings"] == ["scheme X: balance mismatch"]
    assert r["demat_accounts"] == [] and r["nps"] == []


def test_nsdl_maps_equity_bonds_demat_mf_and_nps():
    r = svc.to_smart_parse(nsdl_data())
    assert r["meta"]["cas_type"] == "NSDL"
    assert r["investor"]["pan"] == "ABCDE1234F"
    acc = r["demat_accounts"][0]
    assert acc["dp_id"] == "IN300000" and acc["client_id"] == "12345678" and acc["dp_name"] == "Example Securities Ltd"
    h = acc["holdings"]
    assert h["equities"][0] == {"name": "EXAMPLE LTD", "isin": "INE000A01011", "units": 10, "price": 2500, "value": 25000, "symbol": "EXAMPLE"}
    assert h["bonds"][0]["units"] == 2 and h["bonds"][0]["price"] == 1000 and h["bonds"][0]["coupon_rate"] == 8
    assert h["demat_mutual_funds"][0]["units"] == 5 and h["demat_mutual_funds"][0]["cost"] == 4800
    assert r["nps"][0]["pran"] == "XXXXXXXX9012" and r["nps"][0]["cra"] == "PROT" and r["nps"][0]["value"] == 100000
    assert r["nps"][0]["schemes"][0]["tier"] == "I"
    assert r["summary"]["total_value"] == 25000 + 2000 + 5000 + 100000


def test_dates_become_iso_and_unknown_formats_become_null():
    assert svc._iso("30-Nov-2026") == "2026-11-30"
    assert svc._iso("05-September-2026") == "2026-09-05"
    assert svc._iso("2026-11-30") == "2026-11-30"
    assert svc._iso("sometime") is None


def test_empty_statement_has_no_total():
    d = cams_data()
    d.folios = []
    assert svc.to_smart_parse(d)["summary"]["total_value"] is None


# ---------- HTTP ----------

def test_health(client):
    assert client.get("/health").json()["ok"] is True


def test_refuses_when_token_not_configured(monkeypatch):
    monkeypatch.delenv("CAS_SERVICE_TOKEN", raising=False)
    assert post(TestClient(svc.app), pdf_bytes()).status_code == 503


def test_rejects_missing_or_wrong_token(client):
    assert post(client, pdf_bytes(), token=None).status_code == 401
    assert post(client, pdf_bytes(), token="wrong").status_code == 401


def test_rejects_bad_input(client):
    assert post(client, "not base64 !!").status_code == 400
    assert post(client, "").status_code == 400
    assert post(client, b"hello, not a pdf").status_code == 400


def test_rejects_oversized_pdf(client, monkeypatch):
    monkeypatch.setattr(svc, "MAX_PDF_BYTES", 10)
    assert post(client, pdf_bytes()).status_code == 400


def test_wrong_password_is_422_wrong_password(client):
    res = post(client, pdf_bytes(password="RIGHT1234X"), password="WRONG1234Y")
    assert res.status_code == 422
    assert res.json()["detail"]["code"] == "WRONG_PASSWORD"


def test_non_cas_pdf_is_422_unsupported(client):
    # A real (password-protected) PDF that opens fine but is not a CAMS/KFin/NSDL/CDSL statement.
    res = post(client, pdf_bytes(password="ABCDE1234F"), password="ABCDE1234F")
    assert res.status_code == 422
    assert res.json()["detail"]["code"] == "UNSUPPORTED"


def test_success_path_returns_mapped_json(client, monkeypatch):
    seen = {}

    def fake_read(f, password, output):
        seen["bytes"] = f.read()
        seen["password"] = password
        return nsdl_data()

    monkeypatch.setattr(svc.casparser, "read_cas_pdf", fake_read)
    pdf = pdf_bytes()
    res = post(client, pdf)
    assert res.status_code == 200
    assert seen == {"bytes": pdf, "password": "ABCDE1234F"}
    assert res.json()["demat_accounts"][0]["holdings"]["equities"][0]["isin"] == "INE000A01011"


def test_unexpected_parser_crash_is_422_without_details(client, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("secret page text")

    monkeypatch.setattr(svc.casparser, "read_cas_pdf", boom)
    res = post(client, pdf_bytes())
    assert res.status_code == 422
    assert "secret" not in res.text


# ---------- contract with the app ----------

FIXTURE = Path(__file__).resolve().parents[3] / "fixtures" / "cas-selfhosted-sample.json"


def contract_payload() -> dict:
    return {"cams": svc.to_smart_parse(cams_data()), "nsdl": svc.to_smart_parse(nsdl_data())}


def test_app_fixture_matches_service_output():
    """tests/cas-parser.test.ts feeds this fixture to the app's parseCas. Regenerate with
    `python -c "import json,tests.test_app as t; print(json.dumps(t.contract_payload(), indent=2))"` if the shape changes."""
    import json

    assert json.loads(FIXTURE.read_text(encoding="utf-8")) == contract_payload()
