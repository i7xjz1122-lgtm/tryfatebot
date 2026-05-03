#!/usr/bin/env node
/**
 * تحميل yt-dlp وتثبيته في مجلد المشروع (للاستخدام على الهوست Linux)
 * يشغّل: node scripts/install-yt-dlp.js
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

const projectDir = path.join(__dirname, '..');
const outPath = path.join(projectDir, 'yt-dlp');
const tmpPath = path.join(projectDir, `yt-dlp.tmp.${process.pid}.${Date.now()}`);

// روابط التحميل الرسمية من yt-dlp (حسب معمارية النظام)
const suffix = process.arch === 'arm64' ? 'linux_arm64' : 'linux';
const DOWNLOAD_URL = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_${suffix}`;

console.log('جاري تحميل yt-dlp للسيرفر (Linux)...');

function downloadWithRedirects(url, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    const go = (target, redirectsLeft) => {
      const req = https.get(target, { headers: { 'User-Agent': 'Node.js' } }, (res) => {
        const code = res.statusCode || 0;
        const isRedirect = [301, 302, 303, 307, 308].includes(code);
        if (isRedirect) {
          if (redirectsLeft <= 0) {
            reject(new Error('تجاوز عدد التحويلات المسموح به أثناء التحميل'));
            return;
          }
          const next = res.headers.location;
          if (!next) {
            reject(new Error('رد تحويل بدون رابط location'));
            return;
          }
          res.resume();
          go(next, redirectsLeft - 1);
          return;
        }

        if (code !== 200) {
          reject(new Error(`فشل التحميل. HTTP ${code}`));
          res.resume();
          return;
        }

        const file = fs.createWriteStream(tmpPath);
        res.pipe(file);

        file.on('finish', () => {
          file.close(() => resolve());
        });
        file.on('error', (e) => reject(e));
      });
      req.on('error', (e) => reject(e));
    };

    go(url, maxRedirects);
  });
}

async function main() {
  try {
    await downloadWithRedirects(DOWNLOAD_URL);

    const stat = fs.statSync(tmpPath);
    if (!stat.isFile() || stat.size === 0) {
      throw new Error('تم تحميل ملف فارغ (0 بايت)');
    }

    fs.renameSync(tmpPath, outPath);
    done();
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    console.error('خطأ في التحميل:', e.message);
    process.exit(1);
  }
}

function done() {
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(outPath, 0o755);
      console.log('تم: chmod +x yt-dlp');
    } catch (e) {
      console.warn('تحذير: ما قدرت أضبط الصلاحيات. شغّل يدوياً: chmod +x yt-dlp');
    }
  }
  console.log('تم تثبيت yt-dlp في:', outPath);
  console.log('أعد تشغيل البوت.');
}

main();
