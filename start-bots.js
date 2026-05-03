#!/usr/bin/env node
/**
 * تشغيل عدة بوتات من tokens.txt أو خانات .env
 * كل بوت يشغل في عملية منفصلة
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const TOKENS_FILE = path.join(__dirname, 'tokens.txt');
const INDEX_JS = path.join(__dirname, 'src', 'index.js');
const OWNER_TOKEN_PREFIX = 'OWNER_TOKEN_';
const SUB_BOT_TOKEN_PREFIX = 'SUB_BOT_TOKEN_';
const OWNER_ALLOWED_GUILDS_PREFIX = 'OWNER_ALLOWED_GUILDS_';
const SUB_ALLOWED_GUILD_PREFIX = 'SUB_ALLOWED_GUILD_';
const OWNER_TOKEN_SLOTS = 100;
const SUB_BOT_TOKEN_SLOTS = 200;
const BOT_ROLE_OWNER = 'owner';
const BOT_ROLE_SUBSCRIPTION = 'subscription';
const BOT_ROLE_GENERAL = 'general';
const BOT_ROLE_SINGLE = 'single';

function normalizeToken(raw) {
  const token = String(raw || '').trim();
  if (!token || token.length <= 50) return null;
  return token;
}

function normalizeGuildId(raw) {
  const guildId = String(raw || '').trim();
  if (!guildId) return null;
  if (!/^\d{17,21}$/.test(guildId)) return null;
  return guildId;
}

function parseGuildIds(raw) {
  if (!raw) return [];
  const unique = new Set();
  for (const item of String(raw).split(',')) {
    const guildId = normalizeGuildId(item);
    if (guildId) unique.add(guildId);
  }
  return [...unique];
}

function loadIndexedEnvEntries(prefix, count, role) {
  const entries = [];
  for (let i = 1; i <= count; i += 1) {
    const key = `${prefix}${String(i).padStart(3, '0')}`;
    const token = normalizeToken(process.env[key]);
    if (!token) continue;

    const entry = {
      token,
      role,
      slot: key,
      source: `.env:${key}`,
      allowedGuilds: [],
      allowedGuildId: null,
    };

    if (role === BOT_ROLE_OWNER) {
      const ownerAllowedKey = `${OWNER_ALLOWED_GUILDS_PREFIX}${String(i).padStart(3, '0')}`;
      entry.allowedGuilds = parseGuildIds(process.env[ownerAllowedKey]);
      entry.allowedGuildsKey = ownerAllowedKey;
    } else if (role === BOT_ROLE_SUBSCRIPTION) {
      const subAllowedKey = `${SUB_ALLOWED_GUILD_PREFIX}${String(i).padStart(3, '0')}`;
      entry.allowedGuildId = normalizeGuildId(process.env[subAllowedKey]);
      entry.allowedGuildIdKey = subAllowedKey;
    }

    entries.push(entry);
  }
  return entries;
}

function dedupeEntries(entries) {
  const priority = {
    [BOT_ROLE_GENERAL]: 0,
    [BOT_ROLE_SINGLE]: 1,
    [BOT_ROLE_OWNER]: 2,
    [BOT_ROLE_SUBSCRIPTION]: 2,
  };

  const byToken = new Map();
  for (const entry of entries) {
    const existing = byToken.get(entry.token);
    if (!existing) {
      byToken.set(entry.token, entry);
      continue;
    }

    const oldPriority = priority[existing.role] ?? 0;
    const newPriority = priority[entry.role] ?? 0;
    if (newPriority > oldPriority) {
      byToken.set(entry.token, entry);
    }
  }

  return [...byToken.values()];
}

// قراءة التوكنات من tokens.txt أو من .env إذا الملف ما موجود/فاضي
function loadTokens() {
  const entries = [];

  if (fs.existsSync(TOKENS_FILE)) {
    const content = fs.readFileSync(TOKENS_FILE, 'utf8');
    for (const line of content.split('\n')) {
      const token = normalizeToken(line.trim().replace(/^#.*/, '').trim());
      if (token) {
        entries.push({
          token,
          role: BOT_ROLE_GENERAL,
          slot: 'tokens.txt',
          source: 'tokens.txt',
          allowedGuilds: [],
          allowedGuildId: null,
        });
      }
    }
  }

  // جرّب دائماً خانات .env أيضاً (مع إزالة التكرار لاحقاً)
  try {
    require('dotenv').config();
    const envEntries = [
      ...loadIndexedEnvEntries(OWNER_TOKEN_PREFIX, OWNER_TOKEN_SLOTS, BOT_ROLE_OWNER),
      ...loadIndexedEnvEntries(SUB_BOT_TOKEN_PREFIX, SUB_BOT_TOKEN_SLOTS, BOT_ROLE_SUBSCRIPTION),
    ];
    const envToken = normalizeToken(process.env.BOT_TOKEN);
    if (envToken) {
      envEntries.unshift({
        token: envToken,
        role: BOT_ROLE_SINGLE,
        slot: 'BOT_TOKEN',
        source: '.env:BOT_TOKEN',
        allowedGuilds: [],
        allowedGuildId: null,
      });
    }
    entries.push(...envEntries);
  } catch (_) {}

  return dedupeEntries(entries);
}

