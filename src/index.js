require('dotenv').config();

const {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActivityType,
  MessageFlags,
} = require('discord.js');

const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  generateDependencyReport,
  entersState,
  StreamType,
  VoiceConnectionStatus,
} = require('@discordjs/voice');

const { spawn, spawnSync } = require('child_process');
const { PassThrough } = require('stream');
const http = require('http');
const fs = require('fs');
const path = require('path');
const sodium = require('sodium-native');
const yts = require('yt-search');
let ytdl = null;
try {
  ytdl = require('@distube/ytdl-core');
} catch (_) {
  ytdl = null;
}
// على الهوست (Linux) أحياناً ffmpeg-static لا يعمل رغم وجود الملف — نجرّب static ثم ffmpeg النظام
const ffmpegCandidates = [];
try {
  const staticPath = require('ffmpeg-static');
  if (staticPath) ffmpegCandidates.push(staticPath);
} catch (_) {}
ffmpegCandidates.push('ffmpeg');

let ffmpeg = 'ffmpeg';
let ffmpegUsable = false;
for (const candidate of ffmpegCandidates) {
  try {
    if (candidate !== 'ffmpeg' && !fs.existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ['-version'], { stdio: 'ignore' });
    if (probe.status === 0) {
      ffmpeg = candidate;
      ffmpegUsable = true;
      break;
    }
  } catch (_) {}
}
if (!ffmpegUsable) {
  console.warn('ffmpeg غير متاح في البيئة الحالية — سيتم استخدام WebM/Opus مباشر بدون تحويل.');
}
const YOUTUBE_PROVIDER = (process.env.YOUTUBE_PROVIDER || 'auto').toLowerCase().trim(); // auto | ytdlp | ytdl
const YTDL_PLAYER_CLIENTS = (process.env.YTDL_PLAYER_CLIENTS || 'WEB_EMBEDDED,IOS,ANDROID,TV')
  .split(',')
  .map((v) => v.trim().toUpperCase())
  .filter(Boolean);
const YTDLP_PLAYER_CLIENT = (process.env.YTDLP_PLAYER_CLIENT || 'ios,web_creator,tv_embedded').trim();
const YTDLP_PLAYER_SKIP = (process.env.YTDLP_PLAYER_SKIP || 'configs').trim();
if (!ytdl) {
  console.warn('@distube/ytdl-core غير متاح — سيتم الاعتماد على yt-dlp فقط.');
}
// Basic config
const BOT_OWNERS = process.env.BOT_OWNERS
  ? process.env.BOT_OWNERS.split(',').map((id) => id.trim()).filter(Boolean)
  : [];
const BOT_ROLE = (process.env.BOT_ROLE || '').toLowerCase().trim();
const IS_OWNER_BOT = BOT_ROLE === 'owner';
const IS_SUBSCRIPTION_BOT = BOT_ROLE === 'subscription' || BOT_ROLE === 'sub';
const FORCE_SINGLE_GUILD = process.env.BOT_FORCE_SINGLE_GUILD === '1' || IS_SUBSCRIPTION_BOT;
const CONFIG_PATH = process.env.CONFIG_PATH
  ? path.resolve(process.env.CONFIG_PATH)
  : path.join(__dirname, '..', process.env.INSTANCE_ID ? `config_${process.env.INSTANCE_ID}.json` : 'config.json');

function normalizeGuildId(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (!/^\d{17,21}$/.test(value)) return null;
  return value;
}

function parseGuildIdList(raw) {
  if (!raw) return [];
  const ids = new Set();
  for (const part of String(raw).split(',')) {
    const guildId = normalizeGuildId(part);
    if (guildId) ids.add(guildId);
  }
  return [...ids];
}

function ensureConfigShape(input) {
  const config = input && typeof input === 'object' ? input : {};
  if (!config.guilds || typeof config.guilds !== 'object') config.guilds = {};
  if (!config._meta || typeof config._meta !== 'object') config._meta = {};
  return config;
}

function loadConfig() {
  try {
    const data = fs.readFileSync(CONFIG_PATH, 'utf8');
    return ensureConfigShape(JSON.parse(data));
  } catch (_) {
    return ensureConfigShape({});
  }
}

function saveConfig(config) {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(ensureConfigShape(config), null, 2), 'utf8');
  } catch (e) {
    console.error('Failed to save config:', e);
  }
}

function getGuildConfig(guildId) {
  const config = loadConfig();
  if (!config.guilds) config.guilds = {};
  if (!config.guilds[guildId]) config.guilds[guildId] = {};
  return config.guilds[guildId];
}

function setGuildConfig(guildId, key, value) {
  const config = loadConfig();
  if (!config.guilds) config.guilds = {};
  if (!config.guilds[guildId]) config.guilds[guildId] = {};
  config.guilds[guildId][key] = value;
  saveConfig(config);
}

function getBotMeta(key) {
  const config = loadConfig();
  return config?._meta?.[key];
}

function setBotMeta(key, value) {
  const config = loadConfig();
  if (!config._meta || typeof config._meta !== 'object') config._meta = {};
  if (value === null || value === undefined || value === '') {
    delete config._meta[key];
  } else {
    config._meta[key] = value;
  }
  saveConfig(config);
}

const OWNER_ALLOWED_GUILD_IDS = parseGuildIdList(process.env.BOT_ALLOWED_GUILDS);
const OWNER_ALLOWED_GUILD_SET = OWNER_ALLOWED_GUILD_IDS.length ? new Set(OWNER_ALLOWED_GUILD_IDS) : null;
const ENV_SINGLE_GUILD_ID = normalizeGuildId(process.env.BOT_ALLOWED_GUILD_ID);
let lockedSingleGuildId = FORCE_SINGLE_GUILD
  ? ENV_SINGLE_GUILD_ID || normalizeGuildId(getBotMeta('singleGuildId'))
  : null;

if (FORCE_SINGLE_GUILD && ENV_SINGLE_GUILD_ID && ENV_SINGLE_GUILD_ID !== getBotMeta('singleGuildId')) {
  setBotMeta('singleGuildId', ENV_SINGLE_GUILD_ID);
}

function lockBotToGuild(guildId, reason = 'runtime') {
  const normalized = normalizeGuildId(guildId);
  if (!FORCE_SINGLE_GUILD || !normalized) return null;
  if (lockedSingleGuildId === normalized) return normalized;
  lockedSingleGuildId = normalized;
  setBotMeta('singleGuildId', normalized);
  console.log(`[guild-policy] locked to guild ${normalized} (${reason})`);
  return normalized;
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
  partials: [Partials.Channel],
});

// Simple in-memory voice player per guild
// vc = { connection, player, repeat?, lastUrl?, lastTitle?, textChannel?, lastRequestedBy?, _justStopped? }
const voiceConnections = new Map(); // guildId -> { connection, player }

// Track users waiting to set avatar / banner
const pendingAvatarChange = new Map(); // userId -> true
const pendingBannerChange = new Map(); // userId -> true

// تنبيه مرة واحدة لكل سيرفر عند غياب yt-dlp على الهوست
const guildsWarnedYtdlpMissing = new Set();

// إعادة الاتصال (بدون إنهاء العملية) — القناة لإرسال "تم اعادة تشغيل البوت" بعد الرجوع
let restartPendingChannelId = null;

function cleanupGuildVoice(guildId) {
  const vc = voiceConnections.get(guildId);
  if (!vc) return;
  try { vc.player?.stop?.(); } catch (_) {}
  try { vc.connection?.destroy?.(); } catch (_) {}
  voiceConnections.delete(guildId);
  updatePresence();
}

function pickFirstGuildId(guilds) {
  const sorted = [...guilds].sort((a, b) => {
    const aJoined = Number(a?.joinedTimestamp || 0);
    const bJoined = Number(b?.joinedTimestamp || 0);
    if (aJoined !== bJoined) return aJoined - bJoined;
    return String(a?.id || '').localeCompare(String(b?.id || ''));
  });
  return sorted[0]?.id || null;
}

function getGuildAccessDecision(guildId, options = {}) {
  const { allowClaim = false } = options;
  if (!guildId) return { allowed: true, reason: null };

  if (FORCE_SINGLE_GUILD) {
    if (!lockedSingleGuildId && allowClaim) lockBotToGuild(guildId, 'auto-claim');
    if (!lockedSingleGuildId) return { allowed: true, reason: null };
    if (guildId !== lockedSingleGuildId) {
      return { allowed: false, reason: `single_guild_locked:${lockedSingleGuildId}` };
    }
    return { allowed: true, reason: null };
  }

  if (IS_OWNER_BOT && OWNER_ALLOWED_GUILD_SET && !OWNER_ALLOWED_GUILD_SET.has(guildId)) {
    return { allowed: false, reason: 'owner_allow_list' };
  }

  return { allowed: true, reason: null };
}

async function enforceGuildPolicyForGuild(guild, source = 'runtime') {
  if (!guild?.id) return true;
  const decision = getGuildAccessDecision(guild.id, { allowClaim: true });
  if (decision.allowed) return true;

  console.warn(`[guild-policy] leaving guild ${guild.id} (${guild.name || 'unknown'}) بسبب ${decision.reason} @ ${source}`);
  cleanupGuildVoice(guild.id);
  try {
    await guild.leave();
  } catch (err) {
    console.warn(`[guild-policy] failed to leave guild ${guild.id}:`, err?.message || err);
  }
  return false;
}

async function enforceGuildPolicyOnReady(c) {
  if (!c) return;

  if (FORCE_SINGLE_GUILD && !lockedSingleGuildId && c.guilds.cache.size > 0) {
    const firstGuildId = pickFirstGuildId(c.guilds.cache.values());
    if (firstGuildId) lockBotToGuild(firstGuildId, 'ready-first-guild');
  }

  const guilds = [...c.guilds.cache.values()];
  for (const guild of guilds) {
    await enforceGuildPolicyForGuild(guild, 'ready');
  }
}

function hasUsableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch (_) {
    return false;
  }
}

function sleepSync(ms) {
  const endAt = Date.now() + ms;
  while (Date.now() < endAt) {
    // انتظار بسيط بدون async لتجنب تعقيد الإقلاع
  }
}

function isYtdlpBinaryUsable(exePath) {
  try {
    const probe = spawnSync(exePath, ['--version'], {
      stdio: 'ignore',
      timeout: 8000,
    });
    return probe.status === 0;
  } catch (_) {
    return false;
  }
}

function waitForYtdlpBinary(filePath, timeoutMs = 90_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (hasUsableFile(filePath) && isYtdlpBinaryUsable(filePath)) return true;
    sleepSync(500);
  }
  return false;
}

function normalizeVolume(value, fallback = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(2, Math.max(0.2, n));
}

let ytdlpCookiesNoticeSent = false;
let ytdlpCookiesPathLogged = false;
let ytdlpProxyPathLogged = false;
let ytdlpPathLogged = false;
let ytdlpResolutionCached = false;
let ytdlpResolvedExe = null;
let ytdlAgentCacheKey = null;
let ytdlAgentCacheValue = null;

