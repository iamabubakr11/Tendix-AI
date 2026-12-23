from __future__ import annotations

from datetime import datetime, timezone, timedelta
from pathlib import Path
from decimal import Decimal, ROUND_HALF_UP
from io import BytesIO
from uuid import uuid4
import hashlib
import hmac
import secrets
import re
from collections import defaultdict, deque
from time import monotonic

from fastapi import FastAPI, Depends, File, HTTPException, UploadFile, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse, JSONResponse, FileResponse
from sqlalchemy.orm import Session, selectinload
from sqlalchemy import select, func
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side

from .config import settings
from .database import Base, engine, get_db, SessionLocal
from .models import Tender, TenderDocument, User, UserSession
from .schemas import RegisterIn, LoginIn, AuthOut, UserOut, TenderCreate, TenderUpdate, TenderOut, OfferCalculateRequest, OfferSaveRequest, ProcurementRequest
from .services.document_parser import extract_text, SUPPORTED_EXTENSIONS
from .services.ai_analyzer import analyze_tender, test_llm_connection

Path(settings.upload_dir).mkdir(parents=True, exist_ok=True)
Base.metadata.create_all(bind=engine)
# Lightweight forward migration for existing SQLite installations.
if settings.database_url.startswith("sqlite"):
    from sqlalchemy import inspect, text as sql_text
    if "users" in inspect(engine).get_table_names():
        columns = {column["name"] for column in inspect(engine).get_columns("users")}
        if "role" not in columns:
            with engine.begin() as connection:
                connection.execute(sql_text("ALTER TABLE users ADD COLUMN role VARCHAR(40) NOT NULL DEFAULT 'tender_specialist'"))

app = FastAPI(
    title="Tendix AI API",
    version="3.0.0",
    description="Tendix AI — multi-user prototype for tender document analysis and commercial proposal preparation.",
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)

VALID_STATUSES = {
    "new", "analyzing", "needs_procurement", "quotation",
    "preparing", "submitted", "won", "lost",
}
STATUS_LABELS = {
    "new": "Новый", "analyzing": "Анализируется", "needs_procurement": "На проверке закупок",
    "quotation": "Коммерческое предложение", "preparing": "Подготовка заявки",
    "submitted": "Подана", "won": "Выигран", "lost": "Не выигран",
}
PBKDF2_ROUNDS = 310_000
_LOGIN_ATTEMPTS: dict[str, deque[float]] = defaultdict(deque)
LOGIN_WINDOW_SECONDS = 300
LOGIN_MAX_ATTEMPTS = 10

def enforce_login_rate_limit(request: Request) -> None:
    ip = request.client.host if request.client else "unknown"
    attempts = _LOGIN_ATTEMPTS[ip]
    now = monotonic()
    while attempts and now - attempts[0] > LOGIN_WINDOW_SECONDS:
        attempts.popleft()
    if len(attempts) >= LOGIN_MAX_ATTEMPTS:
        raise HTTPException(status_code=429, detail="Слишком много попыток входа. Подождите 5 минут.")
    attempts.append(now)
PUBLIC_PATHS = {"/api/health", "/api/auth/register", "/api/auth/login", "/api/auth/setup-status"}


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def naive_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=None) if value.tzinfo else value


def hash_password(password: str, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ROUNDS)
    return f"pbkdf2_sha256${PBKDF2_ROUNDS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, encoded: str) -> bool:
    try:
        algorithm, rounds, salt_hex, digest_hex = encoded.split("$", 3)
        if algorithm != "pbkdf2_sha256":
            return False
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), int(rounds)).hex()
        return hmac.compare_digest(actual, digest_hex)
    except (ValueError, TypeError):
        return False


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def create_session(db: Session, user: User) -> str:
    token = secrets.token_urlsafe(40)
    now = utcnow()
    session = UserSession(
        user_id=user.id,
        token_hash=token_digest(token),
        created_at=now,
        last_seen=now,
        expires_at=now + timedelta(days=settings.session_days),
    )
    db.add(session)
    db.commit()
    return token


