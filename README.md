<div align="center">

# ✈️ MCoders Telegram Proxy

**پروکسی تلگرام اختصاصی روی Cloudflare Workers — بدون VPS، رایگان، نامحدود**

[![License](https://img.shields.io/badge/license-MIT-purple?style=for-the-badge)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.0.0-blueviolet?style=for-the-badge)](#)
[![Cloudflare](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=for-the-badge&logo=cloudflare)](https://workers.cloudflare.com/)
[![Vazirmatn](https://img.shields.io/badge/Font-Vazirmatn-06b6d4?style=for-the-badge)](https://github.com/rastikerdar/vazirmatn)

</div>

---

## 🎯 این چیه؟

**MCoders Telegram Proxy** یه Worker اختصاصی برای Cloudflare هست که یه سرور
VLESS-over-WebSocket رو اجرا می‌کنه و کانفیگ‌های آماده برای دسترسی به تلگرام
تولید می‌کنه. همه چیز روی Cloudflare Workers free tier اجرا می‌شه — **بدون VPS،
بدون دامنه، بدون هزینه**.

### ✅ ویژگی‌ها

- 🚀 **بدون VPS** — کاملاً روی Cloudflare Workers اجرا می‌شه
- 💚 **رایگان** — از free tier استفاده می‌کنه
- 🔓 **بدون لاگ** — هیچ ترافیکی ذخیره نمی‌شه
- 📡 **VLESS + WS + TLS 1.3** — پروتکل مدرن ضد سانسور
- 🎯 **Routing مخصوص تلگرام** — فقط ترافیک تلگرام از پروکسی عبور می‌کنه
- 👥 **Multi-user** — مدیریت چند کاربر با UUID جداگانه
- 📊 **آمار مصرف** — حجم و تعداد اتصال به صورت زنده
- ⏳ **Quota و Expiry** — تعیین سهمیه و انقضا برای هر کاربر
- 🌐 **پشتیبانی از چند کلاینت** — V2RayNG, Nekobox, V2RayN, Streisand, Clash, sing-box
- 🎨 **پنل اختصاصی** — UI فارسی RTL با استایل خطی و آیکون مینimal
- 🌓 **دارک/لایت مود** — با ذخیره در cookie
- 🔤 **فونت وزیر** — Vazirmatn برای نمایش فارسی بهینه
- 🔐 **کد نهان‌سازی شده** — source code obfuscate شده

### ⚠️ محدودیت فنی مهم

**MTProto proxy واقعی (`tg://proxy?...`) روی Cloudflare Workers قابل اجرا نیست.**

این یه محدودیت فوندامنتال Cloudflare Workers هست:
- MTProto به **TCP خام inbound** نیاز داره
- Workers فقط **HTTP/WebSocket** قبول می‌کنه
- حتی `cloudflare:sockets` فقط **outbound** هست

به جای اون، از VLESS با routing تلگرام استفاده می‌شه که کلاینت‌های V2Ray
(V2RayNG, Nekobox, Streisand) ازش استفاده می‌کنن و تلگرام رسمی از طریق
اون tunnel کار می‌کنه.

✅ **پشتیبانی می‌شه:**
- پیام‌رسانی (متن، عکس، ویدیو، فایل، صدا)
- کانال‌ها و گروه‌ها
- ربات‌های تلگرام
- تلگرام وب

❌ **پشتیبانی نمی‌شه:**
- تماس صوتی/تصویری تلگرام (UDP)
- MTProto مستقیم با کلاینت رسمی تلگرام

---

## 🚀 نصب سریع

### پیش‌نیازها

- یه اکانت [Cloudflare](https://cloudflare.com) (رایگان)
- Node.js v18+ و Wrangler CLI

### روش ۱: نصب با Wrangler

```bash
# کلون کنید
git clone https://github.com/mcodersir/mcoders-telegram-proxy.git
cd mcoders-telegram-proxy

# نصب Wrangler
npm install

# لاگین به Cloudflare
npx wrangler login

# ساخت KV namespace
npx wrangler kv namespace create KV
# خروجی: id = abc123...
# این ID رو در wrangler.jsonc جایگزین کنید

# دیپلوی!
npx wrangler deploy
```

بعد از دیپلوی، URL ورکر شما شبیه این می‌شه:
```
https://mcoders-telegram-proxy.<your-subdomain>.workers.dev
```

همون URL رو باز کنید تا صفحه راه‌اندازی رو ببینید.

### روش ۲: نصب از طریق داشبورد Cloudflare

1. به [Cloudflare Dashboard](https://dash.cloudflare.com) برید
2. **Workers & Pages → Create Application → Create Worker**
3. اسم بدید: `mcoders-telegram-proxy`
4. **Deploy** رو بزنید
5. **Edit code** رو بزنید
6. کل محتوای `worker.obf.js` از این ریپو رو کپی و پیست کنید
7. **Save and Deploy**
8. برای ذخیره دائمی کاربران و آمار:
   - به **Settings → KV Namespace Bindings** برید
   - یه KV namespace بسازید و با نام `KV` بایند کنید
9. URL ورکر رو باز کنید

---

## 📖 راهنمای استفاده

### 🎬 راه‌اندازی اولیه

1. URL ورکر رو باز کنید
2. صفحه راه‌اندازی نمایش داده می‌شه
3. رمز مدیریت رو انتخاب کنید (حداقل ۶ کاراکتر)
4. روی **راه‌اندازی** بزنید
5. یه کاربر پیش‌فرض به اسم `admin` با UUID خودکار ساخته می‌شه

### 📱 روی اندروید (V2RayNG)

1. [V2RayNG](https://github.com/2dust/v2rayNG) رو نصب کنید
2. به پنل برید، روی **کاربران** بزنید
3. دکمه **لینک** رو برای کاربر مورد نظر بزنید
4. یا به صفحه **کانفیگ‌ها** برید و QR رو اسکن کنید
5. توی V2RayNG روی `+` بزنید
6. **Import profile from clipboard** یا **Scan QR code**
7. دکمه اتصال (V) رو بزنید
8. تلگرام رو باز کنید — کار می‌کنه!

### 💻 روی ویندوز (Nekobox)

1. [Nekobox](https://github.com/MatsuriDayo/NekoBoxForAndroid) رو نصب کنید
2. لینک VLESS یا Subscription رو از پنل کپی کنید
3. توی Nekobox: `Server → Import from clipboard`
4. متصل بشید

### 🍎 روی iOS (Streisand)

1. [Streisand](https://apps.apple.com/app/streisand/id6450534064) رو نصب کنید
2. لینک VLESS رو کپی کنید
3. `+` → `Add from Clipboard`
4. متصل بشید

### 🌐 با Clash / Mihomo

1. به صفحه **کانفیگ‌ها** برید
2. روی تب **Clash** بزنید
3. روی **دانلود** بزنید
4. فایل رو توی Clash ایمپورت کنید

---

## 🎨 ویژگی‌های پنل مدیریت

### داشبورد
- نمایش وضعیت آنلاین سرور
- کل ترافیک مصرفی
- تعداد کاربران فعال
- تعداد کل اتصال‌ها

### مدیریت کاربران
- افزودن کاربر با نام دلخواه
- تعیین سهمیه حجم (GB)
- تعیین مدت انقضا (روز)
- فعال/غیرفعال کردن کاربر
- حذف کاربر
- کپی لینک VLESS
- نمایش میزان مصرف هر کاربر

### کانفیگ‌ها
- لینک VLESS (با QR کد)
- لینک Subscription (auto-update)
- کانفیگ Clash با routing تلگرام
- کانفیگ sing-box با routing تلگرام
- راهنمای استفاده برای هر پلتفرم

### آمار
- کل ترافیک سرور
- تعداد کل نشست‌ها
- مصرف به تفکیک کاربر
- ریست آمار

### تنظیمات
- تغییر رمز مدیریت
- اطلاعات سیستم
- توضیحات فنی

---

## 🔒 امنیت و حریم خصوصی

- **بدون لاگ** — هیچ اطلاعاتی از ترافیک ذخیره نمی‌شه
- **TLS 1.3** — تمام ارتباطات رمزنگاری شده
- **UUID validation** — فقط کاربران ثبت‌شده می‌تونن استفاده کنن
- **Session-based auth** — پنل با session cookie محافظت می‌شه
- **Constant-time password compare** — جلوگیری از timing attacks
- **SHA-256 password hashing** — رمزها به صورت hash ذخیره می‌شن

---

## 🛠️ معماری

```
┌──────────────┐     WebSocket      ┌──────────────────┐     TCP      ┌──────────────┐
│  V2Ray Client │ ──────────────────>│ Cloudflare Worker│ ────────────>│ Telegram DCs │
│  (V2RayNG etc)│ <──────────────────│  (VLESS + WS)    │ <────────────│              │
└──────────────┘   TLS 1.3 encrypted └──────────────────┘   encrypted  └──────────────┘
                                          │
                                          │ KV (users, stats, sessions)
                                          ▼
                                   ┌──────────────┐
                                   │ Cloudflare KV│
                                   └──────────────┘
```

### فایل‌های پروژه

| فایل | توضیح |
|------|--------|
| `worker.js` | سورس کد اصلی (خوانا) |
| `worker.obf.js` | کد نهان‌سازی شده (برای deploy) |
| `obfuscate.js` | اسکریپت نهان‌سازی |
| `wrangler.jsonc` | پیکربندی Cloudflare |
| `package.json` | npm package |
| `test.js` | تست‌های سورس کد |
| `test-obf.js` | تست‌های کد نهان‌شده |

### ساخت دوباره کد نهان‌شده

اگه `worker.js` رو تغییر دادید:

```bash
node obfuscate.js
```

این فایل `worker.obf.js` رو دوباره می‌سازه. بعد می‌تونید deploy کنید.

---

## 🤔 چرا MTProto کار نمی‌کنه؟

Telegram MTProto proxy به TCP خام نیاز داره و Cloudflare Workers فقط HTTP/WebSocket
پشتیبانی می‌کنه. به همین دلیل نمی‌تونیم یه MTProto proxy واقعی روی Workers اجرا کنیم.

اما VLESS با routing rule تلگرام به طور عملی همون نتیجه رو میده:
- ✅ پیام‌رسانی تلگرام کار می‌کنه
- ✅ روی Cloudflare Workers رایگان اجرا می‌شه
- ✅ با QR و Subscription راحت استفاده می‌شه
- ❌ فقط تماس صوتی/تصویری کار نمی‌کنه (UDP)

برای تماس تصویری، باید از یه VPS واقعی با Xray/sing-box استفاده کنید.

---

## 💜 سپاسگزاری

- [Nova-Proxy](https://github.com/IRNova/Nova-Proxy) — الهام اولیه
- [Cloudflare Workers](https://workers.cloudflare.com/) — بستر اجرا
- [Xray-core](https://github.com/XTLS/xray-core) — پروتکل VLESS
- [Vazirmatn](https://github.com/rastikerdar/vazirmatn) — فونت فارسی
- [UI UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) — راهنمای طراحی

---

## 📜 لایسنس

MIT — آزاد برای استفاده، تغییر و توزیع.

---

<div align="center">

ساخته شده با ❤️ توسط **MCoders** برای اینترنت آزاد

[![GitHub](https://img.shields.io/badge/GitHub-mcodersir-181717?style=for-the-badge&logo=github)](https://github.com/mcodersir)

**Nothing about your traffic is logged. The proxy is yours.**

</div>