function isLikelyYouTubeUrl(url) {
  const value = String(url || '').trim();
  if (!value) return false;
  return /(youtube\.com|youtu\.be|music\.youtube\.com)/i.test(value);
}

function resolveYtdlpCookiesPath() {
  const projectCookiesPath = path.join(__dirname, '..', 'cookies.txt');
  const envRaw = (process.env.YTDLP_COOKIES_PATH || '').trim();
  const envPath = envRaw ? path.resolve(envRaw) : null;

  if (hasUsableFile(projectCookiesPath)) {
    if (!ytdlpCookiesPathLogged) {
      console.log('yt-dlp cookies file:', projectCookiesPath);
      ytdlpCookiesPathLogged = true;
    }
    return projectCookiesPath;
  }

  if (envPath && hasUsableFile(envPath)) {
    if (!ytdlpCookiesPathLogged) {
      console.log('yt-dlp cookies file:', envPath);
      ytdlpCookiesPathLogged = true;
    }
    return envPath;
  }

  if (!ytdlpCookiesNoticeSent) {
    if (envPath) {
      console.warn(`YTDLP_COOKIES_PATH غير صالح ولا يوجد cookies.txt صالح في جذر المشروع: ${envPath}`);
    } else {
      console.warn('لم يتم العثور على ملف cookies.txt صالح (ضعه في جذر المشروع أو عيّن YTDLP_COOKIES_PATH).');
    }
    ytdlpCookiesNoticeSent = true;
  }
  return null;
}

function parseCookiesForYtdlCore(rawText) {
  const input = String(rawText || '').trim();
  if (!input) return [];

  // يدعم JSON (من إضافات الكوكيز) مباشرة
  if (input.startsWith('[') || input.startsWith('{')) {
    try {
      const parsed = JSON.parse(input);
      if (Array.isArray(parsed)) {
        return parsed.filter((c) => c && c.name && c.value);
      }
      if (Array.isArray(parsed?.cookies)) {
        return parsed.cookies.filter((c) => c && c.name && c.value);
      }
    } catch (_) {}
  }

  // يدعم Netscape cookies.txt
  const out = [];
  const lines = input.split(/\r?\n/);
  for (const row of lines) {
    const line = row.trim();
    if (!line) continue;
    if (line.startsWith('#') && !line.startsWith('#HttpOnly_')) continue;

    const parts = line.split('\t');
    if (parts.length < 7) continue;

    let domain = (parts[0] || '').trim();
    let httpOnly = false;
    if (domain.startsWith('#HttpOnly_')) {
      httpOnly = true;
      domain = domain.slice('#HttpOnly_'.length);
    }
    const includeSubdomains = String(parts[1] || '').trim().toUpperCase() === 'TRUE';
    const cookiePath = (parts[2] || '/').trim() || '/';
    const secure = String(parts[3] || '').trim().toUpperCase() === 'TRUE';
    const expiresRaw = Number(parts[4]);
    const name = (parts[5] || '').trim();
    const value = parts.slice(6).join('\t');
    if (!name) continue;

    const cookie = {
      domain: domain || '.youtube.com',
      path: cookiePath,
      secure,
      httpOnly,
      hostOnly: !includeSubdomains,
      sameSite: 'no_restriction',
      name,
      value,
    };
    if (Number.isFinite(expiresRaw) && expiresRaw > 0) cookie.expirationDate = expiresRaw;
    out.push(cookie);
  }
  return out;
}

function resolveYtdlCoreCookies() {
  const cookiesPath = resolveYtdlpCookiesPath();
  if (!cookiesPath) return null;
  try {
    const stat = fs.statSync(cookiesPath);
    const cacheKey = `${cookiesPath}:${stat.size}:${stat.mtimeMs}`;
    if (cacheKey === ytdlAgentCacheKey && Array.isArray(ytdlAgentCacheValue?.cookies)) {
      return ytdlAgentCacheValue.cookies;
    }
    const raw = fs.readFileSync(cookiesPath, 'utf8');
    const cookies = parseCookiesForYtdlCore(raw);
    ytdlAgentCacheKey = cacheKey;
    ytdlAgentCacheValue = { cookies };
    return cookies;
  } catch (_) {
    return null;
  }
}

function resolveYtdlCorePlayerClients() {
  const allowed = new Set(['WEB_EMBEDDED', 'TV', 'IOS', 'ANDROID', 'WEB']);
  const selected = YTDL_PLAYER_CLIENTS.filter((c) => allowed.has(c));
  if (!selected.length) return ['WEB_EMBEDDED', 'IOS', 'ANDROID', 'TV'];
  return selected;
}

function resolveYtdlpProxy() {
  const proxy = (process.env.YTDLP_PROXY || '').trim();
  if (!proxy) return null;
  if (!ytdlpProxyPathLogged) {
    console.log('yt-dlp proxy enabled from YTDLP_PROXY');
    ytdlpProxyPathLogged = true;
  }
  return proxy;
}

function resolveYtdlCoreAgent() {
  if (!ytdl) return null;
  try {
    const proxy = resolveYtdlpProxy();
    const cookies = resolveYtdlCoreCookies();
    if (proxy) {
      return ytdl.createProxyAgent(proxy, Array.isArray(cookies) && cookies.length ? cookies : undefined);
    }
    if (Array.isArray(cookies) && cookies.length) {
      return ytdl.createAgent(cookies);
    }
  } catch (err) {
    console.warn('ytdl-core agent init failed:', err?.message || err);
  }
  return null;
}

function markResolvedYtdlpPath(exePath) {
  ytdlpResolvedExe = exePath;
  ytdlpResolutionCached = true;
  if (!ytdlpPathLogged && exePath) {
    console.log('yt-dlp executable:', exePath);
    ytdlpPathLogged = true;
  }
  return exePath;
}

// التأكد من وجود yt-dlp على الهوست (لو ناقص يشغّل سكربت التثبيت)
function ensureYtdlpInstalledOnce() {
  // هذا الفحص التلقائي مخصص للهوست (Linux) فقط، الويندوز يعتمد على التثبيت الخارجي أو PATH
  if (process.platform === 'win32') return;
  const projectDir = path.join(__dirname, '..');
  const ytPath = path.join(projectDir, 'yt-dlp');
  const lockPath = path.join(projectDir, 'yt-dlp.install.lock');
  let lockFd = null;
  try {
    // أولوية: لو yt-dlp متاح على النظام نفسه، لا نحتاج التثبيت المحلي
    const systemYtProbe = spawnSync('yt-dlp', ['--version'], { stdio: 'ignore', timeout: 8000 });
    if (systemYtProbe.status === 0) {
      console.log('yt-dlp متاح من النظام (PATH)، المتابعة في تشغيل البوت.');
      return;
    }

    // ثانياً: نسخة محلية داخل المشروع
    if (hasUsableFile(ytPath) && isYtdlpBinaryUsable(ytPath)) {
      console.log('yt-dlp موجود بالفعل، المتابعة في تشغيل البوت.');
      return;
    }

    // محاولة أخذ قفل حتى لا تحاول كل البوتات التحميل بنفس الوقت
    try {
      lockFd = fs.openSync(lockPath, 'wx');
    } catch (e) {
      if (e && e.code === 'EEXIST') {
        console.log('تثبيت yt-dlp جاري من عملية أخرى، انتظار النتيجة...');
        const ok = waitForYtdlpBinary(ytPath, 90_000);
        if (ok) {
          console.log('اكتمل تثبيت yt-dlp من عملية أخرى.');
          return;
        }
        console.warn('انتهت مهلة الانتظار لتثبيت yt-dlp من عملية أخرى.');
        return;
      }
      throw e;
    }

    // لو الملف موجود لكن معطوب/فارغ نحذفه قبل إعادة التحميل
    try {
      if (fs.existsSync(ytPath)) fs.unlinkSync(ytPath);
    } catch (_) {}
    console.log('yt-dlp غير موجود أو حجمه 0 — محاولة تثبيته عبر scripts/install-yt-dlp.js ...');
    const installer = path.join(projectDir, 'scripts', 'install-yt-dlp.js');
    if (!fs.existsSync(installer)) {
      console.warn('ملف scripts/install-yt-dlp.js غير موجود، سيتم المتابعة بدون تثبيت تلقائي لـ yt-dlp.');
      return;
    }
    const result = spawnSync('node', [installer], {
      cwd: projectDir,
      stdio: 'inherit',
    });
    if (result.status !== 0) {
      console.warn('فشل تثبيت yt-dlp (كود الخروج: ' + result.status + '). سيحاول البوت العمل لكن بدون موسيقى.');
    } else {
      console.log('تم تثبيت yt-dlp بنجاح.');
    }
  } catch (err) {
    console.warn('خطأ أثناء محاولة التأكد من تثبيت yt-dlp:', err.message);
  } finally {
    if (lockFd !== null) {
      try { fs.closeSync(lockFd); } catch (_) {}
      try { fs.unlinkSync(lockPath); } catch (_) {}
    }
  }
}

// تحديث حالة البوت (الستيتس) حسب وجوده في روم صوتي أو لا
function updatePresence() {
  if (!client.user) return;
  const inVoice = voiceConnections.size > 0;

  try {
    if (inVoice) {
      // داخل روم فويس → ديفند + لعب Defend
      client.user.setPresence({
        status: 'dnd',
        activities: [
          {
            name: 'Defend',
            type: ActivityType.Playing,
          },
        ],
      });
    } else {
      // خارج الفويس → اونلاين + ستريمنق
      client.user.setPresence({
        status: 'online',
        activities: [
          {
            name: 'Defend',
            type: ActivityType.Streaming,
            url: 'https://twitch.tv/',
          },
        ],
      });
    }
  } catch (_) {
    // تجاهل أي خطأ في الحضور
  }
}

function getBotVoiceChannelId(vc) {
  return vc?.connection?.joinConfig?.channelId
    || vc?.connection?.state?.channelId
    || vc?.connection?.rejoinConfig?.channelId
    || null;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureVoiceConnectionReady(connection, timeoutMs = 10_000, retries = 2) {
  if (!connection) return false;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (connection.state?.status === VoiceConnectionStatus.Ready) return true;
    if (connection.state?.status === VoiceConnectionStatus.Destroyed) return false;

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, timeoutMs);
      return true;
    } catch (err) {
      const isLastAttempt = attempt >= retries;
      if (connection.state?.status === VoiceConnectionStatus.Destroyed) return false;
      if (isLastAttempt) {
        console.warn('Voice connection failed to become ready:', err?.message || err);
        return false;
      }
      try {
        if (typeof connection.rejoin === 'function') connection.rejoin();
      } catch (_) {}
      await delay(700);
    }
  }
  return false;
}

