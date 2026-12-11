# FixIt Option A Telemetry & Cloud API Contract (`schema_version: "1.0"`)

Dokumen ini menetapkan kontrak data resmi antara **Vercel Web Client**, **Supabase Edge Functions (Deno/TypeScript)**, **Supabase PostgreSQL**, dan **FixIt Windows Diagnostic Agent (Python)**.

---

## 1. Envelope Respons Standar (Option A Endpoints)

Seluruh endpoint baru Option A (`create-scan`, `submit-telemetry`, `get-scan-status`, serta alur Agent-claim pada `claim-device`) menggunakan format respons berikut:

### Sukses
```json
{
  "success": true,
  "data": { ... },
  "meta": {
    "schema_version": "1.0",
    "correlation_id": "req_...",
    "timestamp": "2026-12-11T06:00:00.000Z"
  }
}
```

### Error
```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Pesan kesalahan aman untuk pengguna/log tanpa membocorkan rahasia."
  },
  "detail": "Alias kompatibilitas pesan error untuk klien lama.",
  "meta": {
    "correlation_id": "req_..."
  }
}
```

---

## 2. Skema Payload Telemetry (`schema_version: "1.0"`)

Dikirim oleh **Windows Agent** ke `POST /functions/v1/submit-telemetry` menggunakan `Authorization: Bearer fxt_dev_...`, `apikey: sb_publishable_...`, dan header `X-Idempotency-Key: <uuid-or-key>`.

```json
{
  "schema_version": "1.0",
  "scan_session_id": "uuid-opsional-jika-dari-job-atau-create-scan",
  "device_id": "uuid-perangkat-opsional-harus-cocok-jika-dikirim",
  "idempotency_key": "uuid-idempotency-opsional-fallback-ke-header",
  "consent_granted": true,
  "agent_version": "2.0.0",
  "collected_at": "2026-12-11T06:00:00.000Z",
  "category_id": null,
  "user_symptoms": ["G01", "G08"],
  "telemetry": {
    "collected_at": "2026-12-11T06:00:00.000Z",
    "agent_version": "2.0.0",
    "cpu": {
      "processor_name": "Intel Core i5-1240P",
      "utilization_percent": 42.5,
      "physical_cores": 12,
      "logical_cores": 16,
      "frequency_mhz": 2450.0,
      "temperature_celsius": 61.2,
      "status": "normal",
      "temperature_status": "normal"
    },
    "ram": {
      "total_gb": 16.0,
      "used_gb": 9.2,
      "available_gb": 6.8,
      "utilization_percent": 57.5,
      "status": "normal"
    },
    "storage": {
      "disk_model": "NVMe Samsung SSD",
      "mount_point": "C:\\",
      "total_gb": 476.0,
      "used_gb": 310.0,
      "available_gb": 166.0,
      "utilization_percent": 65.1,
      "status": "normal"
    },
    "gpu": {
      "name": "Intel Iris Xe Graphics",
      "utilization_percent": null,
      "temperature_celsius": null,
      "dedicated_memory_gb": 0.12,
      "status": "normal"
    },
    "battery": {
      "present": true,
      "percent": 82.0,
      "charging": true,
      "health_percent": 84.5,
      "status": "normal",
      "health_status": "normal"
    },
    "network": {
      "connected": true,
      "active_adapter": "Wi-Fi",
      "upload_kbps": 12.4,
      "download_kbps": 120.8,
      "status": "normal"
    },
    "system": {
      "os_family": "windows",
      "os_name": "Windows 11",
      "os_version": "10.0.22631",
      "hostname": "LAPTOP-USER",
      "architecture": "AMD64",
      "uptime_seconds": 18420
    }
  }
}
```

### Aturan Validasi Ketat Telemetry
- `schema_version` harus `"1.0"`.
- `consent_granted` wajib bernilai `true`.
- `telemetry` wajib objek non-null dengan sub-objek wajib `cpu`, `ram`, `storage`, `system`.
- Batas angka numerik (bila tidak `null`):
  - `utilization_percent`, `battery.percent`, `battery.health_percent`: `0 <= val <= 100`, finite (bukan `NaN`/`Infinity`).
  - `temperature_celsius`: `-50 <= val <= 150`.
  - `frequency_mhz`: `0 <= val <= 15000`.
  - `total_gb`, `used_gb`, `available_gb`, `dedicated_memory_gb`, `upload_kbps`, `download_kbps`, `uptime_seconds`: `>= 0` dan finite.
