import os
import shutil
from pathlib import Path

TEST_ROOT = Path(__file__).resolve().parent / ".test_runtime"
TEST_ROOT.mkdir(exist_ok=True)
os.environ["DATABASE_URL"] = f"sqlite:///{(TEST_ROOT / 'test.db').as_posix()}"
os.environ["UPLOAD_DIR"] = str(TEST_ROOT / "uploads")
os.environ["LLM_API_KEY"] = ""

from fastapi.testclient import TestClient
from sqlalchemy import delete
from app.main import app
from app.database import Base, engine, SessionLocal
from app.models import UserSession, TenderDocument, Tender, User
from app.main import _LOGIN_ATTEMPTS

client = TestClient(app)


def reset_db():
    _LOGIN_ATTEMPTS.clear()
    with SessionLocal() as db:
        db.execute(delete(UserSession))
        db.execute(delete(TenderDocument))
        db.execute(delete(Tender))
        db.execute(delete(User))
        db.commit()
    shutil.rmtree(TEST_ROOT / "uploads", ignore_errors=True)
    (TEST_ROOT / "uploads").mkdir(parents=True, exist_ok=True)


def auth_token(username="employee01"):
    response = client.post("/api/auth/register", json={
        "username": username, "full_name": "Тестовый Сотрудник", "password": "StrongPass123"
    })
    assert response.status_code == 201, response.text
    return response.json()["access_token"]


def headers(token):
    return {"Authorization": f"Bearer {token}"}


def setup_function():
    reset_db()


def test_health_is_public_and_local_mode_is_reported():
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"
    assert response.json()["ai_mode"] == "local_extraction"


def test_setup_status_and_registration_login():
    assert client.get("/api/auth/setup-status").json()["has_users"] is False
    response = client.post("/api/auth/register", json={
        "username": "abubakr", "full_name": "Абубакр Намозов", "password": "StrongPass123"
    })
    assert response.status_code == 201
    token = response.json()["access_token"]
    me = client.get("/api/auth/me", headers=headers(token))
    assert me.status_code == 200
    assert me.json()["username"] == "abubakr"
    assert client.get("/api/auth/setup-status").json()["has_users"] is True
    login = client.post("/api/auth/login", json={"username": "abubakr", "password": "StrongPass123"})
    assert login.status_code == 200


def test_api_requires_authentication():
    response = client.get("/api/tenders")
    assert response.status_code == 401


def test_create_tender_and_change_status():
    token = auth_token()
    created = client.post("/api/tenders", headers=headers(token), json={
        "title": "Поставка офисной мебели", "reference": "T-100", "buyer": "Тестовый заказчик"
    })
    assert created.status_code == 201
    tender_id = created.json()["id"]
    changed = client.patch(f"/api/tenders/{tender_id}", headers=headers(token), json={"status": "submitted"})
    assert changed.status_code == 200
    assert changed.json()["status"] == "submitted"


def test_active_users_counts_distinct_employees():
    token1 = auth_token("employee01")
    token2 = auth_token("employee02")
    client.post("/api/auth/heartbeat", headers=headers(token1))
    client.post("/api/auth/heartbeat", headers=headers(token2))
    active = client.get("/api/users/active", headers=headers(token1))
    assert active.status_code == 200
    assert active.json()["count"] == 2


def test_upload_then_delete_tender_removes_physical_file():
    token = auth_token()
    created = client.post("/api/tenders", headers=headers(token), json={"title": "Тест удаления файлов"}).json()
    uploaded = client.post(
        f"/api/tenders/{created['id']}/documents", headers=headers(token),
        files={"file": ("requirements.txt", b"Product: Office chair\nQuantity: 10 pcs", "text/plain")},
    )
    assert uploaded.status_code == 200
    stored_files = list((TEST_ROOT / "uploads").glob("*"))
    assert len(stored_files) == 1 and stored_files[0].exists()
    deleted = client.delete(f"/api/tenders/{created['id']}", headers=headers(token))
    assert deleted.status_code == 200
    assert list((TEST_ROOT / "uploads").glob("*")) == []
    assert client.get(f"/api/tenders/{created['id']}", headers=headers(token)).status_code == 404


