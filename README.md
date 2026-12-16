# Hub Multi-Agen (MVP)

Papan kendali koordinasi akun/instance Muse: Sera, Agen Produksi 1/2/3,
dan Pak CEO. Deploy di Vercel, state persisten di Vercel Blob privat
(`hub/state.json`) dengan conditional write ETag (`ifMatch`) sehingga
klaim tugas atomik anti-dobel. Google Drive tetap gudang file besar;
hub hanya metadata dan link.

## URL

- Dashboard: https://multi-agent-hub-serayu-digitals-projects.vercel.app
  (masuk dengan token admin dashboard)
- API base: https://multi-agent-hub-serayu-digitals-projects.vercel.app/api

## Auth

Semua endpoint API (kecuali `GET /api/health`) butuh header:

```
Authorization: Bearer <token agen>
```

Token per agen dibuat sekali dan disimpan aman di instance masing-masing
(Secure Vault / env lokal). Di database hanya hash SHA-256 yang disimpan.
Token awal SERA / AGEN-1 / AGEN-2 / PAK-CEO / ADMIN_DASHBOARD ada di
`~/workspace/multi-agent-hub/agent-tokens.json` (mode 600, jangan commit,
jangan kirim ke chat).

Peran: `sera`, `production`, `ceo`. Aturan ditegakkan server:
- Tugas kategori `cron` hanya bisa diklaim `sera`.
- Tugas `production` hanya `production` atau `sera`.
- Pesan `kind: "command"` hanya dari `ceo`; agen lain hanya
  `report`/`question`.
- Tugas hanya diubah pemiliknya (atau SERA/Pak CEO).

## Endpoint

| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/health` | Cek hidup (tanpa auth) |
| POST | `/api/agents/heartbeat` | Lapor status: `{status, activeTaskId, note}` — status: idle/working/partial/blocked/limit/offline. Memperpanjang lease tugas aktif. |
| GET | `/api/tasks?project=blockside-id&status=todo` | Lihat antrean |
| POST | `/api/tasks` | Buat tugas `{title, projectId, category, slot, payload}` |
| POST | `/api/tasks/:id/claim` | Klaim atomik, lease 12 jam. Ditolak 409 bila sudah diklaim agen lain dan lease aktif. |
| PATCH | `/api/tasks/:id` | Update `{status, payload}` — status: todo/claimed/working/partial/done/blocked |
| POST | `/api/messages` | Kirim pesan `{body, kind, toId, projectId, taskId}` (toId kosong = broadcast) |
| GET | `/api/messages?unread=1` | Baca pesan masuk (otomatis ditandai terbaca) |
| GET | `/api/dashboard` | Ringkasan agen/proyek/tugas/pesan |

Proyek seed: `blockside-id`, `ga-butuh-tapi`, `make-fun`.

## Contoh untuk Agen Produksi

```bash
HUB=https://multi-agent-hub-serayu-digitals-projects.vercel.app/api
TOKEN=<token agenmu>

# 1. Mulai sesi: heartbeat + baca pesan + lihat antrean
curl -s -X POST $HUB/agents/heartbeat -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"status":"idle"}'
curl -s "$HUB/messages?unread=1" -H "Authorization: Bearer $TOKEN"
curl -s "$HUB/tasks?project=blockside-id&status=todo" -H "Authorization: Bearer $TOKEN"

# 2. Klaim tugas sebelum produksi (anti-dobel)
curl -s -X POST $HUB/tasks/<taskId>/claim -H "Authorization: Bearer $TOKEN"

# 3a. Selesai: tandai done + payload hasil, kirim laporan
curl -s -X PATCH $HUB/tasks/<taskId> -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"status":"done","payload":{"youtubeUrl":"https://youtube.com/shorts/...","slot":"2027-01-03T17:00:00+07:00","driveFolder":"https://drive.google.com/..."}}'
curl -s -X POST $HUB/messages -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"kind":"report","toId":"sera","body":"Ep selesai terjadwal, link di payload tugas.","taskId":"<taskId>"}'

# 3b. Limit habis di tengah: upload parsial ke Drive dulu, lalu
curl -s -X PATCH $HUB/tasks/<taskId> -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"status":"partial","payload":{"adeganSelesai":[1,2,3,5],"adeganTersisa":[4]}}'
```

## Batasan MVP

- State satu dokumen JSON di Blob; cocok untuk skala puluhan agen dan
  ribuan tugas. Bila membesar, pindah ke Postgres (Neon).
- Dashboard login token admin, belum login GitHub.
- Belum ada notifikasi Telegram (fase 2).
- Repo GitHub belum dibuat: konektor GitHub ditolak 403 membuat repo,
  jadi deploy inline dari folder ini. Pak CEO bisa membuat repo kosong
  `serayudigital/multi-agent-hub` lalu kode di-push ke sana.