- Sensor tidak terbaca wajib bernilai `null` dengan status `"unsupported"` atau `"unknown"` — tidak pernah memalsukan nilai normal.
- `user_symptoms` (opsional): maksimal 15 item, hanya kode gejala valid (`G01`–`G30` atau `T*`).

---

## 3. State Machine Scan Session (`diagnosis_jobs`)

```text
waiting_for_agent ──(Agent klaim via claim-device / poll)──▶ claimed
pending           ──(Agent poll via agent-poll-jobs)────────▶ claimed
claimed           ──(Agent mulai baca sensor)───────────────▶ collecting / running
collecting        ──(Agent mulai kirim HTTP telemetry)──────▶ uploading
uploading         ──(Edge Function submit-telemetry mulai)──▶ processing
processing        ──(Forward Chaining & DB commit sukses)───▶ completed
[any pre-final]   ──(Error fatal / timeout)─────────────────▶ failed / expired / cancelled
```

Di sisi Agent lokal (SQLite `local_store.py`), hasil/telemetri yang gagal dikirim saat offline disimpan sebagai antrean lokal (`pending` / `failed`) dan direpresentasikan di antarmuka sebagai `pending_sync` sampai terkirim idempoten melalui `X-Idempotency-Key`.

---

## 4. Kontrak Endpoint Option A

### 4.1 `POST /functions/v1/create-scan`
- **Otorisasi**: Supabase User JWT (`Authorization: Bearer <jwt>`), atau Guest Session (`X-Guest-Session: fxt_guest_...`), atau Unclaimed Flow (membuat token klaim sementara untuk diluncurkan via `fixit://claim?token=...`).
- **Input**: `{ device_id?, category_id?, symptom_ids? }`
- **Output (`201`)**:
  - `scan_session_id`, `status` (`"pending"` jika device sudah tertaut, `"waiting_for_agent"` jika belum ada device), `device_id`, `expires_at`, plus jika belum ada device: `claim_token`, `claim_uri` (`fixit://claim?token=...`), `guest_session_token` (untuk browser tamu memantau progres).

### 4.2 `POST /functions/v1/claim-device`
- Mendukung **2 mode** secara kompatibel mundur:
  1. **Browser Claim Mode** (Agent mengeluarkan `claim_token` -> Website menukarnya): `{ claim_token }` (+ opsional User JWT).
  2. **Agent Claim Mode** (Website `create-scan` mengeluarkan `claim_token` -> Agent menukarnya via `--claim` / `--claim-uri`): `{ claim_token, device_uuid, device_info, device_name? }`. Mengembalikan `{ success: true, data: { device_id, device_token, credential_version, scan_session_id, claim_status } }`.

### 4.3 `POST /functions/v1/submit-telemetry`
- **Otorisasi**: `Authorization: Bearer fxt_dev_...` (hash di `public.device_credentials`) + `X-Idempotency-Key`.
- **Proses Server-Side**:
  1. Validasi schema telemetry & rentang nilai.
  2. Cek idempotency `(device_id, idempotency_key)` -> bila sudah ada, kembalikan laporan lama dengan `duplicate: true` (`200`).
  3. Tandai `scan_session` (bila ada) ke `processing` dengan `telemetry_received_at` & `processing_started_at`.
  4. Jalankan **TypeScript Forward Chaining Engine** (`_shared/diagnosis/forward-chaining.ts`) + **Risk Level** + **Recommendations**.
  5. Simpan ke `diagnoses`, `diagnosis_symptoms`, `diagnosis_results`, update `diagnosis_jobs.status = 'completed'`, update `devices.latest_telemetry`, dan broadcast Realtime ke sesi tamu bila ada.

### 4.4 `GET` / `POST /functions/v1/get-scan-status`
- **Otorisasi**: User JWT (harus pemilik `user_id`) atau `X-Guest-Session` (harus cocok `device_id` / `guest_session_id`).
- **Input**: query `?scan_session_id=<uuid>` atau body JSON `{ scan_session_id }`.
- **Output**: `{ success: true, data: { scan_session, device, report } }` (termasuk `risk_level`, `recommendations`, `matched_rules`, `detected_facts`, `evidence`, `unsupported_sensors`, `inference_trace`).