def user_public(user: User) -> dict:
    return {"id": user.id, "username": user.username, "full_name": user.full_name, "role": user.role, "created_at": user.created_at}


@app.middleware("http")
async def session_authentication(request: Request, call_next):
    path = request.url.path
    if not path.startswith("/api/") or path in PUBLIC_PATHS:
        return await call_next(request)
    auth = request.headers.get("Authorization", "")
    if not auth.lower().startswith("bearer "):
        return JSONResponse({"detail": "Требуется вход в Tendix AI"}, status_code=401)
    raw_token = auth.split(" ", 1)[1].strip()
    db = SessionLocal()
    try:
        session = db.scalar(select(UserSession).where(UserSession.token_hash == token_digest(raw_token)))
        now = naive_utc(utcnow())
        if not session or naive_utc(session.expires_at) <= now:
            if session:
                db.delete(session)
                db.commit()
            return JSONResponse({"detail": "Сессия истекла. Войдите снова."}, status_code=401)
        user = db.get(User, session.user_id)
        if not user or not user.is_active:
            return JSONResponse({"detail": "Пользователь не найден или отключён"}, status_code=401)
        request.state.user_id = user.id
        request.state.username = user.username
        request.state.full_name = user.full_name
        request.state.session_id = session.id
        response = await call_next(request)
        return response
    finally:
        db.close()


def get_tender_or_404(db: Session, tender_id: int) -> Tender:
    tender = db.scalar(select(Tender).options(selectinload(Tender.documents)).where(Tender.id == tender_id))
    if not tender:
        raise HTTPException(status_code=404, detail="Тендер не найден")
    return tender


def calculate_offer(payload: OfferCalculateRequest) -> dict:
    money = Decimal("0.01")
    markup = Decimal(str(payload.markup_percent))
    vat_rate = Decimal(str(payload.vat_percent))
    result_lines = []
    cost_total = Decimal("0.00")
    sale_total = Decimal("0.00")
    for line in payload.lines:
        quantity = Decimal(str(line.quantity))
        cost_price = Decimal(str(line.cost_price))
        cost = (quantity * cost_price).quantize(money, rounding=ROUND_HALF_UP)
        unit_sale = (cost_price * (Decimal("1") + markup / Decimal("100"))).quantize(money, rounding=ROUND_HALF_UP)
        sale = (quantity * unit_sale).quantize(money, rounding=ROUND_HALF_UP)
        cost_total += cost
        sale_total += sale
        result_lines.append({
            "name": line.name, "quantity": float(quantity), "unit": line.unit,
            "cost_price": float(cost_price.quantize(money, rounding=ROUND_HALF_UP)),
            "unit_price": float(unit_sale), "cost_total": float(cost), "line_total": float(sale),
        })
    vat = (sale_total * vat_rate / Decimal("100")).quantize(money, rounding=ROUND_HALF_UP)
    return {
        "lines": result_lines, "markup_percent": float(markup), "vat_percent": float(vat_rate),
        "cost_total": float(cost_total), "subtotal": float(sale_total), "vat_amount": float(vat),
        "grand_total": float(sale_total + vat), "gross_profit_estimate": float(sale_total - cost_total), "currency": "TJS",
    }


def safe_remove_upload(stored_name: str) -> None:
    candidate = (Path(settings.upload_dir) / Path(stored_name).name).resolve()
    root = Path(settings.upload_dir).resolve()
    if candidate.parent == root:
        candidate.unlink(missing_ok=True)


@app.get("/api/health")
def health():
    return {
        "status": "ok", "app": settings.app_name,
        "llm_enabled": bool(settings.llm_api_key),
        "llm_model": settings.llm_model if settings.llm_api_key else None,
        "llm_endpoint": settings.llm_api_url if settings.llm_api_key else None,
        "ai_mode": "connected" if settings.llm_api_key else "local_extraction",
        "supported_formats": sorted(SUPPORTED_EXTENSIONS),
    }


