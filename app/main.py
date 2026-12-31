import os
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional
from urllib.parse import quote

from bson import ObjectId
from bson.errors import InvalidId
from fastapi import FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from gridfs import GridFS
from pydantic import BaseModel, Field, field_validator
from pymongo import DESCENDING, MongoClient, ReturnDocument
from pymongo.errors import PyMongoError

# ---------------------------------------------------------------------------
# Database setup
# ---------------------------------------------------------------------------
# Read the connection string from the environment, or fall back to local MongoDB.
MONGODB_URI = os.getenv("MONGODB_URI", "mongodb://localhost:27017")

# serverSelectionTimeoutMS: fail after 3 seconds (instead of 30) if MongoDB is down.
# tz_aware=True: datetimes read from MongoDB keep their UTC timezone info.
client = MongoClient(MONGODB_URI, serverSelectionTimeoutMS=3000, tz_aware=True)
db = client["crud_assignment"]
collection = db["records"]
fs = GridFS(db)                      # stores the PDF files
MAX_PDF_BYTES = 5 * 1024 * 1024      # 5 MB limit

STATIC_DIR = Path(__file__).parent / "static"


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Runs once at startup: check MongoDB is reachable, warn clearly if not."""
    try:
        client.admin.command("ping")  # cheap "are you there?" command
        print("OK: connected to MongoDB (database 'crud_assignment').")
    except PyMongoError:
        print("WARNING: cannot reach MongoDB. Is it running? "
              "Check MONGODB_URI. API calls will return 503 until it is available.")
    yield
    client.close()  # clean shutdown


app = FastAPI(title="CRUD Records API", version="1.0.0", lifespan=lifespan)


@app.exception_handler(PyMongoError)
async def mongo_error_handler(request: Request, exc: PyMongoError):
    """Any database error becomes a clear 503 message instead of a crash."""
    return JSONResponse(
        status_code=503,
        content={"detail": "Database unavailable. Make sure MongoDB is running "
                           "and MONGODB_URI is correct."},
    )


# ---------------------------------------------------------------------------
# Pydantic models (request validation)
# ---------------------------------------------------------------------------
class RecordIn(BaseModel):
    title: str = Field(..., max_length=100)
    description: Optional[str] = Field(default="", max_length=1000)
    category: Optional[str] = Field(default="", max_length=50)

    @field_validator("title")
    @classmethod
    def title_not_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Title must not be blank")
        return value

    @field_validator("description", "category")
    @classmethod
    def clean_optional(cls, value: Optional[str]) -> str:
        return (value or "").strip()  # None -> "", and trim spaces


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def parse_object_id(record_id: str) -> ObjectId:
    """Turn a string into an ObjectId, or raise a 400 error if it is malformed."""
    try:
        return ObjectId(record_id)
    except (InvalidId, TypeError):
        raise HTTPException(
            status_code=400,
            detail="Invalid record ID. It must be a 24-character hexadecimal string.",
        )


def serialize(doc: dict) -> dict:
    """MongoDB documents contain ObjectId/datetime, which JSON cannot hold directly."""
    return {
        "id": str(doc["_id"]),
        "title": doc.get("title", ""),
        "description": doc.get("description", ""),
        "category": doc.get("category", ""),
        "pdf_name": doc.get("pdf_name"),  # None if no PDF attached
        "created_at": doc["created_at"].isoformat() if doc.get("created_at") else None,
        "updated_at": doc["updated_at"].isoformat() if doc.get("updated_at") else None,
    }


def now() -> datetime:
    return datetime.now(timezone.utc)


# ---------------------------------------------------------------------------
# CRUD routes
# ---------------------------------------------------------------------------
@app.get("/api/records")
def list_records():
    """READ (all): newest first. An empty collection returns []."""
    docs = collection.find().sort("created_at", DESCENDING)
    return [serialize(d) for d in docs]


@app.get("/api/records/{record_id}")
def get_record(record_id: str):
    """READ (one)."""
    doc = collection.find_one({"_id": parse_object_id(record_id)})
    if doc is None:
        raise HTTPException(status_code=404, detail="Record not found.")
    return serialize(doc)


@app.post("/api/records", status_code=201)
def create_record(record: RecordIn):
    """CREATE: insert a new document with timestamps."""
    timestamp = now()
    doc = {**record.model_dump(), "created_at": timestamp, "updated_at": timestamp}
    result = collection.insert_one(doc)  # MongoDB generates the _id
    doc["_id"] = result.inserted_id
    return serialize(doc)


@app.put("/api/records/{record_id}")
def update_record(record_id: str, record: RecordIn):
    """UPDATE: replace the editable fields and refresh updated_at."""
    updated = collection.find_one_and_update(
        {"_id": parse_object_id(record_id)},
        {"$set": {**record.model_dump(), "updated_at": now()}},
        return_document=ReturnDocument.AFTER,  # give back the NEW version
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="Record not found.")
    return serialize(updated)


@app.delete("/api/records/{record_id}", status_code=204)
def delete_record(record_id: str):
    """DELETE: remove the record and its PDF. 404 if it did not exist."""
    doc = collection.find_one_and_delete({"_id": parse_object_id(record_id)})
    if doc is None:
        raise HTTPException(status_code=404, detail="Record not found.")
    if doc.get("pdf_id"):
        fs.delete(doc["pdf_id"])
    return Response(status_code=204)


# ---------------------------------------------------------------------------
# PDF routes
# ---------------------------------------------------------------------------
@app.post("/api/records/{record_id}/pdf")
def upload_pdf(record_id: str, file: UploadFile = File(...)):
    """Attach a PDF to a record (replaces any old one)."""
    oid = parse_object_id(record_id)
    data = file.file.read(MAX_PDF_BYTES + 1)  # 1 extra byte detects "too big"
    if len(data) > MAX_PDF_BYTES:
        raise HTTPException(status_code=413, detail="PDF must be 5 MB or smaller.")
    if not data.startswith(b"%PDF-"):         # every PDF starts with this
        raise HTTPException(status_code=400, detail="The file is not a PDF.")

    name = file.filename or "document.pdf"
    changes = {"pdf_id": fs.put(data, filename=name), "pdf_name": name, "updated_at": now()}
    old = collection.find_one_and_update({"_id": oid}, {"$set": changes})  # OLD doc
    if old is None:
        fs.delete(changes["pdf_id"])          # don't leave an orphan file
        raise HTTPException(status_code=404, detail="Record not found.")
    if old.get("pdf_id"):
        fs.delete(old["pdf_id"])
    return serialize({**old, **changes})


@app.get("/api/records/{record_id}/pdf")
def get_pdf(record_id: str):
    """Open the attached PDF in the browser."""
    doc = collection.find_one({"_id": parse_object_id(record_id)})
    if doc is None or not doc.get("pdf_id"):
        raise HTTPException(status_code=404, detail="PDF not found.")
    return Response(
        fs.get(doc["pdf_id"]).read(),
        media_type="application/pdf",
        headers={"Content-Disposition": f"inline; filename*=UTF-8''{quote(doc['pdf_name'])}"},
    )


# ---------------------------------------------------------------------------
# Frontend: serve the static files from the same origin (no CORS needed).
# This MUST come last so it doesn't shadow /api/* and /docs.
# ---------------------------------------------------------------------------
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
