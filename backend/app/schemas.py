from datetime import datetime
from pydantic import BaseModel, ConfigDict, Field
from typing import Any

class RegisterIn(BaseModel):
    username: str = Field(min_length=3, max_length=40, pattern=r"^[a-zA-Z0-9_.-]+$")
    full_name: str = Field(min_length=2, max_length=120)
    password: str = Field(min_length=8, max_length=128)
    registration_code: str = ""

class LoginIn(BaseModel):
    username: str = Field(min_length=1, max_length=40)
    password: str = Field(min_length=1, max_length=128)

class UserOut(BaseModel):
    id: int
    username: str
    full_name: str
    role: str = "tender_specialist"
    created_at: datetime

class AuthOut(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: UserOut

class TenderCreate(BaseModel):
    reference: str = ""
    title: str = Field(min_length=2, max_length=300)
    buyer: str = ""
    source: str = "Tenders.tj"
    source_url: str = ""
    deadline: str = ""
    status: str = "new"
    notes: str = ""

class TenderUpdate(BaseModel):
    reference: str | None = None
    title: str | None = None
    buyer: str | None = None
    deadline: str | None = None
    status: str | None = None
    notes: str | None = None

class DocumentOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    original_name: str
    content_type: str
    size_bytes: int
    created_at: datetime

class TenderOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    reference: str
    title: str
    buyer: str
    source: str
    source_url: str
    deadline: str
    status: str
    notes: str
    analysis_json: dict[str, Any] | None
    procurement_brief: str
    offer_json: dict[str, Any] | None
    created_at: datetime
    updated_at: datetime
    documents: list[DocumentOut] = []

class OfferLine(BaseModel):
    name: str = Field(min_length=1, max_length=300)
    quantity: float = Field(gt=0)
    unit: str = "шт."
    cost_price: float = Field(ge=0)

class OfferCalculateRequest(BaseModel):
    lines: list[OfferLine]
    markup_percent: float = Field(default=0, ge=0, le=1000)
    vat_percent: float = Field(default=0, ge=0, le=100)

class OfferSaveRequest(OfferCalculateRequest):
    buyer: str = ""
    tender_reference: str = ""
    notes: str = ""

class ProcurementRequest(BaseModel):
    comments: str = ""
