from io import BytesIO
from pathlib import Path

import fitz
from docx import Document
from openpyxl import load_workbook

SUPPORTED_EXTENSIONS = {".pdf", ".docx", ".xlsx", ".txt"}


def extract_text(filename: str, content: bytes) -> str:
    """Extract searchable text and table rows from supported office formats."""
    ext = Path(filename).suffix.lower()
    if ext not in SUPPORTED_EXTENSIONS:
        supported = ", ".join(sorted(SUPPORTED_EXTENSIONS))
        raise ValueError(f"Формат {ext or 'без расширения'} не поддерживается. Используйте: {supported}.")

    if ext == ".pdf":
        with fitz.open(stream=content, filetype="pdf") as pdf:
            parts = []
            for page_no, page in enumerate(pdf, start=1):
                page_text = page.get_text("text", sort=True).strip()
                if not page_text:
                    # Optional OCR for scanned pages. Requires the Tesseract
                    # executable installed on the host and pytesseract + Pillow.
                    try:
                        import pytesseract
                        from PIL import Image
                        pix = page.get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
                        image = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
                        page_text = pytesseract.image_to_string(image, lang="rus+eng").strip()
                    except (ImportError, OSError, RuntimeError):
                        page_text = ""
                if page_text:
                    parts.append(f"[Страница PDF {page_no}]\n{page_text}")
            return "\n\n".join(parts)

    if ext == ".docx":
        doc = Document(BytesIO(content))
        parts: list[str] = []
        for paragraph in doc.paragraphs:
            value = paragraph.text.strip()
            if value:
                parts.append(value)
        for table_no, table in enumerate(doc.tables, start=1):
            parts.append(f"[Таблица Word {table_no}]")
            for row_no, row in enumerate(table.rows, start=1):
                cells = [cell.text.strip().replace("\n", " / ") for cell in row.cells]
                if any(cells):
                    parts.append(f"{row_no} | " + " | ".join(cells))
        return "\n".join(parts)

    if ext == ".xlsx":
        workbook = load_workbook(BytesIO(content), data_only=True, read_only=True)
        parts: list[str] = []
        try:
            for sheet in workbook.worksheets:
                parts.append(f"[Лист Excel: {sheet.title}]")
                for row_no, row in enumerate(sheet.iter_rows(values_only=True), start=1):
                    # Preserve empty cells between values so column meaning is not lost.
                    values = ["" if value is None else str(value).strip() for value in row]
                    while values and not values[-1]:
                        values.pop()
                    if any(values):
                        parts.append(f"{row_no} | " + " | ".join(values))
        finally:
            workbook.close()
        return "\n".join(parts)

    return content.decode("utf-8-sig", errors="replace")
