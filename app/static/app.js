"use strict";

const API_URL = "/api/records";

// ---- Grab page elements once ---------------------------------------------
const $ = (id) => document.getElementById(id);
const statusBox = $("status");
const loadingMsg = $("loading");
const emptyMsg = $("empty");
const recordsBox = $("records");
const countEl = $("count");

const createForm = $("create-form");
const createBtn = $("create-btn");

const editDialog = $("edit-dialog");
const editForm = $("edit-form");
const editError = $("edit-error");
const editSave = $("edit-save");

let records = [];        // latest records from the server
let busy = false;        // true while a request is running (blocks duplicates)
let statusTimer = null;

// ---- Small helpers ---------------------------------------------------------
function showStatus(message, type) {
  statusBox.textContent = message;
  statusBox.className = "status " + type;
  statusBox.hidden = false;
  clearTimeout(statusTimer);
  if (type === "success") {
    statusTimer = setTimeout(() => { statusBox.hidden = true; }, 4000);
  }
}

// Turn FastAPI error bodies into readable text.
function errorText(body, fallback) {
  if (!body || !body.detail) return fallback;
  if (typeof body.detail === "string") return body.detail;
  if (Array.isArray(body.detail)) {  // 422 validation errors
    return body.detail
      .map((e) => {
        const field = e.loc && e.loc.length ? e.loc[e.loc.length - 1] : "input";
        const msg = String(e.msg || "Invalid value").replace(/^Value error, /, "");
        return field + ": " + msg;
      })
      .join("; ");
  }
  return fallback;
}

// Wrapper around fetch that throws Error(message) for any failure.
async function request(url, options) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (err) {
    throw new Error("Cannot reach the server. Is the app running?");
  }
  if (response.status === 204) return null;  // DELETE success: no body
  let body = null;
  try { body = await response.json(); } catch (err) { /* no JSON body */ }
  if (!response.ok) {
    throw new Error(errorText(body, "Request failed (" + response.status + ")."));
  }
  return body;
}

function jsonOptions(method, data) {
  return {
    method: method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  };
}

function pdfUrl(id) {
  return API_URL + "/" + encodeURIComponent(id) + "/pdf";
}

// Send a PDF as multipart form data (the browser sets the header itself)
async function uploadPdf(id, file) {
  const form = new FormData();
  form.append("file", file);   // "file" must match the FastAPI parameter name
  await request(pdfUrl(id), { method: "POST", body: form });
}

function setBusy(isBusy) {
  busy = isBusy;
  createBtn.disabled = isBusy;
  editSave.disabled = isBusy;
  $("refresh-btn").disabled = isBusy;
  recordsBox.querySelectorAll("button").forEach((b) => { b.disabled = isBusy; });
}

// ---- Rendering -------------------------------------------------------------
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;  // textContent = safe from HTML injection
  return node;
}

function renderRecords() {
  recordsBox.replaceChildren();
  emptyMsg.hidden = records.length !== 0;
  countEl.textContent = records.length ? "(" + records.length + ")" : "";

  records.forEach((rec) => {
    const card = el("article", "card");
    card.appendChild(el("h3", "", rec.title));
    if (rec.category) card.appendChild(el("span", "badge", rec.category));
    if (rec.description) card.appendChild(el("p", "desc", rec.description));
    if (rec.pdf_name) {                       // link to the attached PDF
      const link = el("a", "", "📄 " + rec.pdf_name);
      link.href = pdfUrl(rec.id);
      link.target = "_blank";
      link.style.overflowWrap = "anywhere";   // long file names wrap
      card.appendChild(link);
    }
    const updated = rec.updated_at ? new Date(rec.updated_at).toLocaleString() : "";
    card.appendChild(el("p", "meta", "Updated: " + updated));

    const actions = el("div", "actions");
    const editBtn = el("button", "btn", "Edit");
    editBtn.type = "button";
    editBtn.dataset.action = "edit";
    editBtn.dataset.id = rec.id;
    const delBtn = el("button", "btn danger", "Delete");
    delBtn.type = "button";
    delBtn.dataset.action = "delete";
    delBtn.dataset.id = rec.id;
    actions.append(editBtn, delBtn);
    card.appendChild(actions);

    recordsBox.appendChild(card);
  });
}

// ---- READ: load all records ------------------------------------------------
async function loadRecords() {
  loadingMsg.hidden = false;
  emptyMsg.hidden = true;
  try {
    records = await request(API_URL);
    renderRecords();
  } catch (err) {
    records = [];
    renderRecords();
    emptyMsg.hidden = true;
    showStatus(err.message, "error");
  } finally {
    loadingMsg.hidden = true;
  }
}

// ---- CREATE ----------------------------------------------------------------
createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  const data = {
    title: $("title").value,          // server trims and validates
    description: $("description").value,
    category: $("category").value,
  };
  if (!data.title) {                  // empty field: quick friendly check
    showStatus("title: Title is required.", "error");
    $("title").focus();
    return;
  }
  setBusy(true);
  try {
    const created = await request(API_URL, jsonOptions("POST", data));
    const file = $("pdf").files[0];   // grab before reset() clears it
    createForm.reset();
    let pdfError = "";
    if (file) {
      try { await uploadPdf(created.id, file); }
      catch (err) { pdfError = err.message; }
    }
    // The record is already saved, so don't ask the user to add it again
    if (pdfError) showStatus("Record saved without PDF: " + pdfError + " Use Edit to attach it.", "error");
    else showStatus("Record created.", "success");
    await loadRecords();
  } catch (err) {
    showStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

// ---- Edit / Delete buttons (event delegation on the card container) --------
recordsBox.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button || busy) return;
  const rec = records.find((r) => r.id === button.dataset.id);
  if (!rec) return;
  if (button.dataset.action === "edit") openEdit(rec);
  if (button.dataset.action === "delete") deleteRecord(rec);
});

// ---- UPDATE ----------------------------------------------------------------
function openEdit(rec) {
  $("edit-id").value = rec.id;
  $("edit-title").value = rec.title;
  $("edit-category").value = rec.category;
  $("edit-description").value = rec.description;
  $("edit-pdf").value = "";   // clear the previous file choice
  editError.hidden = true;
  editDialog.showModal();
  $("edit-title").focus();
}

$("edit-cancel").addEventListener("click", () => editDialog.close());

editForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  const id = $("edit-id").value;
  const data = {
    title: $("edit-title").value,
    description: $("edit-description").value,
    category: $("edit-category").value,
  };
  editError.hidden = true;
  setBusy(true);
  try {
    await request(API_URL + "/" + encodeURIComponent(id), jsonOptions("PUT", data));
    const file = $("edit-pdf").files[0];
    if (file) await uploadPdf(id, file);
    editDialog.close();
    showStatus("Record updated.", "success");
    await loadRecords();
  } catch (err) {
    editError.textContent = err.message;  // show the error inside the modal
    editError.hidden = false;
  } finally {
    setBusy(false);
  }
});

// ---- DELETE ----------------------------------------------------------------
async function deleteRecord(rec) {
  if (!window.confirm('Delete "' + rec.title + '"? This cannot be undone.')) return;
  setBusy(true);
  try {
    await request(API_URL + "/" + encodeURIComponent(rec.id), { method: "DELETE" });
    showStatus("Record deleted.", "success");
    await loadRecords();
  } catch (err) {
    showStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
}

// ---- Start -----------------------------------------------------------------
$("refresh-btn").addEventListener("click", loadRecords);
loadRecords();  // fetch and display all records on page load