function buildChildEnv(entry, instanceId) {
  const env = {
    ...process.env,
    BOT_TOKEN: entry.token,
    INSTANCE_ID: String(instanceId),
    BOT_ROLE: entry.role,
    BOT_TOKEN_SLOT: entry.slot || '',
  };

  if (entry.role === BOT_ROLE_OWNER) {
    const ownerGlobalAllowed = parseGuildIds(process.env.OWNER_ALLOWED_GUILDS);
    const allowed = entry.allowedGuilds?.length ? entry.allowedGuilds : ownerGlobalAllowed;
    if (allowed.length) env.BOT_ALLOWED_GUILDS = allowed.join(',');
  }

  if (entry.role === BOT_ROLE_SUBSCRIPTION) {
    const globalSubGuild = normalizeGuildId(process.env.SUB_ALLOWED_GUILD_DEFAULT || process.env.SUB_ALLOWED_GUILD);
    const singleGuildId = entry.allowedGuildId || globalSubGuild;
    env.BOT_FORCE_SINGLE_GUILD = '1';
    if (singleGuildId) env.BOT_ALLOWED_GUILD_ID = singleGuildId;
  }

  return env;
}

const tokens = loadTokens();

if (tokens.length === 0) {
  console.error(
    '❌ ما في توكنات! ضعها في tokens.txt (سطر لكل توكن) أو .env كـ BOT_TOKEN أو OWNER_TOKEN_001..100 أو SUB_BOT_TOKEN_001..200'
  );
  process.exit(1);
}

const stats = tokens.reduce(
  (acc, item) => {
    if (item.role === BOT_ROLE_OWNER) acc.owner += 1;
    else if (item.role === BOT_ROLE_SUBSCRIPTION) acc.subscription += 1;
    else acc.general += 1;
    return acc;
  },
  { owner: 0, subscription: 0, general: 0 }
);

console.log(
  `🚀 تشغيل ${tokens.length} بوت... (Owner: ${stats.owner} | Subscription: ${stats.subscription} | General: ${stats.general})`
);

const processes = [];

for (let i = 0; i < tokens.length; i++) {
  const tokenEntry = tokens[i];
  const instanceId = i + 1;
  const roleLabel = tokenEntry.role === BOT_ROLE_SUBSCRIPTION
    ? 'subscription'
    : tokenEntry.role === BOT_ROLE_OWNER
      ? 'owner'
      : 'general';

  console.log(`[بوت ${instanceId}] role=${roleLabel} source=${tokenEntry.source}`);

  const child = spawn('node', [INDEX_JS], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: buildChildEnv(tokenEntry, instanceId),
    cwd: __dirname,
  });

  child.stdout.on('data', (data) => {
    const lines = String(data).split('\n').filter(Boolean);
    for (const line of lines) {
      console.log(`[بوت ${instanceId}] ${line}`);
    }
  });

  child.stderr.on('data', (data) => {
    const lines = String(data).split('\n').filter(Boolean);
    for (const line of lines) {
      console.error(`[بوت ${instanceId}] ${line}`);
    }
  });

  child.on('close', (code) => {
    if (code !== 0) {
      console.error(`[بوت ${instanceId}] توقف بالكود ${code}`);
    }
    const idx = processes.indexOf(child);
    if (idx !== -1) processes.splice(idx, 1);
  });

  child.on('error', (err) => {
    console.error(`[بوت ${instanceId}] خطأ:`, err.message);
  });

  processes.push(child);
}

// إغلاق كل البوتات عند Ctrl+C
process.on('SIGINT', () => {
  console.log('\n⏹️ إيقاف كل البوتات...');
  processes.forEach((p) => {
    try {
      p.kill('SIGINT');
    } catch (_) {}
  });
  setTimeout(() => process.exit(0), 1000);
});

process.on('SIGTERM', () => {
  processes.forEach((p) => {
    try {
      p.kill('SIGTERM');
    } catch (_) {}
  });
  setTimeout(() => process.exit(0), 1000);
});
