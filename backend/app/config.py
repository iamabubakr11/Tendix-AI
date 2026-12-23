from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parents[1]

class Settings(BaseSettings):
    app_name: str = "Tendix AI API"
    database_url: str = f"sqlite:///{(BACKEND_DIR / 'data' / 'tendix_ai.db').as_posix()}"
    upload_dir: str = str(BACKEND_DIR / "data" / "uploads")
    max_upload_mb: int = 20
    session_days: int = 14
    active_window_seconds: int = 120
    registration_code: str = ""
    llm_api_key: str = ""
    llm_api_url: str = "https://api.openai.com/v1/responses"
    llm_model: str = "gpt-4.1-mini"
    cors_origins: str = "http://localhost:5173,http://127.0.0.1:5173"
    model_config = SettingsConfigDict(env_file=BACKEND_DIR / ".env", env_file_encoding="utf-8", extra="ignore")

    @property
    def allowed_origins(self) -> list[str]:
        return [x.strip() for x in self.cors_origins.split(",") if x.strip()]

settings = Settings()
