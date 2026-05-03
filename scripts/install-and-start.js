#!/usr/bin/env node
/**
 * سكربت تشغيل للهوست:
 * - يتأكد أولاً أن yt-dlp موجود (ومو حجمه 0)
 * - لو مو موجود: يشغّل scripts/install-yt-dlp.js
 * - بعدها يشغّل البوت العادي src/index.js
 *
 * استخدمه في OuiHeberg كـ "Fichier principal": scripts/install-and-start.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const projectDir = path.join(__dirname, '..');
const ytPath = path.join(projectDir, 'yt-dlp');

function hasYtDlp() {
  try {
    const stat = fs.statSync(ytPath);
    return stat.isFile() && stat.size > 0;
  } catch (_) {
    return false;
  }
}

function runInstall() {
  return new Promise((resolve, reject) => {
    console.log('🟡 yt-dlp غير موجود أو حجمه 0 — جاري التثبيت...');
    const child = spawn('node', [path.join('scripts', 'install-yt-dlp.js')], {
      cwd: projectDir,
      stdio: 'inherit',
    });

    child.on('close', (code) => {
      if (code === 0) {
        console.log('✅ اكتمل تثبيت yt-dlp.');
        resolve();
      } else {
        console.error('❌ فشل تثبيت yt-dlp. كود الخروج:', code);
        reject(new Error('yt-dlp install failed with code ' + code));
      }
    });

    child.on('error', (err) => {
      console.error('❌ خطأ أثناء تشغيل سكربت التثبيت:', err.message);
      reject(err);
    });
  });
}

async function main() {
  if (!hasYtDlp()) {
    try {
      await runInstall();
    } catch (e) {
      console.error('⚠️ البوت سيحاول يكمل، لكن بدون yt-dlp لن تشتغل الموسيقى.');
    }
  } else {
    console.log('✅ yt-dlp موجود بالفعل، تشغيل البوت مباشرة.');
  }

  // تشغيل البوت الأساسي
  require(path.join(projectDir, 'src', 'index.js'));
}

main().catch((e) => {
  console.error('خطأ غير متوقع في install-and-start:', e);
});