@app.get("/api/auth/setup-status")
def setup_status(db: Session = Depends(get_db)):
    return {"has_users": bool(db.scalar(select(func.count(User.id))) or 0)}


@app.post("/api/auth/register", response_model=AuthOut, status_code=201)
def register(payload: RegisterIn, db: Session = Depends(get_db)):
    username = payload.username.strip().lower()
    full_name = " ".join(payload.full_name.split())
    if settings.registration_code and not hmac.compare_digest(payload.registration_code, settings.registration_code):
        raise HTTPException(status_code=403, detail="Неверный код приглашения")
    if db.scalar(select(User.id).where(func.lower(User.username) == username)):
        raise HTTPException(status_code=409, detail="Такое имя пользователя уже занято")
    first_user = (db.scalar(select(func.count(User.id))) or 0) == 0
    user = User(username=username, full_name=full_name, password_hash=hash_password(payload.password), role="admin" if first_user else "tender_specialist")
    db.add(user)
    try:
        db.commit()
    except Exception:
        db.rollback()
        raise HTTPException(status_code=409, detail="Не удалось создать пользователя. Возможно, имя уже занято.")
    db.refresh(user)
    token = create_session(db, user)
    return {"access_token": token, "token_type": "bearer", "user": user_public(user)}


@app.post("/api/auth/login", response_model=AuthOut)
def login(payload: LoginIn, request: Request, db: Session = Depends(get_db)):
    enforce_login_rate_limit(request)
    username = payload.username.strip().lower()
    user = db.scalar(select(User).where(func.lower(User.username) == username))
    if not user or not user.is_active or not verify_password(payload.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Неверное имя пользователя или пароль")
    token = create_session(db, user)
    return {"access_token": token, "token_type": "bearer", "user": user_public(user)}


@app.get("/api/auth/me")
def auth_me(request: Request, db: Session = Depends(get_db)):
    user = db.get(User, request.state.user_id)
    if not user:
        raise HTTPException(status_code=401, detail="Пользователь не найден")
    return user_public(user)


@app.post("/api/auth/heartbeat")
def heartbeat(request: Request, db: Session = Depends(get_db)):
    session = db.get(UserSession, request.state.session_id)
    if session:
        session.last_seen = utcnow()
        db.commit()
    return {"ok": True, "last_seen": utcnow()}


@app.post("/api/auth/logout")
def logout(request: Request, db: Session = Depends(get_db)):
    session = db.get(UserSession, request.state.session_id)
    if session:
        db.delete(session)
        db.commit()
    return {"ok": True}


@app.get("/api/users/active")
def active_users(db: Session = Depends(get_db)):
    now = naive_utc(utcnow())
    since = now - timedelta(seconds=settings.active_window_seconds)
    rows = db.execute(
        select(User.id, User.full_name, User.username)
        .join(UserSession, UserSession.user_id == User.id)
        .where(User.is_active.is_(True), UserSession.last_seen >= since, UserSession.expires_at > now)
        .order_by(User.full_name)
    ).all()
    distinct = {row.id: {"id": row.id, "full_name": row.full_name, "username": row.username} for row in rows}
    return {"count": len(distinct), "users": list(distinct.values()), "window_seconds": settings.active_window_seconds}


@app.get("/api/ai/test")
async def ai_test():
    try:
        return await test_llm_connection()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Не удалось проверить подключение к ИИ: {exc}") from exc


@app.get("/api/dashboard/stats")
def dashboard_stats(db: Session = Depends(get_db)):
    by_status = {key: (db.scalar(select(func.count(Tender.id)).where(Tender.status == key)) or 0) for key in VALID_STATUSES}
    return {
        "total": sum(by_status.values()),
        "active": sum(by_status[s] for s in ["new", "analyzing", "needs_procurement", "quotation", "preparing"]),
        "submitted": by_status["submitted"], "won": by_status["won"], "lost": by_status["lost"],
        "needs_attention": by_status["needs_procurement"] + by_status["preparing"],
        "by_status": by_status,
    }


@app.get("/api/tenders", response_model=list[TenderOut])
def list_tenders(search: str = "", status: str = "", db: Session = Depends(get_db)):
    stmt = select(Tender).options(selectinload(Tender.documents)).order_by(Tender.updated_at.desc())
    if search:
        pattern = f"%{search}%"
        stmt = stmt.where((Tender.title.ilike(pattern)) | (Tender.reference.ilike(pattern)) | (Tender.buyer.ilike(pattern)))
    if status:
        stmt = stmt.where(Tender.status == status)
    return list(db.scalars(stmt).all())


@app.post("/api/tenders", response_model=TenderOut, status_code=201)
def create_tender(payload: TenderCreate, request: Request, db: Session = Depends(get_db)):
    if payload.status not in VALID_STATUSES:
        raise HTTPException(status_code=400, detail="Недопустимый статус тендера")
    tender = Tender(**payload.model_dump(), created_by_id=request.state.user_id)
    db.add(tender)
    db.commit()
    db.refresh(tender)
    return get_tender_or_404(db, tender.id)


@app.get("/api/tenders/{tender_id}", response_model=TenderOut)
def get_tender(tender_id: int, db: Session = Depends(get_db)):
    return get_tender_or_404(db, tender_id)


@app.patch("/api/tenders/{tender_id}", response_model=TenderOut)
def update_tender(tender_id: int, payload: TenderUpdate, db: Session = Depends(get_db)):
    tender = get_tender_or_404(db, tender_id)
    updates = payload.model_dump(exclude_unset=True)
    if "status" in updates and updates["status"] not in VALID_STATUSES:
        raise HTTPException(status_code=400, detail="Недопустимый статус тендера")
    for key, value in updates.items():
        setattr(tender, key, value)
    tender.updated_at = utcnow()
    db.commit()
    return get_tender_or_404(db, tender_id)


@app.delete("/api/tenders/{tender_id}")
def delete_tender(tender_id: int, db: Session = Depends(get_db)):
    tender = get_tender_or_404(db, tender_id)
    for document in tender.documents:
        safe_remove_upload(document.stored_name)
    db.delete(tender)
    db.commit()
    return {"ok": True, "deleted_tender_id": tender_id, "deleted_documents": len(tender.documents)}


@app.post("/api/tenders/{tender_id}/documents")
def upload_document(tender_id: int, file: UploadFile = File(...), db: Session = Depends(get_db)):
    tender = get_tender_or_404(db, tender_id)
    filename = Path(file.filename or "document").name
    ext = Path(filename).suffix.lower()
    if ext not in SUPPORTED_EXTENSIONS:
        raise HTTPException(status_code=415, detail=f"Поддерживаются форматы: {', '.join(sorted(SUPPORTED_EXTENSIONS))}")
    content = file.file.read(settings.max_upload_mb * 1024 * 1024 + 1)
    max_bytes = settings.max_upload_mb * 1024 * 1024
    if not content:
        raise HTTPException(status_code=400, detail="Файл пустой")
    if len(content) > max_bytes:
        raise HTTPException(status_code=413, detail=f"Файл превышает лимит {settings.max_upload_mb} МБ")
    signatures = {".pdf": content.startswith(b"%PDF-"), ".docx": content.startswith(b"PK\x03\x04"), ".xlsx": content.startswith(b"PK\x03\x04"), ".txt": True}
    if not signatures.get(ext, False):
        raise HTTPException(status_code=415, detail="Содержимое файла не соответствует заявленному формату")
    stored = f"{uuid4().hex}{ext}"
    destination = Path(settings.upload_dir) / stored
    destination.write_bytes(content)
    try:
        extracted = extract_text(filename, content)
    except Exception as exc:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=422, detail=f"Не удалось обработать документ: {exc}") from exc
    doc = TenderDocument(
        tender_id=tender_id, original_name=filename[:300], stored_name=stored,
        content_type=file.content_type or "application/octet-stream", size_bytes=len(content), extracted_text=extracted,
    )
    db.add(doc)
    tender.extracted_text = (tender.extracted_text + "\n\n" + f"[Документ: {filename}]\n" + extracted).strip()[-200000:]
    tender.updated_at = utcnow()
    db.commit()
    db.refresh(doc)
    return {
        "id": doc.id, "filename": doc.original_name, "size_bytes": doc.size_bytes,
        "characters_extracted": len(extracted), "text_preview": extracted[:500],
        "warning": "Возможен неполный текст сканированного PDF: требуется OCR или ручная проверка." if len(extracted.strip()) < 80 else None,
    }