def test_offer_calculation_and_excel_export():
    token = auth_token()
    created = client.post("/api/tenders", headers=headers(token), json={"title": "Тендер для КП", "reference": "CP-1"}).json()
    result = client.post(f"/api/tenders/{created['id']}/offer", headers=headers(token), json={
        "lines": [{"name": "Стол офисный", "quantity": 2, "unit": "шт.", "cost_price": 100}],
        "markup_percent": 20, "vat_percent": 0, "buyer": "Тест"
    })
    assert result.status_code == 200
    assert result.json()["subtotal"] == 240.0
    exported = client.get(f"/api/tenders/{created['id']}/offer.xlsx", headers=headers(token))
    assert exported.status_code == 200
    assert exported.headers["content-type"].startswith("application/vnd.openxmlformats-officedocument")
    assert exported.content[:2] == b"PK"


def test_duplicate_registration_and_bad_password_are_rejected():
    auth_token("employee01")
    duplicate = client.post("/api/auth/register", json={
        "username": "employee01", "full_name": "Другой", "password": "StrongPass123"
    })
    assert duplicate.status_code == 409
    bad_login = client.post("/api/auth/login", json={"username": "employee01", "password": "wrong-pass"})
    assert bad_login.status_code == 401



def test_first_account_is_admin_and_next_account_is_employee():
    first = client.post("/api/auth/register", json={
        "username": "admin01", "full_name": "Администратор", "password": "StrongPass123"
    })
    second = client.post("/api/auth/register", json={
        "username": "employee02", "full_name": "Сотрудник", "password": "StrongPass123"
    })
    assert first.status_code == 201 and first.json()["user"]["role"] == "admin"
    assert second.status_code == 201 and second.json()["user"]["role"] == "tender_specialist"


def test_upload_rejects_fake_pdf_with_txt_content():
    token = auth_token()
    created = client.post("/api/tenders", headers=headers(token), json={"title": "Проверка формата"}).json()
    response = client.post(
        f"/api/tenders/{created['id']}/documents", headers=headers(token),
        files={"file": ("fake.pdf", b"this is not a PDF", "application/pdf")},
    )
    assert response.status_code == 415


def test_login_rate_limit_returns_429_after_ten_attempts():
    for _ in range(10):
        response = client.post("/api/auth/login", json={"username": "missing", "password": "wrong"})
        assert response.status_code == 401
    limited = client.post("/api/auth/login", json={"username": "missing", "password": "wrong"})
    assert limited.status_code == 429


def test_local_analysis_is_vendor_neutral_for_non_osce_tender():
    from app.services.ai_analyzer import _fallback_analysis
    result = _fallback_analysis("""Заказчик: Муниципальное предприятие Душанбе
Срок подачи заявок: 25.12.2026 15:00
[Таблица Word 1]
1 | Офисное кресло | Эргономичное кресло с регулировкой высоты | 12 | шт.
2 | Письменный стол | Размер 120x60 см, металлический каркас | 5 | шт.
Условия оплаты: банковский перевод после поставки
Техническое предложение
Ценовое предложение""")
    assert result["buyer"] == "Муниципальное предприятие Душанбе"
    assert "25.12.2026" in result["deadline"]
    assert len(result["requirements"]) == 2
    assert "Офисное кресло" in result["requirements"][0]["item"]
    assert "OSCE" not in result["summary"]
    assert not any("OSCE" in x for x in result["participation_conditions"] + result["documents_checklist"] + result["questions_for_procurement"])
    assert not any("настенных часов" in x.casefold() for x in result["questions_for_procurement"])


def test_local_analysis_does_not_inject_osce_requirements_into_generic_text():
    from app.services.ai_analyzer import _fallback_analysis
    result = _fallback_analysis("""Buyer: City School Department
Purchase: Classroom desks
Quantity: 40 pcs
Delivery terms: DDP school warehouse""")
    joined = " ".join([result["summary"], *result["participation_conditions"], *result["documents_checklist"], *result["questions_for_procurement"]])
    assert "OSCE" not in joined
    assert "Dushanbe" not in joined
    assert "20 календарных дней" not in joined
    assert "DAP" not in joined