// أوامر الموسيقى تُقبل فقط من نفس القناة النصية + نفس الروم الصوتي الحالي للبوت
function isMusicCommandAllowedInCurrentRoom(message, vc) {
  if (!vc) return false;
  const lockedTextChannelId = vc.textChannel?.id || null;
  if (lockedTextChannelId && message.channel?.id !== lockedTextChannelId) return false;

  const botVoiceChannelId = getBotVoiceChannelId(vc);
  if (!botVoiceChannelId) return true;

  const memberVoiceChannelId = message.member?.voice?.channelId || null;
  if (!memberVoiceChannelId) return false;
  return memberVoiceChannelId === botVoiceChannelId;
}

function getYtdlpExe() {
  if (ytdlpResolutionCached) return ytdlpResolvedExe;

  const envYtdlpExe = String(process.env.YTDLP_EXE || '').trim();
  if (envYtdlpExe) {
    if (hasUsableFile(envYtdlpExe) && isYtdlpBinaryUsable(envYtdlpExe)) return markResolvedYtdlpPath(envYtdlpExe);
    if (isYtdlpBinaryUsable(envYtdlpExe)) return markResolvedYtdlpPath(envYtdlpExe);
  }

  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    const userProfile = process.env.USERPROFILE || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const projectDirWin = path.join(__dirname, '..');
    const pathsToTry = [
      local && `${local}\\Microsoft\\WinGet\\Links\\yt-dlp.exe`,
      local && `${local}\\Programs\\WinGet\\Links\\yt-dlp.exe`,
      local && `${local}\\Microsoft\\WinGet\\Packages\\yt-dlp.yt-dlp_Microsoft.Winget.Source_8wekyb3d8bbwe\\yt-dlp.exe`,
      userProfile && `${userProfile}\\AppData\\Local\\Microsoft\\WinGet\\Packages\\yt-dlp.yt-dlp_Microsoft.Winget.Source_8wekyb3d8bbwe\\yt-dlp.exe`,
      `${programFiles}\\yt-dlp\\yt-dlp.exe`,
      path.join(projectDirWin, 'yt-dlp.exe'),
    ].filter(Boolean);

    for (const p of pathsToTry) {
      try {
        if (hasUsableFile(p) && isYtdlpBinaryUsable(p)) return markResolvedYtdlpPath(p);
      } catch (_) {}
    }

    // آخر حل على ويندوز: الاعتماد على PATH بشرط أن يكون قابل للتشغيل فعلاً
    if (isYtdlpBinaryUsable('yt-dlp')) return markResolvedYtdlpPath('yt-dlp');
    return markResolvedYtdlpPath(null);
  }

  // على الهوست (Linux): لو فيه yt-dlp داخل مجلد المشروع نستخدمه (بدون حاجة لصلاحيات root)
  const projectDir = path.join(__dirname, '..');
  const localYtdlp = path.join(projectDir, 'yt-dlp');
  if (hasUsableFile(localYtdlp) && isYtdlpBinaryUsable(localYtdlp)) return markResolvedYtdlpPath(localYtdlp);
  if (isYtdlpBinaryUsable('yt-dlp')) return markResolvedYtdlpPath('yt-dlp');
  return markResolvedYtdlpPath(null);
}

/**
 * تشغيل رابط يوتيوب في السيرفر (يُستدعى من أمر ش أو من التكرار)
 * requestedBy: من طلب التشغيل (User أو null للتكرار)
 * sendNowPlayingMessage: true = يرد برياكشن على الرسالة، false = تكرار بدون رد
 * triggerMessage: الرسالة التي استدعت التشغيل (للوضع رياكشن عليها)
 */
async function playUrlInGuild(guildId, videoUrl, videoTitle, textChannel, requestedBy = null, sendNowPlayingMessage = true, triggerMessage = null) {
  const vc = voiceConnections.get(guildId);
  if (!vc?.player) return false;
  if (!vc.connection) return false;
  const ready = await ensureVoiceConnectionReady(vc.connection, 10_000, 2);
  if (!ready) {
    console.warn('Voice connection not ready before playback');
    if (triggerMessage) {
      triggerMessage.channel.send('⚠️ اتصال الصوت غير جاهز. تأكد من صلاحيات **Connect/Speak** ثم جرّب `leave` وبعدها `come`.').catch(() => {});
    }
    return false;
  }
  const isLinux = process.platform !== 'win32';
  const canUseFfmpegPipe = ffmpegUsable;
  const vol = normalizeVolume(vc.volume, 1);
  const providerMode = ['auto', 'ytdl', 'ytdlp'].includes(YOUTUBE_PROVIDER) ? YOUTUBE_PROVIDER : 'auto';
  const isYoutube = isLikelyYouTubeUrl(videoUrl);

  const sendNowPlaying = () => {
    if (!(sendNowPlayingMessage && triggerMessage)) return;
    vc.player.once(AudioPlayerStatus.Playing, () => {
      if (vc._ytdlpSpawnFailed) return;
      const nowTitle = videoTitle || vc.lastTitle || 'مقطع';
      const by = requestedBy || vc.lastRequestedBy || 'مجهول';
      triggerMessage.channel.send(`🎵 **جاري تشغيل:** ${nowTitle}\n👤 **By:** ${by}`).catch(() => {});
    });
  };

  const playFromRawStream = (rawStream, sourceLabel = 'stream') => {
    if (!rawStream) return false;
    vc._ytdlpSpawnFailed = false;
    if (requestedBy) vc.lastRequestedBy = requestedBy;

    // مسار مفضل: ffmpeg → PCM s16le مباشر (يتجنب مشاكل muxer Ogg/Opus على بعض البيئات)
    if (canUseFfmpegPipe) {
      try {
        const ffArgs = [
          '-nostdin',
          '-fflags', '+discardcorrupt',
          '-err_detect', 'ignore_err',
          '-i', 'pipe:0',
          '-vn',
          '-sn',
          '-dn',
          '-ar', '48000',
          '-ac', '2',
          '-acodec', 'pcm_s16le',
          '-f', 's16le',
          'pipe:1',
        ];

        const ff = spawn(ffmpeg, ffArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
        rawStream.pipe(ff.stdin);
        rawStream.on('error', () => { try { ff.stdin.destroy(); } catch (_) {} });
        ff.stdin.on('error', () => {});
        ff.stderr?.on('data', (d) => {
          const s = String(d || '');
          if (/error|Error|ERROR|failed|Failed/.test(s)) console.warn(`ffmpeg[${sourceLabel}]:`, s.trim());
        });
        ff.on('close', (code) => {
          if (code !== 0) console.warn(`ffmpeg[${sourceLabel}] exited with code`, code);
        });

        const resource = createAudioResource(ff.stdout, {
          inputType: StreamType.Raw,
          inlineVolume: true,
        });
        vc.player.play(resource);
        if (resource.volume) resource.volume.setVolume(vol);
        sendNowPlaying();
        return true;
      } catch (e) {
        console.warn(`Host ffmpeg pipe failed (${sourceLabel}), falling back:`, e.message);
      }
    }

    // Linux بدون ffmpeg: تشغيل Opus/WebM مباشر (بدون تحويل)
    if (isLinux) {
      const resource = createAudioResource(rawStream, {
        inputType: StreamType.WebmOpus,
        inlineVolume: false,
      });
      vc.player.play(resource);
      sendNowPlaying();
      return true;
    }

    // ويندوز أو لو ffmpeg فشل: السلوك السابق
    let inputStream = rawStream;
    if (!isLinux && vol !== 1 && Math.abs(vol - 1) > 0.01 && ffmpeg) {
      try {
        const ff = spawn(ffmpeg, [
          '-i', 'pipe:0',
          '-filter:a', `volume=${vol}`,
          '-acodec', 'libopus', '-ar', '48000', '-ac', '2',
          '-f', 'opus', 'pipe:1',
        ], { stdio: ['pipe', 'pipe', 'ignore'] });
        rawStream.pipe(ff.stdin);
        rawStream.on('error', () => { try { ff.stdin.destroy(); } catch (_) {} });
        ff.stdin.on('error', () => {});
        inputStream = ff.stdout;
      } catch (_) {}
    }

    let resource;
    if (process.platform === 'win32' && inputStream === rawStream) {
      const buffer = new PassThrough({ highWaterMark: 512 * 1024 });
      rawStream.pipe(buffer);
      rawStream.on('error', () => buffer.destroy());
      resource = createAudioResource(buffer, { inputType: StreamType.Arbitrary, inlineVolume: true });
    } else {
      resource = createAudioResource(inputStream, { inlineVolume: true });
    }
    vc.player.play(resource);
    if (resource.volume) resource.volume.setVolume(vol);
    sendNowPlaying();
    return true;
  };

  // 1) YouTube fallback: جرّب ytdl-core أولاً (يتجاوز حجب yt-dlp في بعض الهوستات)
  if (isYoutube && providerMode !== 'ytdlp' && ytdl) {
    try {
      const ytdlOptions = {
        quality: 'highestaudio',
        filter: 'audioonly',
        highWaterMark: 1 << 25,
        dlChunkSize: 0,
        playerClients: resolveYtdlCorePlayerClients(),
        requestOptions: {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept-Language': 'en-US,en;q=0.9',
          },
        },
      };

      const agent = resolveYtdlCoreAgent();
      if (agent) ytdlOptions.agent = agent;

      const info = await ytdl.getInfo(videoUrl, ytdlOptions);
      const rawStream = ytdl.downloadFromInfo(info, ytdlOptions);
      rawStream.on('error', (err) => {
        console.warn('ytdl-core stream error:', err?.message || err);
      });

      console.log(`[stream-provider] ytdl-core -> guild ${guildId}`);
      const played = playFromRawStream(rawStream, 'ytdl-core');
      if (played) return true;
    } catch (err) {
      console.warn('ytdl-core failed, falling back to yt-dlp:', err?.message || err);
      if (providerMode === 'ytdl') {
        if (triggerMessage) {
          triggerMessage.react('⚠️').catch(() => {});
          triggerMessage.channel.send('⚠️ تعذر التشغيل عبر `ytdl-core`. جرّب تفعيل `YOUTUBE_PROVIDER=auto` أو استخدم بروكسي في `YTDLP_PROXY`.').catch(() => {});
        }
        return false;
      }
    }
  }

  // 2) fallback: yt-dlp
  // نبقيها بسيطة قدر الإمكان؛ نفس النمط الذي ينجح غالباً في CLI.
  const format = 'bestaudio';
  const ytdlpArgs = [
    '--quiet',
    '--no-warnings',
    '--no-progress',
    '--no-part',
    '--no-cache-dir',
    '-f', format,
    '--no-playlist',
    '-o', '-',
  ];

  // يدعم ملف كوكيز من env مع fallback تلقائي لـ cookies.txt في جذر المشروع
  const cookiesPath = resolveYtdlpCookiesPath();
  if (cookiesPath) ytdlpArgs.push('--cookies', cookiesPath);

  const ytdlpProxy = resolveYtdlpProxy();
  if (ytdlpProxy) ytdlpArgs.push('--proxy', ytdlpProxy);

  ytdlpArgs.push(videoUrl);

  const ytdlpExe = getYtdlpExe();
  if (!ytdlpExe) {
    vc._ytdlpSpawnFailed = true;
    if (triggerMessage) {
      triggerMessage.react('⚠️').catch(() => {});
      if (!guildsWarnedYtdlpMissing.has(guildId)) {
        guildsWarnedYtdlpMissing.add(guildId);
        triggerMessage.channel.send({
          content: '⚠️ **yt-dlp غير قابل للتشغيل على هذا الجهاز**.\nجرّب إعادة تثبيته ثم أعد تشغيل البوت.\nويندوز: `winget install -e --id yt-dlp.yt-dlp`',
        }).catch(() => {});
      }
    }
    return false;
  }

  const ytdlp = spawn(ytdlpExe, ytdlpArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

  // طباعة stderr فقط لو فيه خطأ فعلي (تقليل الزحم في التيرمنال)
  let ytdlpSignInNoticeSent = false;
  ytdlp.stderr?.on('data', (data) => {
    const lines = String(data || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      // هذا شائع ومزعج في الشبكات الضعيفة؛ نخفيه لتقليل الزحمة
      if (/\[download\]\s+Got error:/i.test(line)) continue;
      if (
        /^ERROR:/i.test(line)
        || /^\[PYI-\d+:ERROR\]/i.test(line)
        || /Failed to create parent directory structure/i.test(line)
        || /Sign in to confirm/i.test(line)
        || /Requested format is not available/i.test(line)
      ) {
        console.warn('yt-dlp:', line);
      }
      if (/Sign in to confirm/i.test(line) && triggerMessage && !ytdlpSignInNoticeSent) {
        ytdlpSignInNoticeSent = true;
        triggerMessage.channel.send('⚠️ يوتيوب رفض البث من IP الخادم (Sign in to confirm). جرّب `YOUTUBE_PROVIDER=auto` أو بروكسي في `YTDLP_PROXY`.').catch(() => {});
      }
    }
  });

  // لو yt-dlp غير مثبت (ENOENT) — نرد برياكشن + رسالة توضيحية مرة واحدة للسيرفر
  ytdlp.on('error', (err) => {
    vc._ytdlpSpawnFailed = true;
    if (triggerMessage) {
      triggerMessage.react('⚠️').catch(() => {});
      if (!guildsWarnedYtdlpMissing.has(guildId)) {
        guildsWarnedYtdlpMissing.add(guildId);
        const channel = triggerMessage.channel;
        const code = err?.code || 'UNKNOWN';
        channel.send({
          content: `⚠️ **تعذر تشغيل yt-dlp على السيرفر** (code: \`${code}\`).\nالموسيقى تشتغل عندك محلياً لأن yt-dlp متوفر. على الهوست:\n• **Linux:** شغّل \`node scripts/install-yt-dlp.js\` ثم \`chmod +x yt-dlp\`\n• أو ثبّته من النظام: \`sudo apt install yt-dlp\`\n• تأكد أن الملف \`yt-dlp\` ليس بحجم 0`,
        }).catch(() => {});
      }
    }
  });

  const played = playFromRawStream(ytdlp.stdout, 'yt-dlp');
  if (!played) return false;
  return played;
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  console.log(generateDependencyReport());
  console.log(`[bot-role] role=${BOT_ROLE || 'default'} singleGuild=${FORCE_SINGLE_GUILD ? 'on' : 'off'} lockedGuild=${lockedSingleGuildId || 'none'}`);
  if (IS_OWNER_BOT && OWNER_ALLOWED_GUILD_SET) {
    console.log(`[guild-policy] owner allowed guilds: ${[...OWNER_ALLOWED_GUILD_SET].join(', ')}`);
  }
  await enforceGuildPolicyOnReady(c);
  // تعيين حالة البوت حسب وجوده في روم فويس أو لا
  updatePresence();
  // إعادة تطبيق ألقاب البوت المحفوظة لكل سيرفر
  c.guilds.cache.forEach((guild) => {
    const decision = getGuildAccessDecision(guild.id);
    if (!decision.allowed) return;
    const g = getGuildConfig(guild.id);
    const nick = g.nickname;
    if (nick && guild.members.me) guild.members.me.setNickname(nick).catch(() => {});
  });
});