@app.delete("/api/tenders/{tender_id}/documents/{document_id}")
def delete_document(tender_id: int, document_id: int, db: Session = Depends(get_db)):
    tender = get_tender_or_404(db, tender_id)
    doc = db.scalar(select(TenderDocument).where(TenderDocument.id == document_id, TenderDocument.tender_id == tender_id))
    if not doc:
        raise HTTPException(status_code=404, detail="Документ не найден")
    safe_remove_upload(doc.stored_name)
    db.delete(doc)
    db.flush()
    docs = list(db.scalars(select(TenderDocument).where(TenderDocument.tender_id == tender_id)).all())
    tender.extracted_text = "\n\n".join(f"[Документ: {d.original_name}]\n{d.extracted_text}" for d in docs)[-200000:]
    tender.analysis_json = None
    tender.updated_at = utcnow()
    db.commit()
    return {"ok": True}


@app.post("/api/tenders/{tender_id}/analyze")
async def run_analysis(tender_id: int, db: Session = Depends(get_db)):
    tender = get_tender_or_404(db, tender_id)
    if not tender.extracted_text.strip():
        raise HTTPException(status_code=400, detail="Сначала загрузите хотя бы один документ")
    tender.status = "analyzing"
    db.commit()
    try:
        analysis = await analyze_tender(tender.extracted_text)
        tender.analysis_json = analysis
        tender.status = "needs_procurement"
        tender.updated_at = utcnow()
        db.commit()
        return analysis
    except Exception as exc:
        tender.status = "new"
        db.commit()
        raise HTTPException(status_code=502, detail=f"Ошибка анализа: {exc}") from exc


