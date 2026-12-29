# STLKala OrcaSlicer Microservice

سرویس اسلایسر واقعی **OrcaSlicer** برای محاسبه دقیق وزن فیلامنت، زمان چاپ، لایه‌ها و تولید G-code برای `stlkala.com` و `slicer.stlkala.com`.

## راه‌اندازی سریع روی سرور اوبونتو / VPS با Docker

```bash
cd orca-slicer-service
export SLICER_API_KEY="یک-کلید-امن-طولانی"
docker compose up -d --build
```

سپس آدرس سرویس (مثلاً `https://orca-engine.stlkala.com` یا `http://SERVER_IP:8090`) و کلید `SLICER_API_KEY` را در تنظیمات **اسلایسر هوشمند** (در پنل مدیریت یا صفحه `slicer.stlkala.com`) وارد کنید.

## اندپوینت‌ها
- `GET /health` — بررسی سلامت سرویس و نسخه OrcaSlicer
- `POST /slice` — دریافت فایل `.stl` / `.3mf` / `.zip` + تنظیمات اسلایس (`layerHeight`, `infillPct`, `wallCount`, `supportEnabled`, `material`, `excludedParts`) و برگرداندن خروجی دقیق G-code و آمار چاپ.