client.on(Events.GuildCreate, async (guild) => {
  const allowed = await enforceGuildPolicyForGuild(guild, 'guild-create');
  if (!allowed) return;
  // عند انضمام البوت لسيرفر جديد: تطبيق اللقب المحفوظ إن وجد
  const g = getGuildConfig(guild.id);
  const nick = g.nickname;
  if (nick && guild.members.me) guild.members.me.setNickname(nick).catch(() => {});
});

// تسجيل أوامر Slash (الرد يكون "Only you can see this" في نفس الشات)
client.on(Events.ClientReady, async (c) => {
  try {
    await c.application.commands.set([
      { name: 'help', description: 'شرح أوامر البوت — الرد يظهر لك فقط في نفس الشات' },
      { name: 'vip', description: 'لوحة إعدادات البوت (للأونرات فقط)' },
      { name: 'owners', description: 'عرض قائمة أونرات هذا السيرفر' },
    ]);
    console.log('Slash commands registered: /help /vip /owners');
  } catch (e) {
    console.error('Failed to register slash commands:', e);
  }

  const channelIdToSend = restartPendingChannelId;
  if (!channelIdToSend) return;
  restartPendingChannelId = null;
  setTimeout(async () => {
    try {
      const channel = c.channels.cache.get(channelIdToSend) || await c.channels.fetch(channelIdToSend, { force: true }).catch(() => null);
      if (channel) await channel.send('✅ تم اعادة تشغيل البوت.');
    } catch (e) {
      console.error('Restart message:', e);
    }
  }, 800);
});

/**
 * Check if message starts with a mention to this bot and return rest of text
 */
function getMentionCommand(message) {
  if (message.author.bot) return null;
  if (!client.user) return null;

  const botId = client.user.id;
  const mentionFormats = [`<@${botId}>`, `<@!${botId}>`];

  let content = message.content.trim();

  const startsWithMention = mentionFormats.some((m) => content.startsWith(m));
  if (!startsWithMention) return null;

  for (const m of mentionFormats) {
    if (content.startsWith(m)) {
      content = content.slice(m.length).trim();
      break;
    }
  }

  return content; // what comes after the mention
}

function isOwner(userId, guildId, guild = null) {
  if (BOT_OWNERS.includes(userId)) return true;
  if (guildId) {
    const g = getGuildConfig(guildId);
    const owners = g.owners || [];
    if (Array.isArray(owners) && owners.includes(userId)) return true;
    // مالك السيرفر يقدر يضيف أول أونر حتى لو القائمة فاضية
    if (guild?.ownerId === userId) return true;
  }
  if (BOT_OWNERS.length === 0 && !guildId) return true;
  return false;
}

function clampPage(page, totalPages) {
  if (!Number.isFinite(page)) return 0;
  return Math.max(0, Math.min(totalPages - 1, page));
}

function buildHelpEmbeds() {
  const pages = [];
  const footerIcon = client.user?.displayAvatarURL?.();

  pages.push(
    new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('📘 دليل البوت - البداية')
      .setDescription(
        'هذا البوت يدعم الموسيقى + الإعدادات + التحكم بالأونرات.\n' +
        'للتعامل معه بسرعة: منشن البوت ثم اكتب الأمر، مثال: `@البوت help`.'
      )
      .addFields(
        { name: 'طرق الاستخدام', value: '`@البوت help` لفتح الدليل\n`/help` لنفس الدليل برد خاص (Ephemeral)', inline: false },
        { name: 'أوامر سريعة', value: '`@البوت vip` لوحة الإعدادات\n`@البوت owners` عرض الأونرات\n`@البوت come` دخول رومك الصوتي\n`@البوت leave` خروج من الروم', inline: false },
        { name: 'معلومة مهمة', value: 'بعض الأوامر للأونرات فقط. مالك السيرفر يقدر يبدأ بإضافة أول أونر.', inline: false }
      )
      .setFooter({ text: 'صفحة 1/3', iconURL: footerIcon })
      .setTimestamp()
  );

  pages.push(
    new EmbedBuilder()
      .setColor(0x57f287)
      .setTitle('🎵 دليل البوت - أوامر الموسيقى')
      .setDescription('كل أوامر الموسيقى أدناه تعمل داخل السيرفر وبحسب الروم الحالي.')
      .addFields(
        { name: 'تشغيل / إيقاف', value: '`ش <اسم أو رابط>` تشغيل\n`س` إيقاف المقطع الحالي\n`اعادة` / `اعاده` / `replay` إعادة آخر مقطع', inline: false },
        { name: 'التكرار والصوت', value: '`تكرار` أو `repeat` تفعيل/تعطيل التكرار\n`صوت` عرض المستوى الحالي\n`صوت 120` ضبط مستوى محدد\n`صوت +` أو `صوت -` رفع/خفض تدريجي', inline: false },
        { name: 'الروم الصوتي', value: '`@البوت come` يربط البوت بالروم اللي أنت فيه\n`@البوت leave` يفصل البوت من الروم', inline: false }
      )
      .setFooter({ text: 'صفحة 2/3', iconURL: footerIcon })
      .setTimestamp()
  );

  pages.push(
    new EmbedBuilder()
      .setColor(0xfee75c)
      .setTitle('🛠️ دليل البوت - الإدارة والاختصارات')
      .setDescription('هذه الأوامر مخصصة لإدارة البوت وتخصيصه (غالباً للأونرات).')
      .addFields(
        { name: 'إدارة الأونرات', value: '`@البوت addowner @user`\n`@البوت removeowner @user`\n`@البوت owners` أو `/owners`', inline: false },
        { name: 'تخصيص البوت', value: '`@البوت setname` أو `sn`\n`@البوت setavatar` أو `sa`\n`@البوت setgame` أو `sg`\n`@البوت setserver`', inline: false },
        { name: 'اختصارات إضافية', value: '`@البوت prefix`\n`@البوت lang`\n`@البوت embed`\n`@البوت buttons`\n`@البوت playinvc`\n`@البوت ecolor`\n`@البوت chat #channel`\n`@البوت platform`', inline: false }
      )
      .setFooter({ text: 'صفحة 3/3', iconURL: footerIcon })
      .setTimestamp()
  );

  return pages;
}