@app.post("/api/tenders/{tender_id}/procurement-task")
def create_procurement_task(tender_id: int, payload: ProcurementRequest, db: Session = Depends(get_db)):
    tender = get_tender_or_404(db, tender_id)
    analysis = tender.analysis_json or {}
    requirements = analysis.get("requirements", [])
    rows = [
        f"{i}. {item.get('item', 'Позиция без названия')} | Количество: {item.get('quantity') or 'уточнить'} {item.get('unit') or ''} | Характеристики: {'; '.join(item.get('specifications') or []) or 'см. исходную спецификацию'}"
        for i, item in enumerate(requirements, start=1)
    ]
    brief = [
        "ЗАДАНИЕ ОТДЕЛУ ЗАКУПОК", f"Тендер: {tender.title}", f"Номер: {tender.reference or 'не указан'}",
        f"Заказчик: {tender.buyer or analysis.get('buyer') or 'уточнить'}",
        f"Срок подачи: {tender.deadline or analysis.get('deadline') or 'проверить в оригинале'}", "",
        "ПОЗИЦИИ И ТРЕБОВАНИЯ:", *(rows or ["Позиции не извлечены. Проверьте оригиналы и добавьте их вручную."]), "",
        "ПРОСЬБА ПОДТВЕРДИТЬ ПО КАЖДОЙ ПОЗИЦИИ:",
        "- наличие или возможность поставки;", "- точную марку/модель и технические характеристики;",
        "- закупочную цену и валюту;", "- срок поставки и гарантию;", "- фото/каталоги/сертификаты, если требуются.",
    ]
    if payload.comments.strip():
        brief.extend(["", "КОММЕНТАРИЙ:", payload.comments.strip()])
    tender.procurement_brief = "\n".join(brief)
    tender.status = "needs_procurement"
    tender.updated_at = utcnow()
    db.commit()
    return {"procurement_brief": tender.procurement_brief}


