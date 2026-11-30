# KK Scanner Desktop untuk Windows

Versi desktop membungkus aplikasi FastAPI yang sama dengan pywebview. Operator tidak perlu memasang Python, menjalankan terminal, atau membuka localhost secara manual.

## Runtime

Saat KK Scanner dibuka:

1. Window splash langsung muncul dengan status **Menyiapkan aplikasi**.
2. Launcher membuat data directory di `%LOCALAPPDATA%\KKScanner`.
3. SQLite disimpan di `%LOCALAPPDATA%\KKScanner\kk_scanner.db` dengan mode WAL.
4. Launcher memeriksa port loopback tetap `127.0.0.1:52616` agar penyimpanan lokal WebView2/IndexedDB tetap konsisten di setiap restart dan pembaruan versi.
5. FastAPI/Uvicorn dijalankan di background pada loopback tersebut.
6. Splash memperbarui status saat database (termasuk backup/migrasi otomatis jika ada pembaruan) dan `/healthz` diperiksa.
7. Setelah server siap, window yang sama beralih ke dashboard KK Scanner.
8. Saat window terakhir ditutup, launcher meminta Uvicorn shutdown dan proses selesai.

Mode desktop menggunakan `APP_ENV=desktop` dan `DESKTOP_AUTO_LOGIN=true`. Auto-login hanya berlaku pada launcher desktop yang bind ke loopback. Mode web/development/production tetap memakai login seperti sebelumnya.

## Microsoft Edge WebView2 Runtime

Installer mengecek WebView2 Runtime melalui registry resmi Microsoft. Pada Windows x64 yang dicek terutama adalah:

`HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`

serta instalasi per-user pada HKCU.

Jika runtime belum ada, installer mengunduh **Evergreen Bootstrapper** resmi Microsoft dan menjalankan:

```text
MicrosoftEdgeWebview2Setup.exe /silent /install
```

Runtime hanya diunduh ketika diperlukan sehingga ukuran `KK-Scanner-Setup-*.exe` tidak perlu membawa paket WebView2 penuh. Saat tahap dependency/app installation sedang berlangsung, setup menolak penutupan agar instalasi tidak rusak. Pada tahap wizard biasa, tombol Close/Cancel tetap menampilkan konfirmasi terlebih dahulu.

## Build yang lebih ramping

`requirements.txt` tetap menjadi dependency lengkap untuk versi web/development. Build desktop memakai dua file terpisah:

- `requirements-desktop.txt`: runtime yang benar-benar diperlukan executable desktop;
- `requirements-build.txt`: runtime desktop + `pytest` + `pyinstaller` hanya untuk mesin build.

Driver PostgreSQL (`psycopg`), Alembic, dan extras `uvicorn[standard]` tidak dibawa ke environment desktop. SQLite tetap menggunakan modul bawaan Python. OpenCV, NumPy, Pillow, PyMuPDF, OpenPyXL, HTTPX, dan library scanner lain tetap dipertahankan supaya fitur aplikasi tidak dipangkas.

## Build lokal Windows

Prasyarat mesin build:

- Windows 10/11 x64
- Python 3.12 x64
- Inno Setup 6+

Jalankan PowerShell:

```powershell
.\build_windows.ps1 -Version 1.1.0
```

Output:

```text
installer\output\KK-Scanner-Setup-1.1.0.exe
```

PyInstaller menggunakan mode `onedir`, lalu Inno Setup membungkus folder hasil build menjadi satu installer.

## Ikon aplikasi

File berikut wajib ada di repository:

```text
assets/scanner.ico
```

Build akan berhenti bila file ini tidak ada atau bukan ICO Windows yang valid. `Scanner.spec` memasukkannya ke executable dan splash, sedangkan `Scanner.iss` memasukkannya ke installer serta shortcut.

Spesifikasi rekomendasi:

- rasio 1:1;
- master 1024×1024 px atau minimal 512×512 px;
- transparan bila diperlukan;
- safe margin 10–15%;
- ICO multi-resolution: 16, 24, 32, 48, 64, 128, dan 256 px.

## Data operator

Program dipasang ke:

```text
%LOCALAPPDATA%\Programs\KK Scanner
```

Data operasional tetap berada di:

```text
%LOCALAPPDATA%\KKScanner
```

Uninstall aplikasi tidak menghapus database operator secara otomatis.

## Pembaruan aplikasi tanpa menghapus database lama

Operator desa cukup menjalankan installer versi terbaru (`KK-Scanner-Setup-<versi>.exe`) langsung di atas instalasi yang sudah ada — **tidak perlu uninstall, konfigurasi ulang, atau memindahkan file secara manual**:

1. Tutup aplikasi KK Scanner jika masih berjalan (installer juga mengecek mutex aplikasi agar penutupan aman).
2. Jalankan installer baru; folder program `%LOCALAPPDATA%\Programs\KK Scanner` diperbarui bersih tanpa menyentuh `%LOCALAPPDATA%\KKScanner`.
3. Database lama (`kk_scanner.db`), `session.secret`, dan penyimpanan WebView2 (`webview/`) tetap utuh.
4. Saat versi baru pertama kali dijalankan, aplikasi otomatis membuat backup cadangan di `%LOCALAPPDATA%\KKScanner\backups\` (maksimal 5 backup terbaru disimpan) dan menjalankan migrasi skema SQLite secara otomatis tanpa menghapus data lama.

## Batch lokal hingga 50 PDF dan pemulihan antrean

Satu batch dapat memuat maksimal **50 PDF** (masing-masing hingga 8 MB). Salinan byte PDF disimpan mandiri ke IndexedDB dan diproses **satu per satu**, sehingga tetap aman walaupun file sumber di komputer dipindahkan setelah dimasukkan ke antrean. Sebelum batch dimulai, aplikasi memeriksa kapasitas penyimpanan lokal agar antrean tidak hilang ketika ruang disk tidak cukup.

Jika antrean terhenti atau ada berkas lama yang *stuck*:

- Saat halaman **Impor** dibuka, aplikasi otomatis mencocokkan antrean lokal dengan status server (berkas yang sudah selesai diproses atau sudah dihapus dari halaman **Hasil** otomatis dibersihkan dari antrean).
- Jika satu berkas bermasalah atau file lokalnya hilang, item tersebut ditandai (`Dijeda` / `File hilang`) tanpa memblokir dokumen di antrean belakang.
- Operator dapat menekan **Pilih ulang PDF** pada item yang hilang filenya, **Hapus** per item dari antrean, atau menekan **Hapus antrean** untuk membersihkan seluruh antrean yang tertunda (tanpa menghapus data KK yang sudah berhasil dibaca).

## GitHub Releases

Workflow **Build Windows Installer** membuat artifact installer pada setiap push ke `main`. Untuk membuat GitHub Release beserta installer dan checksum SHA-256, buat lalu push tag versi semantik:

```powershell
git tag v1.1.0
git push origin v1.1.0
```

Tag `v*` menjalankan build Windows, kemudian otomatis mengunggah `KK-Scanner-Setup-<versi>.exe` dan file `.sha256` ke halaman **Releases** repository.

## Penghapusan hasil scan dan pembersihan antrean

Halaman **Hasil** menyediakan penghapusan batch, sedangkan detail batch menyediakan penghapusan satu hasil scan (dan otomatis menyinkronkan antrean lokal IndexedDB agar item terhapus tidak muncul lagi di halaman **Impor**). Penghapusan membersihkan data turunan seperti KK, anggota keluarga, thumbnail, attempts, issues, corrections, dan riwayat export yang sudah tidak valid. Jika item terakhir pada suatu batch dihapus, batch kosong ikut dibersihkan.

Untuk antrean lama yang tertunda (`Menunggu` / `Diproses`) namun berkas aslinya sudah tidak ada, operator dapat menghapusnya melalui tombol **Hapus antrean** di halaman **Impor** atau **Hapus** di halaman **Hasil** / detail batch.

## Vision AI

Pembacaan PDF KK selectable tetap lokal. `ENABLE_VISION_FALLBACK` default `false`, sehingga launcher desktop tidak membutuhkan API AI untuk alur PDF normal.

Jika Vision AI ingin dipakai, konfigurasi provider/API key harus ditambahkan dengan mekanisme konfigurasi yang aman; jangan hard-code key ke executable atau repository.