function buildHelpButtons(requesterId, pageIndex, totalPages) {
  const prevPage = clampPage(pageIndex - 1, totalPages);
  const nextPage = clampPage(pageIndex + 1, totalPages);
  const ownerId = String(requesterId || '0');

  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`help-nav:${ownerId}:${prevPage}`)
      .setLabel('السابق')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(pageIndex <= 0),
    new ButtonBuilder()
      .setCustomId(`help-indicator:${ownerId}:${pageIndex}`)
      .setLabel(`صفحة ${pageIndex + 1}/${totalPages}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId(`help-nav:${ownerId}:${nextPage}`)
      .setLabel('التالي')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(pageIndex >= totalPages - 1)
  );
}

function buildHelpMessagePayload(requesterId, requestedPage = 0) {
  const embeds = buildHelpEmbeds();
  const pageIndex = clampPage(requestedPage, embeds.length);
  return {
    embeds: [embeds[pageIndex]],
    components: [buildHelpButtons(requesterId, pageIndex, embeds.length)],
  };
}

// VIP settings message
function buildVipSettingsEmbed(user) {
  return new EmbedBuilder()
    .setTitle('Bot Settings')
    .setDescription(`إعدادات البوت الخاصة بـ ${user}`)
    .setColor(0x5865f2);
}

function buildVipSelectMenu() {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('bot-settings-select')
      .setPlaceholder('.. يرجى تحديد نوع التعديل')
      .addOptions(
        { label: 'اسم البوت', description: 'لقب البوت في هذا السيرفر فقط', value: 'name', emoji: '🖊️' },
        { label: 'أفتار البوت', description: 'يتغير لجميع السيرفرات (ديسكورد لا يدعم لكل سيرفر)', value: 'avatar', emoji: '🖼️' },
        { label: 'بنر البوت', description: 'يتغير لجميع السيرفرات (ديسكورد لا يدعم لكل سيرفر)', value: 'banner', emoji: '🏞️' },
        { label: 'لعب البوت', description: 'تغيير حالة اللعب / المشاهدة / الاستماع', value: 'activity', emoji: '🎮' },
        { label: 'حالة البوت', description: 'تغيير حالة البوت (On/Idle/DnD)', value: 'status', emoji: '🎛️' },
        { label: 'اضافة/ازالة اونر الى البوت', description: 'لتعديل قائمة المتحكمين بالبوت', value: 'owners_manage', emoji: '🔑' },
        { label: 'عرض قائمة الاونرات', description: 'عرض قائمة المتحكمين بالبوت', value: 'owners_list', emoji: '👥' },
        { label: 'تفعيل/تعطيل الامبيد', description: 'لتفعيل او تعطيل الامبيد في ردود البوت', value: 'embed_toggle', emoji: '📋' },
        { label: 'تغيير لون الامبيد', description: 'لتغيير لون الامبيد في رسائل البوت', value: 'ecolor', emoji: '🎨' },
        { label: 'تفعيل/تعطيل الازرار', description: 'لتفعيل او تعطيل الازرار في البوت', value: 'buttons_toggle', emoji: '▶️' },
        { label: 'تفعيل/تعطيل التشغيل بالروم', description: 'لتفعيل او تعطيل التشغيل بشات الروم دون الأمر', value: 'playinvc_toggle', emoji: '🔊' },
        { label: 'تعديل اللغه', description: 'لتعديل اللغه في البوت', value: 'lang', emoji: '🌐' },
        { label: 'تعديل منصة التشغيل', description: 'لتعديل منصة التشغيل في البوت', value: 'platform', emoji: '📺' },
        { label: 'تعديل شات التشغيل', description: 'لتعديل شات استقبال اوامر التشغيل', value: 'chat_channel', emoji: '✈️' },
        { label: 'تعديل شات اللوق', description: 'لتعديل شات اللوق في البوت', value: 'log_channel', emoji: 'ℹ️' },
        { label: 'ازالة افتار البوت', description: 'لازالة افتار البوت وارجاعها الى صورة الدسكورد', value: 'remove_avatar', emoji: '👤' },
        { label: 'ازالة بنر البوت', description: 'لازالة بنر البوت وجعله بدون بنر', value: 'remove_banner', emoji: '🖼️' },
        { label: 'اعادة تشغيل البوت', description: 'لاعادة تشغيل البوت', value: 'restart_bot', emoji: '🔄' }
      )
  );
}

function buildVipCancelButton() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('vip-cancel')
      .setLabel('الغاء')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('❌')
  );
}

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  if (message.guild) {
    const allowed = await enforceGuildPolicyForGuild(message.guild, 'message');
    if (!allowed) return;
  }

  // Handle pending avatar change
  if (pendingAvatarChange.get(message.author.id)) {
    const attachment = message.attachments.first();
    const urlInContent = message.content.match(/https?:\/\/\S+/)?.[0];

    const imageUrl = attachment?.url || urlInContent;

    if (!imageUrl) {
      await message.reply('أرسل صورة (كمرفق) أو رابط مباشر للصورة لتعيينها كأفتار للبوت.');
      return;
    }

    try {
      await client.user.setAvatar(imageUrl);
      pendingAvatarChange.delete(message.author.id);
      await message.reply('تم تغيير أفتار البوت بنجاح.');
    } catch (err) {
      console.error(err);
      pendingAvatarChange.delete(message.author.id);
      await message.reply('ما قدرت أغيّر أفتار البوت، تأكد أن الرابط صورة مباشرة أو جرّب صورة أخرى.');
    }
    return;
  }

  // Handle pending banner change
  if (pendingBannerChange.get(message.author.id)) {
    const attachment = message.attachments.first();
    const urlInContent = message.content.match(/https?:\/\/\S+/)?.[0];
    const imageUrl = attachment?.url || urlInContent;
    if (!imageUrl) {
      await message.reply('أرسل صورة (كمرفق) أو رابط مباشر للصورة لتعيينها كبنر للبوت.');
      return;
    }
    try {
      await client.user.setBanner(imageUrl);
      pendingBannerChange.delete(message.author.id);
      await message.reply('تم تغيير بنر البوت بنجاح.');
    } catch (err) {
      console.error(err);
      pendingBannerChange.delete(message.author.id);
      await message.reply('ما قدرت أغيّر بنر البوت (تأكد أن الحساب يدعم البنر ورابط الصورة صحيح).');
    }
    return;
  }

  // Music: ش ... (بدون منشن)
  const raw = message.content.trim();
  const mentionCommandText = getMentionCommand(message);
  if (raw.startsWith('ش')) {
    const query = raw.slice('ش'.length).trim();
    if (!query) return;

    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) return;

    let vc = voiceConnections.get(message.guild.id);
    const guildId = message.guild.id;
    // في وضع تعدد البوتات: لا تجعل كل البوتات تدخل تلقائياً عند "ش".
    // البوت الذي تم إحضاره مسبقاً بـ @البوت come هو فقط الذي يرد على "ش".
    if (!vc) return;
    if (vc && !isMusicCommandAllowedInCurrentRoom(message, vc)) return;
    if (!vc.textChannel) vc.textChannel = message.channel;

    try {
      let videoUrl;
      let videoTitle;
      const isYoutubeVideoUrl =
        /^(https?:\/\/)?(www\.)?(youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/)/i.test(query.trim());
      if (isYoutubeVideoUrl) {
        videoUrl = query.trim();
        videoTitle = 'مقطع';
      } else {
        const results = await yts(query);
        const videos = results.videos;
        if (!videos || videos.length === 0) return;
        const first = videos[0];
        videoUrl = first.url;
        videoTitle = first.title || 'مقطع';
      }
      if (!videoUrl || typeof videoUrl !== 'string') return;
      vc.lastUrl = videoUrl;
      vc.lastTitle = videoTitle;
      vc.textChannel = message.channel;
      vc.lastRequestedBy = message.author.tag || message.author.username;

      await playUrlInGuild(guildId, videoUrl, videoTitle, message.channel, vc.lastRequestedBy, true, message);
      return;
    } catch (err) {
      return;
    }
  }

  // أوامر بدون منشن: س / تكرار — ردود بالإيموجي
  const rawLower = message.content.trim().toLowerCase();
  if (rawLower === 'اعاده' || rawLower === 'اعادة' || rawLower === 'replay' || rawLower === 'restart') {
    const vc = voiceConnections.get(message.guild.id);
    if (!vc?.lastUrl) return;
    if (!isMusicCommandAllowedInCurrentRoom(message, vc)) return;
    vc._justStopped = true;
    try { vc.player.stop(); } catch (_) {}
    const requestedBy = message.author.tag || message.author.username;
    vc.lastRequestedBy = requestedBy;
    const ok = await playUrlInGuild(
      message.guild.id,
      vc.lastUrl,
      vc.lastTitle || 'مقطع',
      vc.textChannel || message.channel,
      requestedBy,
      false,
      null
    );
    return message.react(ok ? '🔁' : '❌').catch(() => {});
  }
  if (rawLower === 'س') {
    const vc = voiceConnections.get(message.guild.id);
    if (!vc) return;
    if (!isMusicCommandAllowedInCurrentRoom(message, vc)) return;
    vc._justStopped = true;
    vc.player.stop();
    return message.react('⏹️').catch(() => {});
  }
  if (rawLower === 'تكرار' || rawLower === 'repeat') {
    const vc = voiceConnections.get(message.guild.id);
    if (!vc) return;
    if (!isMusicCommandAllowedInCurrentRoom(message, vc)) return;
    vc.repeat = !vc.repeat;
    const emoji = vc.repeat ? '🔁' : '➡️';
    return message.react(emoji).catch(() => {});
  }

  // صوت — التحكم بالصوت (بدون منشن): صوت | صوت 100 | صوت 150 | صوت + | صوت -
  const voiceGuildId = message.guild?.id;
  const volMatch = message.content.trim().match(/^صوت\s*(.+)?$/i);
  if (volMatch) {
    const vcVol = voiceConnections.get(voiceGuildId);
    if (!vcVol) return;
    if (!isMusicCommandAllowedInCurrentRoom(message, vcVol)) return;
    const arg = (volMatch[1] || '').trim().toLowerCase();
    let newVol = typeof vcVol.volume === 'number' ? vcVol.volume : 1;
    if (arg === '+' || arg === 'زود' || arg === 'اعلى') {
      newVol = Math.min(2, newVol + 0.2);
    } else if (arg === '-' || arg === 'قلل' || arg === 'اخفض') {
      newVol = Math.max(0.2, newVol - 0.2);
    } else if (arg) {
      const num = parseInt(arg, 10);
      if (!Number.isNaN(num) && num >= 20 && num <= 200) newVol = num / 100;
      else return;
    }
    vcVol.volume = newVol;
    setGuildConfig(voiceGuildId, 'volume', newVol);
    // تطبيق الصوت فوراً على التشغيل الحالي إن وُجد
    const res = vcVol.player?.state?.resource;
    if (res && typeof res.volume?.setVolume === 'function') res.volume.setVolume(newVol);
    return message.reply(`🔊 الصوت: **${Math.round(newVol * 100)}%**`).catch(() => message.react('✅').catch(() => {}));
  }

  // أوامر تحتاج منشن (@البوت ...)
  const cmd = mentionCommandText;
  if (cmd === null) return;

  const mentionText = cmd.trim();
  const parts = mentionText ? mentionText.split(/\s+/) : [];
  const command = (parts[0] || '').toLowerCase();
  const args = parts.slice(1);
  const guildId = message.guild?.id;
  const g = guildId ? getGuildConfig(guildId) : {};

  // help → رد في القناة (للرد "Only you can see this" في نفس الشات استخدم /help)
  if (!command || command === 'help' || command === 'h' || command === 'commands') {
    const payload = buildHelpMessagePayload(message.author.id, 0);
    await message.reply(payload);
    return;
  }

  // VIP → لوحة إعدادات البوت (مع زر الغاء + إغلاق بعد دقيقة)
  if (command === 'vip') {
    if (!isOwner(message.author.id, guildId, message.guild)) {
      return message.react('❌').catch(() => {});
    }
    const embed = buildVipSettingsEmbed(message.author);
    const rowSelect = buildVipSelectMenu();
    const rowCancel = buildVipCancelButton();
    const sent = await message.reply({ embeds: [embed], components: [rowSelect, rowCancel] });
    setTimeout(async () => {
      try {
        const msg = await message.channel.messages.fetch(sent.id);
        if (msg?.components?.length) await msg.edit({ components: [] });
      } catch (_) {}
    }, 60000);
    return;
  }

  // setname / sn → تغيير اسم البوت في هذا السيرفر فقط (لقب/نيك نيم)
  if (command === 'setname' || command === 'sn') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.react('❌').catch(() => {});
    const name = args.join(' ').trim() || null;
    if (!name) return message.react('❌').catch(() => {});
    try {
      const me = message.guild.members.me;
      if (me) await me.setNickname(name);
      setGuildConfig(guildId, 'nickname', name); // حفظ للسيرفر
      await message.react('✅').catch(() => {});
    } catch (e) {
      await message.react('❌').catch(() => {});
    }
    return;
  }

  // setavatar / sa → يطلب صورة ثم تغيير أفتار (نفس VIP)
  if (command === 'setavatar' || command === 'sa') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.reply( 'مخصص للأونرات فقط.');
    pendingAvatarChange.set(message.author.id, true);
    await message.reply( 'أرسل الآن **صورة** (مرفق أو رابط) لتغيير أفتار البوت.');
    return;
  }

  // setgame / sg → تغيير حالة البوت (Playing/Watching/...)
  if (command === 'setgame' || command === 'sg') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.reply( 'مخصص للأونرات فقط.');
    const text = args.join(' ').trim() || 'Nothing';
    try {
      await client.user.setActivity(text, { type: ActivityType.Playing });
      await message.reply( `تم تعيين الحالة: **${text}**`);
    } catch (e) {
      await message.reply( 'ما قدرت أغير الحالة.');
    }
    return;
  }

  // setserver → تغيير اسم البوت في السيرفر (لقب) — نفس setname
  if (command === 'setserver') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.react('❌').catch(() => {});
    const nick = args.join(' ').trim() || null;
    try {
      const me = message.guild.members.me;
      if (me) await me.setNickname(nick);
      setGuildConfig(guildId, 'nickname', nick);
      await message.react('✅').catch(() => {});
    } catch (e) {
      await message.react('❌').catch(() => {});
    }
    return;
  }

  // addowner → إضافة أونر (الشخص المنشنت مو منشنت البوت) — رد برياكشن
  if (command === 'addowner') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.react('❌').catch(() => {});
    // استبعاد البوت: نأخذ المستخدم المنشنت الذي ليس البوت
    const idFromArg = args[0] ? args[0].replace(/[<@!>]/g, '') : null;
    const target = message.mentions.users.filter(u => u.id !== client.user.id).first() || (idFromArg ? { id: idFromArg } : null);
    if (!target?.id) return message.react('❌').catch(() => {});
    const owners = Array.isArray(g.owners) ? [...g.owners] : [];
    if (owners.includes(target.id)) return message.react('ℹ️').catch(() => {});
    owners.push(target.id);
    setGuildConfig(guildId, 'owners', owners);
    await message.react('✅').catch(() => {});
    return;
  }

  // removeowner → إزالة أونر — رد برياكشن
  if (command === 'removeowner') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.react('❌').catch(() => {});
    const target = message.mentions.users.filter(u => u.id !== client.user.id).first() || (args[0] ? { id: args[0].replace(/[<@!>]/g, '') } : null);
    if (!target?.id) return message.react('❌').catch(() => {});
    const owners = (Array.isArray(g.owners) ? g.owners : []).filter((id) => id !== target.id);
    setGuildConfig(guildId, 'owners', owners);
    await message.react('✅').catch(() => {});
    return;
  }

  // owners → عرض قائمة أونرات هذا السيرفر فقط (للرد الخاص استخدم /owners)
  if (command === 'owners') {
    const guildOwners = Array.isArray(g.owners) && g.owners.length ? g.owners.map((id) => `<@${id}>`).join(', ') : '—';
    const text = `**أونرات هذا السيرفر:** ${guildOwners}\n_لإضافة أونر: \`@البوت addowner @المستخدم\`_`;
    await message.reply(text);
    return;
  }

  // setup → تثبيت البوت بالروم + تغيير اسمه لاسم الروم
  if (command === 'setup') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.reply( 'مخصص للأونرات فقط.');
    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) return message.reply( 'ادخل روم صوتي أولاً ثم استخدم الأمر.');
    try {
      const existingVc = voiceConnections.get(voiceChannel.guild.id);
      if (existingVc) {
        try { existingVc.player.stop(); } catch (_) {}
        try { existingVc.connection.destroy(); } catch (_) {}
        voiceConnections.delete(voiceChannel.guild.id);
      }

      const connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: voiceChannel.guild.id,
        adapterCreator: voiceChannel.guild.voiceAdapterCreator,
        selfDeaf: true,
      });
      const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
      const gid = voiceChannel.guild.id;
      const gSetup = getGuildConfig(gid);
      const savedVolSetup = normalizeVolume(gSetup.volume, 1);
      const vc = { connection, player, repeat: false, lastUrl: null, lastTitle: null, textChannel: null, lastRequestedBy: null, volume: savedVolSetup };
      player.on('stateChange', (oldState, newState) => {
        if (newState.status === AudioPlayerStatus.Idle && oldState.status === AudioPlayerStatus.Playing) {
          const v = voiceConnections.get(gid);
          if (v && v.repeat && v.lastUrl && !v._justStopped) {
            playUrlInGuild(gid, v.lastUrl, v.lastTitle, v.textChannel, v.lastRequestedBy, false)
              .catch((err) => console.warn('repeat play failed:', err?.message || err));
          }
          if (v) v._justStopped = false;
        }
      });
      player.on('error', (err) => {
        console.error('Audio player error (setup):', err.message);
      });
      connection.subscribe(player);
      voiceConnections.set(gid, vc);
      connection.on('stateChange', (_, newState) => {
        if (newState.status === VoiceConnectionStatus.Destroyed) {
          voiceConnections.delete(gid);
          updatePresence();
        }
      });

      const readySetup = await ensureVoiceConnectionReady(connection, 10_000, 2);
      if (!readySetup) {
        try { player.stop(); } catch (_) {}
        try { connection.destroy(); } catch (_) {}
        voiceConnections.delete(gid);
        updatePresence();
        return message.reply('تعذر تثبيت اتصال الصوت أثناء setup. تأكد من صلاحيات **Connect/Speak** ثم أعد المحاولة.');
      }

      const me = message.guild.members.me;
      if (me) await me.setNickname(voiceChannel.name).catch(() => {});
      setGuildConfig(gid, 'nickname', voiceChannel.name);
      await message.react('✅').catch(() => {});
    } catch (e) {
      await message.react('❌').catch(() => {});
    }
    return;
  }

  // prefix → تغيير البادئة (لهذا السيرفر فقط)
  if (command === 'prefix') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.reply('مخصص للأونرات فقط.');
    const newPrefix = (args[0] || '').trim() || null;
    setGuildConfig(guildId, 'prefix', newPrefix);
    await message.react('✅').catch(() => message.reply(`تم تعيين البادئة: **${newPrefix || '(بدون)'}**`));
    return;
  }

  // lang → تغيير لغة البوت
  if (command === 'lang') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.reply('مخصص للأونرات فقط.');
    const lang = (args[0] || '').toLowerCase().trim();
    if (!['ar', 'en'].includes(lang)) return message.reply('استخدم: `@البوت lang ar` أو `@البوت lang en`');
    setGuildConfig(guildId, 'lang', lang);
    await message.react('✅').catch(() => message.reply(`تم تعيين اللغة: **${lang}**`));
    return;
  }

  // embed → تفعيل/تعطيل الامبيد
  if (command === 'embed') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.reply('مخصص للأونرات فقط.');
    const next = !g.embed;
    setGuildConfig(guildId, 'embed', next);
    await message.react('✅').catch(() => message.reply(`الامبيد: **${next ? 'مفعّل' : 'معطّل'}**`));
    return;
  }

  // buttons → تفعيل/تعطيل الأزرار
  if (command === 'buttons') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.reply('مخصص للأونرات فقط.');
    const nextVal = g.buttons === undefined ? false : !g.buttons;
    setGuildConfig(guildId, 'buttons', nextVal);
    await message.react('✅').catch(() => message.reply(`الأزرار: **${nextVal ? 'مفعّلة' : 'معطّلة'}**`));
    return;
  }

  // playinvc → تفعيل/تعطيل التشغيل بالروم الصوتي
  if (command === 'playinvc') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.reply('مخصص للأونرات فقط.');
    const next = g.playinvc === undefined ? true : !g.playinvc;
    setGuildConfig(guildId, 'playinvc', next);
    await message.react('✅').catch(() => message.reply(`التشغيل بالروم الصوتي: **${next ? 'مفعّل' : 'معطّل'}**`));
    return;
  }

  // ecolor → تغيير لون الامبيد
  if (command === 'ecolor') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.reply('مخصص للأونرات فقط.');
    const hex = (args[0] || '').trim().replace(/^#/, '');
    if (!hex || !/^[0-9A-Fa-f]{6}$/.test(hex)) return message.reply('استخدم: `@البوت ecolor #RRGGBB` مثل `#5865F2`');
    setGuildConfig(guildId, 'ecolor', parseInt(hex, 16));
    await message.react('✅').catch(() => message.reply(`تم تعيين لون الامبيد: **#${hex}**`));
    return;
  }

  // chat → تحديد شات الأوامر
  if (command === 'chat') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.reply( 'مخصص للأونرات فقط.');
    const ch = message.mentions.channels.first() || (args[0] === '0' || args[0] === 'off' ? { id: null } : null);
    setGuildConfig(guildId, 'chatChannelId', ch?.id || null);
    await message.reply( ch?.id ? `شات الأوامر: <#${ch.id}>` : 'شات الأوامر: أي شات.');
    return;
  }

  // platform → منصة التشغيل
  if (command === 'platform') {
    if (!isOwner(message.author.id, guildId, message.guild)) return message.reply( 'مخصص للأونرات فقط.');
    const platform = (args[0] || 'youtube').toLowerCase().trim();
    setGuildConfig(guildId, 'platform', platform);
    await message.reply( `منصة التشغيل: **${platform}**`);
    return;
  }

  // صوت (مع منشن): التحكم بالصوت
  if (command === 'صوت' || command === 'volume' || command === 'vol') {
    const vcVol = voiceConnections.get(guildId);
    if (!vcVol) return message.react('❌').catch(() => {});
    if (!isMusicCommandAllowedInCurrentRoom(message, vcVol)) return;
    const arg = (args[0] || '').trim().toLowerCase();
    let newVol = typeof vcVol.volume === 'number' ? vcVol.volume : 1;
    if (arg === '+' || arg === 'زود' || arg === 'اعلى') {
      newVol = Math.min(2, newVol + 0.2);
    } else if (arg === '-' || arg === 'قلل' || arg === 'اخفض') {
      newVol = Math.max(0.2, newVol - 0.2);
    } else if (arg) {
      const num = parseInt(arg, 10);
      if (!Number.isNaN(num) && num >= 20 && num <= 200) newVol = num / 100;
      else return message.react('❌').catch(() => {});
    }
    vcVol.volume = newVol;
    setGuildConfig(guildId, 'volume', newVol);
    // تطبيق الصوت فوراً على التشغيل الحالي إن وُجد
    const resMention = vcVol.player?.state?.resource;
    if (resMention && typeof resMention.volume?.setVolume === 'function') resMention.volume.setVolume(newVol);
    return message.reply(`🔊 الصوت: **${Math.round(newVol * 100)}%**`).catch(() => message.react('✅').catch(() => {}));
  }

  // Voice: come / leave
  if (command === 'come') {
    const existingVc = voiceConnections.get(message.guild.id);
    if (existingVc && !isMusicCommandAllowedInCurrentRoom(message, existingVc)) return;

    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) {
      return message.reply('ادخل روم صوتي أولاً ثم استخدم الأمر.');
    }

    if (existingVc) {
      const currentBotChannelId = getBotVoiceChannelId(existingVc);
      if (currentBotChannelId === voiceChannel.id) {
        existingVc.textChannel = message.channel;
        const readyExisting = await ensureVoiceConnectionReady(existingVc.connection, 10_000, 1);
        if (!readyExisting) {
          try { existingVc.player.stop(); } catch (_) {}
          try { existingVc.connection.destroy(); } catch (_) {}
          voiceConnections.delete(message.guild.id);
          updatePresence();
          return message.reply('الاتصال الصوتي الحالي غير مستقر. جرّب الأمر `come` مرة ثانية.');
        }
        return message.react('✅').catch(() => {});
      }
      try { existingVc.player.stop(); } catch (_) {}
      try { existingVc.connection.destroy(); } catch (_) {}
      voiceConnections.delete(message.guild.id);
    }

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: voiceChannel.guild.id,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });

    const player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
      },
    });

    const guildId = voiceChannel.guild.id;
    const g = getGuildConfig(guildId);
    const savedVol = normalizeVolume(g.volume, 1);
    const vc = { connection, player, repeat: false, lastUrl: null, lastTitle: null, textChannel: message.channel, lastRequestedBy: null, volume: savedVol };

    player.on('stateChange', (oldState, newState) => {
      if (newState.status === AudioPlayerStatus.Idle && oldState.status === AudioPlayerStatus.Playing) {
        const v = voiceConnections.get(guildId);
        if (v && v.repeat && v.lastUrl && !v._justStopped) {
          playUrlInGuild(guildId, v.lastUrl, v.lastTitle, v.textChannel, v.lastRequestedBy, false)
            .catch((err) => console.warn('repeat play failed:', err?.message || err));
        }
        if (v) v._justStopped = false;
      }
    });
    player.on('error', (err) => {
      console.error('Audio player error (come):', err.message);
    });

    connection.subscribe(player);
    voiceConnections.set(guildId, vc);
    connection.on('stateChange', (_, newState) => {
      if (newState.status === VoiceConnectionStatus.Destroyed) {
        voiceConnections.delete(guildId);
        updatePresence();
      }
    });

    const ready = await ensureVoiceConnectionReady(connection, 10_000, 2);
    if (!ready) {
      try { player.stop(); } catch (_) {}
      try { connection.destroy(); } catch (_) {}
      voiceConnections.delete(guildId);
      updatePresence();
      return message.reply('تعذر دخول الروم الصوتي. تأكد من صلاحيات **Connect/Speak** للبوت ثم جرّب مرة ثانية.');
    }

    // دخول الروم بدون رد نصي — رياكشن فقط
    await message.react('✅').catch(() => {});
    updatePresence();
    return;
  }

  if (command === 'leave') {
    const vc = voiceConnections.get(message.guild.id);
    if (vc && !isMusicCommandAllowedInCurrentRoom(message, vc)) return;
    if (vc) {
      vc.player.stop();
      vc.connection.destroy();
      voiceConnections.delete(message.guild.id);
      updatePresence();
      return message.react('👋').catch(() => {});
    }
    return message.react('❌').catch(() => {});
  }

  if (command === 'س') {
    const vc = voiceConnections.get(message.guild.id);
    if (!vc) return message.react('❌').catch(() => {});
    if (!isMusicCommandAllowedInCurrentRoom(message, vc)) return;
    vc._justStopped = true;
    vc.player.stop();
    return message.react('⏹️').catch(() => {});
  }

  if (command === 'تكرار' || command === 'repeat') {
    const vc = voiceConnections.get(message.guild.id);
    if (!vc) return message.react('❌').catch(() => {});
    if (!isMusicCommandAllowedInCurrentRoom(message, vc)) return;
    vc.repeat = !vc.repeat;
    const emoji = vc.repeat ? '🔁' : '➡️';
    return message.react(emoji).catch(() => {});
  }
});