@app.post("/api/offers/calculate")
def offer_calculate(payload: OfferCalculateRequest):
    if not payload.lines:
        raise HTTPException(status_code=400, detail="Добавьте хотя бы одну позицию")
    return calculate_offer(payload)


@app.post("/api/tenders/{tender_id}/offer")
def save_offer(tender_id: int, payload: OfferSaveRequest, db: Session = Depends(get_db)):
    tender = get_tender_or_404(db, tender_id)
    if not payload.lines:
        raise HTTPException(status_code=400, detail="Добавьте хотя бы одну позицию")
    result = calculate_offer(payload)
    result.update({"buyer": payload.buyer, "tender_reference": payload.tender_reference or tender.reference, "notes": payload.notes})
    tender.offer_json = result
    tender.status = "quotation"
    tender.updated_at = utcnow()
    db.commit()
    return result


@app.get("/api/tenders/{tender_id}/offer.xlsx")
def export_offer_xlsx(tender_id: int, db: Session = Depends(get_db)):
    tender = get_tender_or_404(db, tender_id)
    offer = tender.offer_json
    if not offer:
        raise HTTPException(status_code=404, detail="Для этого тендера ещё не сохранено КП")
    wb = Workbook()
    ws = wb.active
    ws.title = "Коммерческое предложение"
    ws.append(["КОММЕРЧЕСКОЕ ПРЕДЛОЖЕНИЕ"])
    ws.append(["Тендер", tender.title])
    ws.append(["Номер", offer.get("tender_reference", tender.reference)])
    ws.append(["Заказчик", offer.get("buyer", tender.buyer)])
    ws.append(["Дата формирования", utcnow().strftime("%d.%m.%Y")])
    ws.append([])
    ws.append(["№", "Наименование", "Количество", "Ед. изм.", "Закупочная цена (TJS)", "Цена за ед. (TJS)", "Итого (TJS)"])
    for idx, line in enumerate(offer.get("lines", []), start=1):
        ws.append([idx, line["name"], line["quantity"], line["unit"], line["cost_price"], line["unit_price"], line["line_total"]])
    ws.append([])
    ws.append(["Себестоимость", offer["cost_total"]])
    ws.append(["Наценка, %", offer["markup_percent"]])
    ws.append(["Итого без НДС", offer["subtotal"]])
    ws.append(["НДС, %", offer["vat_percent"]])
    ws.append(["НДС", offer["vat_amount"]])
    ws.append(["ОБЩАЯ СУММА", offer["grand_total"]])
    ws.freeze_panes = "A7"
    ws.column_dimensions["A"].width = 8
    ws.column_dimensions["B"].width = 54
    for col in "CDEFG":
        ws.column_dimensions[col].width = 22
    header_fill = PatternFill("solid", fgColor="F5D90A")
    for cell in ws[7]:
        cell.font = Font(bold=True, color="111111")
        cell.fill = header_fill
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    ws[1][0].font = Font(size=16, bold=True, color="111111")
    for row in ws.iter_rows(min_row=8, min_col=5, max_col=7):
        for cell in row:
            if isinstance(cell.value, (int, float)):
                cell.number_format = '#,##0.00'
    for row in ws.iter_rows():
        for cell in row:
            cell.alignment = Alignment(vertical="center", wrap_text=True)
    buffer = BytesIO()
    wb.save(buffer)
    buffer.seek(0)
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "_", tender.reference or str(tender.id))
    return StreamingResponse(buffer, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             headers={"Content-Disposition": f'attachment; filename="tendix_offer_{safe_id}.xlsx"'})


@app.get("/api/tenders/{tender_id}/procurement-task")
def get_procurement_task(tender_id: int, db: Session = Depends(get_db)):
    tender = get_tender_or_404(db, tender_id)
    return {"procurement_brief": tender.procurement_brief}