// Handle select menu + Cancel button for VIP settings + أوامر Slash (الرد "Only you can see this" في نفس الشات)
client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.guild) {
    const allowed = await enforceGuildPolicyForGuild(interaction.guild, 'interaction');
    if (!allowed) return;
  }

  // أوامر Slash — الرد ephemeral (فقط من استخدم الأمر يشوفه في نفس الشات)
  if (interaction.isChatInputCommand()) {
    const guildId = interaction.guild?.id;
    const g = guildId ? getGuildConfig(guildId) : {};
    const ephemeral = { flags: MessageFlags.Ephemeral };

    if (interaction.commandName === 'help') {
      const payload = buildHelpMessagePayload(interaction.user.id, 0);
      return interaction.reply({ ...payload, ...ephemeral });
    }
    if (interaction.commandName === 'owners') {
      const guildOwners = Array.isArray(g.owners) && g.owners.length ? g.owners.map((id) => `<@${id}>`).join(', ') : '—';
      return interaction.reply({
        content: `**أونرات هذا السيرفر:** ${guildOwners}\n_لإضافة أونر: \`@البوت addowner @المستخدم\`_`,
        ...ephemeral,
      });
    }
    if (interaction.commandName === 'vip') {
      if (!isOwner(interaction.user.id, guildId, interaction.guild)) {
        return interaction.reply({ content: 'هذا الأمر للأونرات فقط.', ...ephemeral });
      }
      const embed = buildVipSettingsEmbed(interaction.user);
      const rowSelect = buildVipSelectMenu();
      const rowCancel = buildVipCancelButton();
      return interaction.reply({ embeds: [embed], components: [rowSelect, rowCancel], ...ephemeral });
    }
    return;
  }

  // أزرار صفحات help
  if (interaction.isButton() && interaction.customId.startsWith('help-nav:')) {
    const [, ownerId, pageRaw] = interaction.customId.split(':');
    if (ownerId && ownerId !== interaction.user.id) {
      return interaction.reply({
        content: 'هذا الدليل يخص الشخص اللي طلبه. اكتب `@البوت help` لفتح نسخة خاصة في نفس الشات.',
        flags: MessageFlags.Ephemeral,
      });
    }
    const nextPage = Number.parseInt(pageRaw, 10);
    const payload = buildHelpMessagePayload(ownerId || interaction.user.id, Number.isNaN(nextPage) ? 0 : nextPage);
    return interaction.update(payload);
  }

  // زر الغاء: إيقاف التفاعل وإزالة القائمة والأزرار
  if (interaction.isButton() && interaction.customId === 'vip-cancel') {
    if (!isOwner(interaction.user.id, interaction.guild?.id, interaction.guild)) {
      return interaction.reply({ content: 'للأونرات فقط.', flags: MessageFlags.Ephemeral });
    }
    try {
      await interaction.message.edit({ components: [] });
      await interaction.reply({ content: 'تم الإلغاء.', flags: MessageFlags.Ephemeral });
    } catch (e) {
      await interaction.reply({ content: 'تم الإلغاء.', flags: MessageFlags.Ephemeral }).catch(() => {});
    }
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'bot-settings-select') {
    if (!isOwner(interaction.user.id, interaction.guild?.id, interaction.guild)) {
      return interaction.reply({ content: 'للأونرات فقط.', flags: MessageFlags.Ephemeral });
    }

    const choice = interaction.values[0];
    const guildId = interaction.guild?.id;
    const g = guildId ? getGuildConfig(guildId) : {};

    if (choice === 'name') {
      const modal = new ModalBuilder()
        .setCustomId('bot-name-modal')
        .setTitle('تغيير اسم البوت');

      const input = new TextInputBuilder()
        .setCustomId('bot-name-input')
        .setLabel('اكتب الاسم الجديد')
        .setStyle(TextInputStyle.Short)
        .setMaxLength(32)
        .setRequired(true);

      modal.addComponents(new ActionRowBuilder().addComponents(input));

      await interaction.showModal(modal);
    } else if (choice === 'avatar') {
      pendingAvatarChange.set(interaction.user.id, true);
      return interaction.reply({
        content: 'أرسل رابط صورة أو ارفع صورة — الأفتار يتغير لجميع السيرفرات (ديسكورد لا يدعم لكل سيرفر لوحده).',
        flags: MessageFlags.Ephemeral,
      });
    } else if (choice === 'banner') {
      pendingBannerChange.set(interaction.user.id, true);
      return interaction.reply({
        content: 'أرسل رابط صورة أو ارفع صورة — البنر يتغير لجميع السيرفرات (ديسكورد لا يدعم لكل سيرفر لوحده).',
        flags: MessageFlags.Ephemeral,
      });
    } else if (choice === 'activity') {
      const modal = new ModalBuilder()
        .setCustomId('bot-activity-modal')
        .setTitle('تغيير حالة اللعب');

      const typeInput = new TextInputBuilder()
        .setCustomId('bot-activity-type')
        .setLabel('نوع الحالة (playing/streaming/…)')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      const textInput = new TextInputBuilder()
        .setCustomId('bot-activity-text')
        .setLabel('نص الحالة')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      modal.addComponents(
        new ActionRowBuilder().addComponents(typeInput),
        new ActionRowBuilder().addComponents(textInput)
      );

      await interaction.showModal(modal);
    } else if (choice === 'status') {
      const modal = new ModalBuilder()
        .setCustomId('bot-status-modal')
        .setTitle('تغيير حالة البوت');

      const statusInput = new TextInputBuilder()
        .setCustomId('bot-status-input')
        .setLabel('Online / Idle / DnD / Invisible')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      modal.addComponents(new ActionRowBuilder().addComponents(statusInput));

      await interaction.showModal(modal);
    } else if (choice === 'owners_manage') {
      await interaction.reply({
        content: 'لإضافة أونر: `@البوت addowner @الشخص`\nلإزالة أونر: `@البوت removeowner @الشخص`',
        flags: MessageFlags.Ephemeral,
      });
    } else if (choice === 'owners_list') {
      const guildOwners = Array.isArray(g.owners) && g.owners.length ? g.owners.map((id) => `<@${id}>`).join(', ') : '—';
      await interaction.reply({
        content: `**أونرات هذا السيرفر:** ${guildOwners}\n_لإضافة أونر: \`@البوت addowner @المستخدم\`_`,
        flags: MessageFlags.Ephemeral,
      });
    } else if (choice === 'embed_toggle') {
      const next = !g.embed;
      setGuildConfig(guildId, 'embed', next);
      await interaction.reply({ content: `الامبيد: **${next ? 'مفعّل' : 'معطّل'}**`, flags: MessageFlags.Ephemeral });
    } else if (choice === 'ecolor') {
      const modal = new ModalBuilder()
        .setCustomId('vip-ecolor-modal')
        .setTitle('تغيير لون الامبيد');
      const input = new TextInputBuilder()
        .setCustomId('vip-ecolor-input')
        .setLabel('لون بصيغة #RRGGBB (مثل #5865F2)')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(input));
      await interaction.showModal(modal);
    } else if (choice === 'buttons_toggle') {
      const nextVal = g.buttons === undefined ? false : !g.buttons;
      setGuildConfig(guildId, 'buttons', nextVal);
      await interaction.reply({ content: `الأزرار: **${nextVal ? 'مفعّلة' : 'معطّلة'}**`, flags: MessageFlags.Ephemeral });
    } else if (choice === 'playinvc_toggle') {
      const next = g.playinvc === undefined ? true : !g.playinvc;
      setGuildConfig(guildId, 'playinvc', next);
      await interaction.reply({ content: `التشغيل بالروم الصوتي: **${next ? 'مفعّل' : 'معطّل'}**`, flags: MessageFlags.Ephemeral });
    } else if (choice === 'lang') {
      const modal = new ModalBuilder()
        .setCustomId('vip-lang-modal')
        .setTitle('تعديل لغة البوت');
      const input = new TextInputBuilder()
        .setCustomId('vip-lang-input')
        .setLabel('اكتب ar أو en')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(input));
      await interaction.showModal(modal);
    } else if (choice === 'platform') {
      const modal = new ModalBuilder()
        .setCustomId('vip-platform-modal')
        .setTitle('تعديل منصة التشغيل');
      const input = new TextInputBuilder()
        .setCustomId('vip-platform-input')
        .setLabel('مثال: youtube')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(input));
      await interaction.showModal(modal);
    } else if (choice === 'chat_channel') {
      await interaction.reply({
        content: 'استخدم: `@البوت chat #قناة` لتعديل شات استقبال أوامر التشغيل.',
        flags: MessageFlags.Ephemeral,
      });
    } else if (choice === 'log_channel') {
      const modal = new ModalBuilder()
        .setCustomId('vip-logchannel-modal')
        .setTitle('تعديل شات اللوق');
      const input = new TextInputBuilder()
        .setCustomId('vip-logchannel-input')
        .setLabel('معرّف القناة (Channel ID) أو اكتب 0 للإلغاء')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(input));
      await interaction.showModal(modal);
    } else if (choice === 'remove_avatar') {
      try {
        await client.user.setAvatar(null);
        await interaction.reply({ content: 'تم إزالة أفتار البوت.', flags: MessageFlags.Ephemeral });
      } catch (e) {
        await interaction.reply({ content: 'ما قدرت أزيل الأفتار.', flags: MessageFlags.Ephemeral });
      }
    } else if (choice === 'remove_banner') {
      try {
        await client.user.setBanner(null);
        await interaction.reply({ content: 'تم إزالة بنر البوت.', flags: MessageFlags.Ephemeral });
      } catch (e) {
        await interaction.reply({
          content: 'ديسكورد حالياً لا يسمح بإزالة البنر عبر الـ API أو الحساب لا يدعم البنر.',
          flags: MessageFlags.Ephemeral,
        });
      }
    } else if (choice === 'restart_bot') {
      await interaction.reply({ content: 'جاري إعادة تشغيل البوت...', flags: MessageFlags.Ephemeral });
      restartPendingChannelId = interaction.channelId;
      voiceConnections.forEach((vc) => {
        try { vc.connection.destroy(); } catch (_) {}
      });
      voiceConnections.clear();
      const token = process.env.BOT_TOKEN;
      if (token) {
        client.destroy();
        setTimeout(() => client.login(token), 200);
      }
    }
  }

  // Handle modals
  if (interaction.isModalSubmit()) {
    if (!isOwner(interaction.user.id, interaction.guild?.id, interaction.guild)) {
      return interaction.reply({ content: 'للأونرات فقط.', flags: MessageFlags.Ephemeral });
    }

    if (interaction.customId === 'bot-name-modal') {
      const newName = interaction.fields.getTextInputValue('bot-name-input');
      const guildId = interaction.guild?.id;
      try {
        const me = interaction.guild?.members?.me;
        if (me) await me.setNickname(newName);
        if (guildId) setGuildConfig(guildId, 'nickname', newName);
        await interaction.reply({ content: `تم تغيير لقب البوت في هذا السيرفر إلى: **${newName}**`, flags: MessageFlags.Ephemeral });
      } catch (err) {
        await interaction.reply({ content: 'ما قدرت أغير اللقب (صلاحيات السيرفر).', flags: MessageFlags.Ephemeral });
      }
    } else if (interaction.customId === 'bot-activity-modal') {
      const typeRaw = interaction.fields.getTextInputValue('bot-activity-type').toLowerCase();
      const text = interaction.fields.getTextInputValue('bot-activity-text');

      let type;
      if (typeRaw.startsWith('play')) type = 0; // Playing
      else if (typeRaw.startsWith('stream')) type = 1; // Streaming
      else if (typeRaw.startsWith('listen')) type = 2; // Listening
      else if (typeRaw.startsWith('watch')) type = 3; // Watching
      else type = 0;

      try {
        await client.user.setActivity(text, { type });
        await interaction.reply({ content: 'تم تحديث حالة البوت.', flags: MessageFlags.Ephemeral });
      } catch (err) {
        console.error(err);
        await interaction.reply({ content: 'حصل خطأ أثناء تحديث حالة البوت.', flags: MessageFlags.Ephemeral });
      }
    } else if (interaction.customId === 'bot-status-modal') {
      const statusRaw = interaction.fields.getTextInputValue('bot-status-input').toLowerCase();
      let status = 'online';
      if (statusRaw.startsWith('idle')) status = 'idle';
      else if (statusRaw.startsWith('dnd')) status = 'dnd';
      else if (statusRaw.startsWith('invis')) status = 'invisible';

      try {
        await client.user.setStatus(status);
        await interaction.reply({ content: 'تم تحديث حالة البوت.', flags: MessageFlags.Ephemeral });
      } catch (err) {
        console.error(err);
        await interaction.reply({ content: 'حصل خطأ أثناء تحديث حالة البوت.', flags: MessageFlags.Ephemeral });
      }
    } else if (interaction.customId === 'vip-ecolor-modal') {
      const guildId = interaction.guild?.id;
      if (!guildId) return interaction.reply({ content: 'لا يمكن تنفيذ هذا هنا.', flags: MessageFlags.Ephemeral });
      const hex = (interaction.fields.getTextInputValue('vip-ecolor-input') || '').trim().replace(/^#/, '');
      if (!hex || !/^[0-9A-Fa-f]{6}$/.test(hex)) {
        return interaction.reply({ content: 'اكتب لون بصيغة #RRGGBB مثل #5865F2', flags: MessageFlags.Ephemeral });
      }
      setGuildConfig(guildId, 'ecolor', parseInt(hex, 16));
      await interaction.reply({ content: `تم تعيين لون الامبيد: **#${hex}**`, flags: MessageFlags.Ephemeral });
    } else if (interaction.customId === 'vip-lang-modal') {
      const guildId = interaction.guild?.id;
      if (!guildId) return interaction.reply({ content: 'لا يمكن تنفيذ هذا هنا.', flags: MessageFlags.Ephemeral });
      const lang = (interaction.fields.getTextInputValue('vip-lang-input') || '').toLowerCase().trim();
      if (!['ar', 'en'].includes(lang)) {
        return interaction.reply({ content: 'اكتب ar أو en فقط.', flags: MessageFlags.Ephemeral });
      }
      setGuildConfig(guildId, 'lang', lang);
      await interaction.reply({ content: `تم تعيين اللغة: **${lang}**`, flags: MessageFlags.Ephemeral });
    } else if (interaction.customId === 'vip-platform-modal') {
      const guildId = interaction.guild?.id;
      if (!guildId) return interaction.reply({ content: 'لا يمكن تنفيذ هذا هنا.', flags: MessageFlags.Ephemeral });
      const platform = (interaction.fields.getTextInputValue('vip-platform-input') || 'youtube').toLowerCase().trim();
      setGuildConfig(guildId, 'platform', platform);
      await interaction.reply({ content: `تم تعيين منصة التشغيل: **${platform}**`, flags: MessageFlags.Ephemeral });
    } else if (interaction.customId === 'vip-logchannel-modal') {
      const guildId = interaction.guild?.id;
      if (!guildId) return interaction.reply({ content: 'لا يمكن تنفيذ هذا هنا.', flags: MessageFlags.Ephemeral });
      const raw = (interaction.fields.getTextInputValue('vip-logchannel-input') || '').trim();
      const channelId = raw === '0' || raw === '' ? null : raw;
      setGuildConfig(guildId, 'logChannelId', channelId);
      await interaction.reply({
        content: channelId ? `تم تعيين شات اللوق: <#${channelId}>` : 'تم إلغاء شات اللوق.',
        flags: MessageFlags.Ephemeral,
      });
    }
  }
});

// خادم HTTP بسيط للهوستات التي تتطلب منفذ (مثل Render / Railway)
const PORT = process.env.PORT || 0;
if (PORT > 0) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Bot is running.');
  });
  server.listen(PORT, () => console.log(`HTTP server on port ${PORT}`));
}

// على الهوست: تأكد تلقائياً من وجود yt-dlp قبل تشغيل البوت
ensureYtdlpInstalledOnce();

const token = process.env.BOT_TOKEN;
if (!token) {
  console.error('خطأ: BOT_TOKEN غير موجود. ضعه في .env أو في متغيرات البيئة في الهوست.');
  process.exit(1);
}
client.login(token);
