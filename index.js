/**
 * Full index.js - merged & extended single-file Study Bot
 *
 * Requirements:
 *  - .env file with DISCORD_TOKEN, CLIENT_ID, OWNER_ID, (optional) GUILD_ID, ADMIN_ROLE_ID
 *  - npm install discord.js sqlite3 node-cron dotenv @discordjs/rest discord-api-types
 *
 * Behavior:
 *  - Uses a fresh schema (will create missing tables). If you want a fresh DB, run schema_reset.sql first.
 *  - Persists active pomodoro sessions in active_sessions and restores them on startup.
 *  - Weekly job runs Sunday midnight (server time) and rewards top performers per group.
 */

import dotenv from 'dotenv';
dotenv.config();
import fs from 'fs';
import path from 'path';
import sqlite3pkg from 'sqlite3';
import {
  Client,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  EmbedBuilder,
  PermissionsBitField,
  ChannelType,
  Colors
} from 'discord.js';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import cron from 'node-cron';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);


dotenv.config();
const sqlite3 = sqlite3pkg.verbose();


const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_IDS = process.env.GUILD_IDS || null;
const OWNER_ID = process.env.OWNER_ID || null;
const ADMIN_ROLE_ID = process.env.ADMIN_ROLE_ID || null;

if (!TOKEN || !CLIENT_ID) {
  console.error('Please set DISCORD_TOKEN and CLIENT_ID environment variables.');
  process.exit(1);
}

// --- DB setup (creates missing tables if not present) ---
const DB_PATH = path.join(__dirname, 'studybot.sqlite3');
const db = new sqlite3.Database(DB_PATH);

db.serialize(() => {
    // Check and add missing columns to goals table
    // Use db.all() instead of db.get() to get all columns
    db.all(`PRAGMA table_info(goals)`, (err, columns) => {
        if (err) {
            console.error('Error checking table structure:', err);
            return;
        }
        
        // columns should now be an array
        const columnNames = columns.map(col => col.name);
        
        console.log('Existing columns in goals table:', columnNames);
        
        if (!columnNames.includes('goal_type')) {
            console.log('Adding goal_type column to goals table...');
            db.run(`ALTER TABLE goals ADD COLUMN goal_type TEXT DEFAULT 'general'`, (alterErr) => {
                if (alterErr) {
                    console.error('Error adding goal_type column:', alterErr);
                } else {
                    console.log('Successfully added goal_type column');
                }
            });
        }
        
        if (!columnNames.includes('target_seconds')) {
            console.log('Adding target_seconds column to goals table...');
            db.run(`ALTER TABLE goals ADD COLUMN target_seconds INTEGER DEFAULT 0`, (alterErr) => {
                if (alterErr) {
                    console.error('Error adding target_seconds column:', alterErr);
                } else {
                    console.log('Successfully added target_seconds column');
                }
            });
        }
        
        if (!columnNames.includes('end_date')) {
            console.log('Adding end_date column to goals table...');
            db.run(`ALTER TABLE goals ADD COLUMN end_date TEXT`, (alterErr) => {
                if (alterErr) {
                    console.error('Error adding end_date column:', alterErr);
                } else {
                    console.log('Successfully added end_date column');
                }
            });
        }
    });
});

// THEN YOUR EXISTING DB SETUP CODE
db.serialize(() => {
  // primary user table
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    coins INTEGER DEFAULT 0,
    total_seconds_studied INTEGER DEFAULT 0,
    streak INTEGER DEFAULT 0,
    last_study_date TEXT DEFAULT NULL
  )`);

  // todos
  db.run(`CREATE TABLE IF NOT EXISTS todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    date TEXT,
    text TEXT,
    done INTEGER DEFAULT 0
  )`);

  // goals table with all required columns
  db.run(`CREATE TABLE IF NOT EXISTS goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    date TEXT,
    text TEXT,
    done INTEGER DEFAULT 0,
    goal_type TEXT DEFAULT 'general',
    target_seconds INTEGER DEFAULT 0,
    end_date TEXT
  )`);

  // groups
  db.run(`CREATE TABLE IF NOT EXISTS groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    creator_id TEXT
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS group_members (
    group_id INTEGER,
    user_id TEXT,
    PRIMARY KEY(group_id, user_id)
  )`);

  // sessions (history of finished focus sessions)
  db.run(`CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    started_at INTEGER,
    seconds INTEGER
  )`);

  // active_sessions - persistent pomodoro sessions
  db.run(`CREATE TABLE IF NOT EXISTS active_sessions (
    session_id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    guild_ids TEXT,
    category_id TEXT,
    current_channel_id TEXT,
    stage TEXT, -- 'focus' or 'break'
    focus_seconds INTEGER,
    break_seconds INTEGER,
    session_seconds_left INTEGER,
    cycles_left INTEGER,
    session_index INTEGER,
    base_name TEXT,
    paused INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  )`);

  // shop/purchases
  db.run(`CREATE TABLE IF NOT EXISTS shop_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    description TEXT,
    price INTEGER
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS purchases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    item_id INTEGER,
    bought_at INTEGER
  )`);

  // weekly_stats table for storing weekly snapshots (optional but created)
  db.run(`CREATE TABLE IF NOT EXISTS weekly_stats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    week TEXT,
    todos_done INTEGER DEFAULT 0,
    goals_done INTEGER DEFAULT 0,
    study_time INTEGER DEFAULT 0,
    coins_earned INTEGER DEFAULT 0,
    UNIQUE(user_id, week)
  )`);

    db.get(`SELECT COUNT(*) as c FROM shop_items`, (err, row) => {
    if (!err && row && row.c === 0) {
      const items = [
        {name: 'Nickname Change', description: 'Change your nickname (admin-perm required)', price: 200},
        {name: 'Role: Focused', description: 'A special study role (admin must create role)', price: 500},
        {name: 'Pomodoro Theme', description: 'Custom pomodoro voice channel name', price: 150}
      ];
      const stmt = db.prepare(`INSERT INTO shop_items (name, description, price) VALUES (?,?,?)`);
      for (let it of items) stmt.run(it.name, it.description, it.price);
      stmt.finalize();
    }
  });

// --- Embed color palette and author auto-attach ---
const embedColors = [0x1abc9c, 0x3498db, 0x9b59b6, 0xe67e22, 0xe74c3c];
let embedColorIndex = 0;
let lastEmbedAuthor = null; // will be set per-interaction to attach username+avatar to embeds
function getNextColor() {
  const c = embedColors[embedColorIndex % embedColors.length];
  embedColorIndex = (embedColorIndex + 1) % embedColors.length;
  return c;
}

;

  // insert default shop items if empty
  db.get(`SELECT COUNT(*) as c FROM shop_items`, (err, row) => {
    if (!err && row && row.c === 0) {
      const items = [
        {name: 'Nickname Change', description: 'Change your nickname (admin-perm required)', price: 200},
        {name: 'Role: Focused', description: 'A special study role (admin must create role)', price: 500},
        {name: 'Pomodoro Theme', description: 'Custom pomodoro voice channel name', price: 150}
      ];
      const stmt = db.prepare(`INSERT INTO shop_items (name, description, price) VALUES (?,?,?)`);
      for (let it of items) stmt.run(it.name, it.description, it.price);
      stmt.finalize();
    }
  });
});

// --- Utilities ---
// --- Embed color palette and author auto-attach ---
const embedColors = [0x1abc9c, 0x3498db, 0x9b59b6, 0xe67e22, 0xe74c3c];
let embedColorIndex = 0;
let lastEmbedAuthor = null; // will be set per-interaction to attach username+avatar to embeds

function getNextColor() {
  const c = embedColors[embedColorIndex % embedColors.length];
  embedColorIndex = (embedColorIndex + 1) % embedColors.length;
  return c;
}

function makeEmbed({ title = '\u200b', description = '\u200b', color = getNextColor(), fields = [], footer = null, thumbnail = null, timestamp = true }) {
  const e = new EmbedBuilder()
    .setTitle(title || '\u200b')
    .setDescription(description || '\u200b')
    .setColor(color);
  if (timestamp) e.setTimestamp();
  if (lastEmbedAuthor) e.setAuthor(lastEmbedAuthor);
  if (fields && fields.length) e.addFields(...fields);
  if (footer) e.setFooter({ text: footer });
  if (!thumbnail && lastEmbedAuthor && lastEmbedAuthor.iconURL) thumbnail = lastEmbedAuthor.iconURL;
  if (thumbnail) e.setThumbnail(thumbnail);
  return e;
}

function ensureUser(userId) {
  return new Promise((resolve, reject) => {
    db.run(`INSERT OR IGNORE INTO users (id) VALUES (?)`, [userId], function(err) {
      if (err) reject(err); else resolve();
    });
  });
}

function addCoins(userId, amount) {
  return new Promise((resolve, reject) => {
    db.run(`INSERT INTO users (id) VALUES (?) ON CONFLICT(id) DO NOTHING`, [userId], (e) => {
      // ensure exists then update
      db.run(`UPDATE users SET coins = coins + ? WHERE id = ?`, [amount, userId], function(err) {
        if (err) reject(err); else resolve();
      });
    });
  });
}

function recordSession(userId, seconds) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    db.run(`INSERT INTO sessions (user_id, started_at, seconds) VALUES (?, ?, ?)`, [userId, started, seconds], (err) => {
      if (err) return reject(err);
      db.run(`INSERT INTO users (id) VALUES (?) ON CONFLICT(id) DO NOTHING`, [userId], (er) => {
        if (er) return reject(er);
        db.run(`UPDATE users SET total_seconds_studied = total_seconds_studied + ? WHERE id = ?`, [seconds, userId], (err2) => {
          if (err2) return reject(err2);
          resolve();
        });
      });
    });
  });
}

function fmtSeconds(s) {
  const h = Math.floor(s/3600);
  const m = Math.floor((s%3600)/60);
  const sec = s%60;
  return `${h}:${m.toString().padStart(2,'0')}:${sec.toString().padStart(2,'0')}`;
}

function isOwner(userId) {
  return OWNER_ID && userId === OWNER_ID;
}
function isAdmin(member) {
  if (!ADMIN_ROLE_ID) return false;
  if (!member) return false;
  return member.roles.cache.has(ADMIN_ROLE_ID) || isOwner(member.id) || member.permissions.has(PermissionsBitField.Flags.Administrator);
}

// --- Discord client ---
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.DirectMessages
  ],
  partials: [Partials.Channel]
});

// --- Slash commands registration (including reset) ---
const commands = [
  {
    name: 'pomodoro',
    description: 'Start a Pomodoro session (creates its own category & channels).',
    options: [
      { name: 'focus_minutes', type: 4, description: 'Focus minutes (default 50)', required: false },
      { name: 'break_minutes', type: 4, description: 'Break minutes (default 10)', required: false },
      { name: 'cycles', type: 4, description: 'How many cycles to run (default 1)', required: false },
      { name: 'channel_name', type: 3, description: 'Base name for the channel (default Study)', required: false },
      { name: 'user', type: 3, description: '(admin/owner) Start for another user (user id)', required: false }
    ]
  },
  {
    name: 'pomodoro_stop',
    description: 'Stop your running pomodoro and cleanup channels',
    options: [
      { name: 'user', type: 3, description: '(admin/owner) stop another user by id', required: false }
    ]
  },
  {
    name: 'todo',
    description: 'Manage todos (add/list/done)',
    options: [
      { name: 'add', type: 3, description: 'Add a todo text', required: false },
      { name: 'done', type: 4, description: 'Mark todo by id', required: false },
      { name: 'list', type: 3, description: 'List ("today" to filter today)', required: false },
      { name: 'user', type: 3, description: '(admin/owner) target user id', required: false }
    ]
  },
  { 
    name: 'goal',
    description: 'Manage general goals (create/list)',
    options: [
      { name: 'title', type: 3, description: 'Goal title', required: false },
      { name: 'description', type: 3, description: 'Goal description', required: false },
      { name: 'end_date', type: 3, description: 'End date (YYYY-MM-DD)', required: false },
      { name: 'user', type: 3, description: '(admin/owner) target user id', required: false }
    ]
  },
  {
    name: 'dailygoal',
    description: 'Set or view your daily study goal',
    options: [
      { name: 'minutes', type: 4, description: 'Minutes to study daily (omit to view current goal)', required: false },
      { name: 'user', type: 3, description: '(admin/owner) target user id', required: false }
    ]
  },
  {
    name: 'profile',
    description: 'View your study profile & coins',
    options: [
      { name: 'user', type: 3, description: '(admin/owner) view another user by id', required: false }
    ]
  },
  {
    name: 'help',
    description: 'Show help embed'
  },
  {
    name: 'reset',
    description: 'Owner: reset data (all or user)',
    options: [
      { name: 'scope', type: 3, description: 'all|user', required: true },
      { name: 'user', type: 3, description: 'user id (required for scope=user)', required: false }
    ]
  },
  {
    name: 'recap',
    description: 'Get a recap for your activity',
    options: [
      { name: 'range', type: 3, description: 'daily|weekly|monthly', required: true },
      { name: 'user', type: 3, description: '(admins/owner) view recap for another user by id', required: false }
    ]
  },
  {
    name: 'shop',
    description: 'View/buy shop items',
    options: [
      { name: 'list', type: 3, description: 'list', required: false },
      { name: 'buy', type: 4, description: 'buy by item id', required: false }
    ]
  },
  {
    name: 'group',
    description: 'Group operations: create/join/leave/stats',
    options: [
      { name: 'create', type: 3, description: 'create group name', required: false },
      { name: 'join', type: 3, description: 'join group name', required: false },
      { name: 'leave', type: 3, description: 'leave group name', required: false },
      { name: 'stats', type: 3, description: 'stats for group', required: false }
    ]
  },
  {
    name: 'givecoins',
    description: 'Admin: give coins to a user',
    options: [
      { name: 'user_id', type: 3, description: 'user id', required: true },
      { name: 'amount', type: 4, description: 'amount', required: true }
    ]
  }
];

// register commands
// REST client for Discord API
const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

// ----------------------------
// Slash Command Registration
// ----------------------------
const guildIds = process.env.GUILD_IDS ? process.env.GUILD_IDS.split(",") : [];

(async () => {
  try {
    console.log("Commands loaded:", commands.length);

    if (guildIds.length > 0) {
      for (const id of guildIds) {
        await rest.put(
          Routes.applicationGuildCommands(process.env.CLIENT_ID, id.trim()),
          { body: commands }
        );
        console.log(`✅ Registered guild commands for ${id.trim()}`);
      }
    } else {
      await rest.put(
        Routes.applicationCommands(process.env.CLIENT_ID),
        { body: commands }
      );
      console.log("✅ Registered global commands (may take up to 1 hour to appear).");
    }
  } catch (err) {
    console.error("❌ Failed to register commands:", err);
  }
})();


// --- Pomodoro session manager (in-memory + persistent) ---
const pomodoroSessions = new Map(); // userId -> session (in-memory objects with intervalRef)

function saveActiveSessionToDb(session) {
  return new Promise((resolve, reject) => {
    const paused = session.paused ? 1 : 0;
    if (session.db_session_id) {
      db.run(
        `UPDATE active_sessions SET guild_ids=?, category_id=?, current_channel_id=?, stage=?, focus_seconds=?, break_seconds=?, session_seconds_left=?, cycles_left=?, session_index=?, base_name=?, paused=? WHERE session_id = ?`,
        [session.guildId, session.categoryId, session.currentChannelId, session.stage, session.focusSeconds, session.breakSeconds, session.sessionSecondsLeft, session.cyclesLeft, session.sessionIndex, session.baseName, paused, session.db_session_id],
        function(err) {
          if (err) reject(err); else resolve(session.db_session_id);
        }
      );
    } else {
      db.run(
        `INSERT INTO active_sessions (user_id, guild_ids, category_id, current_channel_id, stage, focus_seconds, break_seconds, session_seconds_left, cycles_left, session_index, base_name, paused) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [session.userId, session.guildId, session.categoryId, session.currentChannelId, session.stage, session.focusSeconds, session.breakSeconds, session.sessionSecondsLeft, session.cyclesLeft, session.sessionIndex, session.baseName, paused],
        function(err) {
          if (err) reject(err);
          else {
            session.db_session_id = this.lastID;
            resolve(this.lastID);
          }
        }
      );
    }
  });
}

function deleteActiveSessionFromDb(session) {
  return new Promise((resolve) => {
    if (!session || !session.db_session_id) return resolve();
    db.run(`DELETE FROM active_sessions WHERE session_id = ?`, [session.db_session_id], () => resolve());
  });
}

function deleteActiveSessionByUserFromDb(userId) {
  return new Promise((resolve) => {
    db.run(`DELETE FROM active_sessions WHERE user_id = ?`, [userId], () => resolve());
  });
}

async function restoreActiveSessionsOnStartup() {
  db.all(`SELECT * FROM active_sessions`, async (err, rows) => {
    if (err || !rows) return;
    for (const r of rows) {
      try {
        const guild = await client.guilds.fetch(r.guild_ids).catch(()=>null);
        if (!guild) {
          db.run(`DELETE FROM active_sessions WHERE session_id = ?`, [r.session_id]);
          continue;
        }

        let category = null;
        if (r.category_id) {
          category = guild.channels.cache.get(r.category_id) || await guild.channels.fetch(r.category_id).catch(()=>null);
        }
        if (!category) {
          const catName = `${r.base_name} - Pomodoro`;
          category = guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name === catName);
          if (!category) {
            try {
              category = await guild.channels.create({ name: catName, type: ChannelType.GuildCategory, reason: 'Restore pomodoro category' });
            } catch(e) { category = null; }
          }
        }

        let currentChannel = null;
        if (r.current_channel_id) {
          currentChannel = guild.channels.cache.get(r.current_channel_id) || await guild.channels.fetch(r.current_channel_id).catch(()=>null);
        }
        if (!currentChannel && category) {
          const cName = `${r.base_name} - ${r.stage === 'focus' ? 'Focus' : 'Break'} #${r.session_index}`;
          try {
            currentChannel = await guild.channels.create({ name: cName, type: ChannelType.GuildVoice, parent: category.id, reason: 'Restore pomodoro channel' });
          } catch(e) { currentChannel = null; }
        }

        const session = {
          db_session_id: r.session_id,
          userId: r.user_id,
          guildId: r.guild_ids,
          categoryId: category ? category.id : null,
          currentChannelId: currentChannel ? currentChannel.id : r.current_channel_id,
          stage: r.stage,
          cyclesLeft: r.cycles_left,
          sessionIndex: r.session_index,
          sessionSecondsLeft: r.session_seconds_left,
          paused: r.paused === 1,
          _pausedByDeaf: false,
          waitingForHost: false,
          intervalRef: null,
          focusSeconds: r.focus_seconds,
          breakSeconds: r.break_seconds,
          baseName: r.base_name
        };

        startSessionTicker(session, true);
        pomodoroSessions.set(session.userId, session);
        console.log(`Restored pomodoro for ${session.userId} in guild ${session.guildId}`);
      } catch (e) {
        console.error('Error restoring session', e);
      }
    }
  });
}

async function safeRenameChannel(guild, channelId, newName) {
  try {
    const ch = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(()=>null);
    if (ch && ch.editable) await ch.setName(newName).catch(()=>{});
  } catch(e){}
}

async function moveAllMembersBetweenChannels(guild, fromChannelId, toChannelId) {
  try {
    const fromCh = guild.channels.cache.get(fromChannelId) || await guild.channels.fetch(fromChannelId).catch(()=>null);
    const toCh = guild.channels.cache.get(toChannelId) || await guild.channels.fetch(toChannelId).catch(()=>null);
    if (!fromCh || !toCh) return;
    const membersArray = Array.from(fromCh.members.values());
    for (const m of membersArray) {
      try { if (m && m.voice && m.voice.channel && m.voice.channel.id === fromCh.id) await m.voice.setChannel(toCh.id).catch(()=>{}); } catch(e){}
    }
  } catch(e){}
}

async function safeDeleteChannel(guild, channelId, reason='Pomodoro cleanup') {
  try {
    if (!channelId) return;
    const ch = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(()=>null);
    if (ch) await ch.delete(reason).catch(()=>{});
  } catch(e){}
}

async function createCategoryIfMissing(guild, baseName) {
  const catName = `${baseName} - Pomodoro`;
  let found = guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name === catName);
  if (found) return found;
  let found2 = guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name === 'Pomodoro');
  if (found2) return found2;
  return await guild.channels.create({ name: catName, type: ChannelType.GuildCategory, reason: 'Pomodoro category created' });
}

async function notifyMembersInChannel(guild, channelId, title, description) {
  try {
    const ch = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(()=>null);
    if (!ch) return;
    const members = Array.from(ch.members.values());
    for (const m of members) {
      try {
        const u = await client.users.fetch(m.id).catch(()=>null);
        if (u) u.send({ embeds: [makeEmbed({ title, description })] }).catch(()=>{});
      } catch(e){}
    }
  } catch(e){}
}

async function safeDM(userId, embedObj) {
  try {
    const u = await client.users.fetch(userId).catch(()=>null);
    if (u) u.send({ embeds: [makeEmbed(embedObj)] }).catch(()=>{});
  } catch(e){}
}

async function stopPomodoroInternal(session, reason = 'Stopped') {
  if (session && session._stopping) return;
  try { session._stopping = true; } catch(e){}
  try { if (session.intervalRef) clearInterval(session.intervalRef); } catch(e){}
  try {
    const g = await client.guilds.fetch(session.guildId).catch(()=>null);
    if (g) {
      await safeDeleteChannel(g, session.currentChannelId, `Pomodoro stopped: ${reason}`);
      await safeDeleteChannel(g, session.categoryId, `Pomodoro stopped: ${reason}`);
    }
  } catch(e){}
  await deleteActiveSessionFromDb(session).catch(()=>{});
  pomodoroSessions.delete(session.userId);
  try { session._stopping = false; } catch(e){}
}

// build and start session (create category + first focus channel, but wait for host to join to start)
async function buildAndStartSession({
  interaction = null,
  guild,
  member,
  focusMinutes,
  breakMinutes,
  cycles,
  baseName,
  targetUserId = null
}) {
  const actualUserId = targetUserId || member.id;

  if (pomodoroSessions.has(actualUserId)) {
    if (interaction && !interaction.replied) {
      return interaction.reply({ embeds: [makeEmbed({ title: 'Already running', description: 'That user already has a running pomodoro. Use /pomodoro_stop to stop it.' })], ephemeral: true });
    }
    return;
  }
  // Check DB for any persisted active session for this user to avoid duplicates
  try {
    const persisted = await new Promise((resolve) => db.get(`SELECT session_id FROM active_sessions WHERE user_id = ?`, [actualUserId], (err, r) => resolve(r)));
    if (persisted) {
      if (interaction && !interaction.replied) {
        return interaction.reply({ embeds: [makeEmbed({ title: 'Already running (persisted)', description: 'An active Pomodoro session already exists in the database. Use /pomodoro_stop to stop it.' })], ephemeral: true });
      }
      return;
    }
  } catch(e){}


  let category;
  try {
    category = await createCategoryIfMissing(guild, baseName);
  } catch (e) {
    console.error('Category creation failed', e);
    if (interaction && !interaction.replied) {
      return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not create/find Pomodoro category. Check bot perms.' })], ephemeral: true });
    }
    return;
  }

  const sessionIndex = 1;
  const focusName = `${baseName} - Focus #${sessionIndex}`;
  let createdFocus;
  try {
    createdFocus = await guild.channels.create({ name: focusName, type: ChannelType.GuildVoice, parent: category.id, reason: `Pomodoro focus created for ${actualUserId}` });
  } catch (e) {
    console.error('Failed to create focus channel', e);
    if (interaction && !interaction.replied) {
      return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not create focus voice channel. Check permissions.' })], ephemeral: true });
    }
    return;
  }

  // do NOT move the member automatically; only auto-start when they join the pomodoro channels
  const mem = await guild.members.fetch(actualUserId).catch(()=>null);

  const totalFocusSeconds = Math.max(1, Math.floor(focusMinutes)) * 60;
const totalBreakSeconds = Math.max(1, Math.floor(breakMinutes)) * 60;

  const session = {
    userId: actualUserId,
    guildId: guild.id,
    categoryId: category.id,
    currentChannelId: createdFocus.id,
    stage: 'focus',
    cyclesLeft: Math.max(0, Math.floor(cycles)),
    sessionIndex,
    sessionSecondsLeft: totalFocusSeconds,
    paused: false,
    _pausedByDeaf: false,
    waitingForHost: false,
    intervalRef: null,
    focusSeconds: totalFocusSeconds,
    breakSeconds: totalBreakSeconds,
    baseName
  };

  // if host not in any pomodoro channel (or not in any voice), set waitingForHost and pause
  const hostInPomodoroChannel = mem && mem.voice && mem.voice.channel && (mem.voice.channel.parentId === category.id);
  if (!hostInPomodoroChannel) {
    session.waitingForHost = true;
    session.paused = true;
    safeDM(actualUserId, { title: 'Pomodoro Waiting', description: `Your Pomodoro is set up in **${focusName}**. Join that channel to start the timer.` });
  }

  try { await saveActiveSessionToDb(session); } catch(e){ console.error('Failed to persist session', e); }

  pomodoroSessions.set(session.userId, session);
  startSessionTicker(session, false);

  const startedEmbed = makeEmbed({
    title: 'Pomodoro Started',
    description: `Focus ${focusMinutes}m / Break ${breakMinutes}m • Cycles: ${cycles}`,
    fields: [
      { name: 'Category', value: `${baseName} - Pomodoro`, inline: true },
      { name: 'Voice Channel', value: `${focusName}`, inline: true }
    ]
  });

  try {
    if (interaction && !interaction.replied) await interaction.reply({ embeds: [startedEmbed], ephemeral: false });
  } catch (e) {
    try { if (interaction && !interaction.replied) await interaction.followUp({ embeds: [startedEmbed], ephemeral: false }); } catch(e){}
  }

  return session;
}

async function stopPomodoro(userId, actorMember = null) {
  const session = pomodoroSessions.get(userId);
  if (!session) {
    db.get(`SELECT * FROM active_sessions WHERE user_id = ?`, [userId], async (err, r) => {
      if (!r) return;
      try {
        const guild = await client.guilds.fetch(r.guild_ids).catch(()=>null);
        if (guild && r.current_channel_id) {
          const ch = guild.channels.cache.get(r.current_channel_id) || await guild.channels.fetch(r.current_channel_id).catch(()=>null);
          if (ch) await ch.delete('Pomodoro stopped by user or admin').catch(()=>{});
        }
      } catch(e){}
      db.run(`DELETE FROM active_sessions WHERE session_id = ?`, [r.session_id]);
    });
    return false;
  }

  await stopPomodoroInternal(session, 'Stopped via command');
  return true;
}

function startSessionTicker(session, restored = false) {
  saveActiveSessionToDb(session).catch(()=>{});

  // ensure we have numeric sessionSecondsLeft
  session.sessionSecondsLeft = typeof session.sessionSecondsLeft === 'number' ? session.sessionSecondsLeft : session.focusSeconds;

  session.intervalRef = setInterval(async () => {
    try {
      // always check guild and host
      const g = await client.guilds.fetch(session.guildId).catch(()=>null);
      if (!g) {
        clearInterval(session.intervalRef);
        await deleteActiveSessionFromDb(session).catch(()=>{});
        pomodoroSessions.delete(session.userId);
        return;
      }
      const host = await g.members.fetch(session.userId).catch(()=>null);
      if (!host) {
        clearInterval(session.intervalRef);
        await deleteActiveSessionFromDb(session).catch(()=>{});
        pomodoroSessions.delete(session.userId);
        return;
      }

      // If session is waiting for host, only start when host is in any channel under the pomodoro category
      if (session.waitingForHost) {
        const hostCh = host.voice && host.voice.channel ? host.voice.channel : null;
        if (!hostCh || hostCh.parentId !== session.categoryId) {
          // still waiting; do not decrement
          return;
        }
        // host joined pomodoro channels -> resume
        session.waitingForHost = false;
        session.paused = false;
        console.log(`Pomodoro for ${session.userId} resumed because host joined pomodoro channel.`);
        await safeDM(session.userId, { title: 'Pomodoro Started', description: 'You joined the Pomodoro channel — timer resumed.' });
      }

      // If paused for any reason, skip decrement
      if (session.paused) return;

      // Pause on deafen
      const isDeaf = host.voice.selfDeaf || host.voice.serverDeaf;
      if (isDeaf) {
        if (!session._pausedByDeaf) {
          session._pausedByDeaf = true;
          session.paused = true;
          await saveActiveSessionToDb(session).catch(()=>{});
          await safeDM(session.userId, { title: 'Pomodoro paused', description: 'You are deafened — the Pomodoro timer is paused. Undeafen to resume.' });
        }
        return;
      } else if (session._pausedByDeaf) {
        session._pausedByDeaf = false;
        session.paused = false;
        await saveActiveSessionToDb(session).catch(()=>{});
        await safeDM(session.userId, { title: 'Pomodoro resumed', description: 'You undeafened — the Pomodoro timer has resumed.' });
      }

      // Decrement and log every 10s for visibility
      session.sessionSecondsLeft = Math.max(0, session.sessionSecondsLeft - 1);
      if (session.sessionSecondsLeft % 10 === 0) {
        console.log(`Pomodoro ${session.userId} ${session.stage} #${session.sessionIndex} - ${session.sessionSecondsLeft}s left`);
      }

      // Update channel name at minute boundaries or near end
      if (session.sessionSecondsLeft % 60 === 0 || session.sessionSecondsLeft <= 10) {
        try {
          const newName = session.stage === 'focus' ? `${session.baseName} - Focus #${session.sessionIndex} (${Math.ceil(session.sessionSecondsLeft/60)}m)` : `break #${session.sessionIndex} (${Math.ceil(session.sessionSecondsLeft/60)}m)`;
          await safeRenameChannel(g, session.currentChannelId, newName);
        } catch(e){}
      }

      // When timer reaches zero -> transition
      if (session.sessionSecondsLeft <= 0) {
        if (session._transitioning) {
          // Already transitioning - skip duplicate transition
        } else {
          session._transitioning = true;
          try {

        console.log(`Pomodoro ${session.userId} ${session.stage} #${session.sessionIndex} finished — handling transition.`);
        // FOCUS -> BREAK
        if (session.stage === 'focus') {
          try {
            const reward = Math.max(5, Math.round(session.focusSeconds / 60));
            await addCoins(session.userId, reward).catch(()=>{});
            await recordSession(session.userId, session.focusSeconds).catch(()=>{});

            const breakName = `${session.baseName} - Break #${session.sessionIndex}`;
            const breakCh = await g.channels.create({ name: breakName, type: ChannelType.GuildVoice, parent: session.categoryId, reason: 'Pomodoro break channel' });

            // move members from old channel to breakCh
            try { await moveAllMembersBetweenChannels(g, session.currentChannelId, breakCh.id); } catch(e){}

            // delete old focus channel
            try { await safeDeleteChannel(g, session.currentChannelId, 'Focus finished'); } catch(e){}

            // update session
            session.currentChannelId = breakCh.id;
            session.stage = 'break';
            session.sessionSecondsLeft = session.breakSeconds;

            await saveActiveSessionToDb(session).catch(()=>{});

            // notify
            await notifyMembersInChannel(g, breakCh.id, `Break #${session.sessionIndex} started`, `Break time — ${Math.ceil(session.breakSeconds/60)} minutes.`);
            await safeDM(session.userId, { title: `Focus #${session.sessionIndex} ended`, description: `Break #${session.sessionIndex} started.` });

            console.log(`Pomodoro ${session.userId} moved to Break #${session.sessionIndex}.`);
          } catch(e) {
            console.error('Error switching to break', e);
            await stopPomodoroInternal(session, 'Error switching to break');
            return;
          }
        } else {
          // BREAK finished -> either next focus or finish
          try {
            session.cyclesLeft = Math.max(0, (typeof session.cyclesLeft === 'number' ? session.cyclesLeft : 0));
            session.cyclesLeft -= 1;

            if (session.cyclesLeft > 0) {
              const nextIndex = session.sessionIndex + 1;
              const focusName = `${session.baseName} - Focus #${nextIndex}`;
              const focusCh = await g.channels.create({ name: focusName, type: ChannelType.GuildVoice, parent: session.categoryId, reason: 'Pomodoro next focus' });

              try { await moveAllMembersBetweenChannels(g, session.currentChannelId, focusCh.id); } catch(e){}

              try { await safeDeleteChannel(g, session.currentChannelId, 'Break finished'); } catch(e){}

              session.currentChannelId = focusCh.id;
              session.stage = 'focus';
              session.sessionSecondsLeft = session.focusSeconds;
              session.sessionIndex = nextIndex;

              await saveActiveSessionToDb(session).catch(()=>{});

              await notifyMembersInChannel(g, focusCh.id, `Focus #${session.sessionIndex} started`, `Focus time — ${Math.ceil(session.focusSeconds/60)} minutes.`);
              await safeDM(session.userId, { title: `Break #${session.sessionIndex - 1} ended`, description: `Focus #${session.sessionIndex} started.` });

              console.log(`Pomodoro ${session.userId} moved to Focus #${session.sessionIndex}.`);
            } else {
              // finished all cycles
              try { await safeDM(session.userId, { title: 'Pomodoro complete', description: `All pomodoro cycles finished. Great job!` }); } catch(e){}
              try { await safeDeleteChannel(g, session.currentChannelId, 'Pomodoro complete'); await safeDeleteChannel(g, session.categoryId, 'Pomodoro complete'); } catch(e){}
              clearInterval(session.intervalRef);
              await deleteActiveSessionFromDb(session).catch(()=>{});
              pomodoroSessions.delete(session.userId);
              console.log(`Pomodoro ${session.userId} complete and cleaned up.`);
              return;
            }
          } catch(e) {
            console.error('Error finishing break stage', e);
            await stopPomodoroInternal(session, 'Error finishing break');
            return;
          }
        }
      
          } catch (err) {
            console.error('startSessionTicker transition error', err);
            try { await stopPomodoroInternal(session, 'Error finishing transition'); } catch(e){}
          } finally {
            session._transitioning = false;
          }
        }
      }


      // periodic persistence
      if (session && (session.sessionSecondsLeft % 30 === 0)) saveActiveSessionToDb(session).catch(()=>{});

    } catch (err) {
      console.error('startSessionTicker error', err);
    }
  }, 1000);
}

// start handler (slash) that delegates to buildAndStartSession
async function startPomodoroInteraction(interaction, focusMinutes = null, breakMinutes = null, cycles = null, baseName = null, targetUserId = null) {
  try {
    if (focusMinutes === null && interaction && interaction.options) {
      focusMinutes = interaction.options.getInteger('focus') || interaction.options.getInteger('focus_minutes') || focusMinutes;
      breakMinutes = interaction.options.getInteger('break') || interaction.options.getInteger('break_minutes') || breakMinutes;
      cycles = interaction.options.getInteger('cycles') || interaction.options.getInteger('cycle_count') || cycles;
      baseName = interaction.options.getString('name') || interaction.options.getString('channel_name') || baseName;
      const userOpt = interaction.options.getUser ? interaction.options.getUser('user') : null;
      if (userOpt) targetUserId = userOpt.id;
    }

    focusMinutes = Math.max(1, Math.floor(focusMinutes || 25));
    breakMinutes = Math.max(1, Math.floor(breakMinutes || 5));
    cycles = Math.max(1, Math.floor(cycles || 1));
    baseName = (typeof baseName === 'string' && baseName.trim().length > 0) ? baseName.trim() : 'Study';

    const user = interaction.user;
    const guild = interaction.guild;
    const member = interaction.member;
    const actorId = targetUserId ? (isAdmin(member) || isOwner(user.id) ? targetUserId : null) : user.id;
    if (!actorId) {
      return interaction.reply({ embeds: [makeEmbed({ title: 'No permission', description: 'You must be admin/owner to start sessions for other users.' })], ephemeral: true });
    }
    const actualUserId = actorId;

    const actualMember = await guild.members.fetch(actualUserId).catch(()=>null);
    if (!actualMember) {
      return interaction.reply({ embeds: [makeEmbed({ title: 'User not found', description: 'Could not find the target user in this guild.' })], ephemeral: true });
    }

    const session = await buildAndStartSession({
      interaction,
      guild,
      member: actualMember,
      focusMinutes,
      breakMinutes,
      cycles,
      baseName,
      targetUserId: actualUserId
    });

    return session;
  } catch (e) {
    console.error('startPomodoroInteraction error', e);
    try {
      if (interaction && !interaction.replied) await interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Failed to start Pomodoro.' })], ephemeral: true });
    } catch(e){}
  }
}

// stop handler wrapper keeps behavior
async function stopPomodoroCommand(userId, actorMember = null) {
  return await stopPomodoro(userId, actorMember);
}

// voiceStateUpdate: resume when joining any channel in the pomodoro category; stop only when leaving all pomodoro channels
client.on('voiceStateUpdate', async (oldState, newState) => {
  try {
    const userId = newState.id;
    const session = pomodoroSessions.get(userId);
    if (!session) return;

    const oldDeaf = oldState.selfDeaf || oldState.serverDeaf;
    const newDeaf = newState.selfDeaf || newState.serverDeaf;
    if (!oldDeaf && newDeaf) {
      session.paused = true;
      session._pausedByDeaf = true;
      try { const u = await client.users.fetch(userId).catch(()=>null); if (u) u.send({ embeds: [makeEmbed({ title: 'Pomodoro Paused', description: 'You deafened — pomodoro paused.' })] }).catch(()=>{}); } catch(e){}
      await saveActiveSessionToDb(session).catch(()=>{});
      return;
    }
    if (oldDeaf && !newDeaf && session._pausedByDeaf) {
      session.paused = false;
      session._pausedByDeaf = false;
      try { const u = await client.users.fetch(userId).catch(()=>null); if (u) u.send({ embeds: [makeEmbed({ title: 'Pomodoro Resumed', description: 'You undeafened — pomodoro resumed.' })] }).catch(()=>{}); } catch(e){}
      await saveActiveSessionToDb(session).catch(()=>{});
      return;
    }

    const joinedChannelId = newState.channelId;
    const leftChannelId = oldState.channelId;

    if (joinedChannelId) {
      const ch = await client.channels.fetch(joinedChannelId).catch(()=>null);
      if (ch && ch.parentId === session.categoryId) {
        if (session.waitingForHost || session.paused) {
          try { if (session._hostTimeoutRef) { clearTimeout(session._hostTimeoutRef); session._hostTimeoutRef = null; } } catch(e){}
          session.waitingForHost = false;
          session.paused = false;
          await saveActiveSessionToDb(session).catch(()=>{});
          try { const u = await client.users.fetch(userId).catch(()=>null);
            if (u) u.send({ embeds: [makeEmbed({ title: 'Pomodoro resumed', description: 'You joined the Pomodoro channel — timer resumed.' })] }).catch(()=>{});
          } catch(e){}
        }
        return;
      }
    }

    if (leftChannelId) {
      const leftCh = await client.channels.fetch(leftChannelId).catch(()=>null);
      if (leftCh && leftCh.parentId === session.categoryId) {
        const member = await leftCh.guild.members.fetch(userId).catch(()=>null);
        const stillInPomodoro = member && member.voice && member.voice.channel && (member.voice.channel.parentId === session.categoryId);
        if (!stillInPomodoro) {
          // start a grace period to allow the host to rejoin before stopping
          try { if (session._hostTimeoutRef) clearTimeout(session._hostTimeoutRef); } catch(e){}
          session.waitingForHost = true;
          session._hostTimeoutRef = setTimeout(async () => {
            try {
              if (session.waitingForHost) {
                await stopPomodoroInternal(session, 'Host left pomodoro category (timeout)');
                try { const u = await client.users.fetch(userId).catch(()=>null); if (u) u.send({ embeds: [makeEmbed({ title: 'Pomodoro ended', description: 'You left and did not return — Pomodoro stopped and channels cleaned up.' })] }).catch(()=>{}); } catch(e){}
              }
            } catch(e){}
          }, 60*1000);

          try { const u = await client.users.fetch(userId).catch(()=>null);
            if (u) u.send({ embeds: [makeEmbed({ title: 'Pomodoro paused — awaiting return', description: 'You left the Pomodoro channels — return within 60s to resume.' })] }).catch(()=>{});
          } catch(e){}
        }
        return;
      }
    }
  } catch(err) {
    console.error('voiceStateUpdate handling error', err);
  }
});
// --- Interaction Create: main command handlers ---
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isCommand()) return;
  // attach author info for embeds created during this interaction
  lastEmbedAuthor = { name: interaction.user.username, iconURL: interaction.user.displayAvatarURL() };
  const cmd = interaction.commandName;

  // HELP (slash)
  if (cmd === 'help') {
    const embed = makeEmbed({
      title: 'Study Bot Help',
      description: 'Slash commands overview',
      fields: [
        { name: '/pomodoro', value: 'Start a pomodoro: focus_minutes, break_minutes, cycles, channel_name, (admin) user' },
        { name: '/pomodoro_stop', value: 'Stop a pomodoro. (admin) user' },
        { name: '/todo', value: 'Manage todos: add / list / done. (admin) user' },
        { name: '/goal', value: 'Manage goals: type=time (minutes) or general; list; done. (admin) user' },
        { name: '/profile', value: 'Show your profile (coins, study time, daily time goal progress). (admin) user' },
        { name: '/recap', value: 'Get recap: range daily|weekly|monthly (admins/owner can pass user id)' },
        { name: '/group', value: 'Group create/join/leave/stats' },
        { name: '/reset', value: 'Owner only: reset all data or for a user' }
      ],
      footer: 'Owner and admin roles controlled by env variables'
    });
    return interaction.reply({ embeds: [embed], ephemeral: true });
  }

  // POMODORO start
  if (cmd === 'pomodoro') {
    const focus = interaction.options.getInteger('focus_minutes') || 50;
    const br = interaction.options.getInteger('break_minutes') || 10;
    const cycles = interaction.options.getInteger('cycles') || 1;
    const name = interaction.options.getString('channel_name') || 'Study';
    const userOpt = interaction.options.getString('user') || null;
    return startPomodoroInteraction(interaction, focus, br, cycles, name, userOpt);
  }

  // POMODORO stop
  if (cmd === 'pomodoro_stop') {
    const userOpt = interaction.options.getString('user') || null;
    let target = interaction.user.id;
    if (userOpt) {
      if (!isAdmin(interaction.member) && !isOwner(interaction.user.id)) {
        return interaction.reply({ embeds: [makeEmbed({ title: 'No permission', description: 'Only admins/owner can stop others.' })], ephemeral: true });
      }
      target = userOpt;
    }
    const ok = await stopPomodoro(target, interaction.member);
    if (ok) return interaction.reply({ embeds: [makeEmbed({ title: 'Pomodoro Stopped', description: 'Pomodoro stopped and channels cleaned up.' })], ephemeral: true });
    return interaction.reply({ embeds: [makeEmbed({ title: 'No Pomodoro', description: 'No running pomodoro for that user.' })], ephemeral: true });
  }

  // PROFILE
  
if (cmd === 'profile') {
    const userOpt = interaction.options.getString('user') || null;
    let targetUserId = interaction.user.id;
    if (userOpt) {
        if (!isAdmin(interaction.member) && !isOwner(interaction.user.id)) {
            return interaction.reply({ embeds: [makeEmbed({ title: 'No permission', description: 'Only admins/owner can view others.' })], ephemeral: true });
        }
        targetUserId = userOpt;
    }

    db.get(`SELECT SUM(seconds) as total FROM sessions WHERE user_id = ?`, [targetUserId], (e1, rowTotal) => {
        const totalSec = (rowTotal && rowTotal.total) ? rowTotal.total : 0;
        const todayIso = new Date().toISOString().slice(0,10);
        db.get(`SELECT SUM(seconds) as today FROM sessions WHERE user_id = ? AND date(started_at, 'unixepoch') = ?`, [targetUserId, todayIso], (e2, rowToday) => {
            const todaySec = (rowToday && rowToday.today) ? rowToday.today : 0;
            db.get(`SELECT target_seconds FROM goals WHERE user_id = ? AND goal_type = 'daily' ORDER BY id DESC LIMIT 1`, [targetUserId], (eg, rowGoal) => {
                const dailyTargetSec = (rowGoal && rowGoal.target_seconds) ? rowGoal.target_seconds : 0;
                const dailyTargetMin = Math.floor(dailyTargetSec / 60);
                const progressText = dailyTargetSec ? `${Math.floor(todaySec/60)} / ${dailyTargetMin} min` : `No daily goal set`;
                db.get(`SELECT coins FROM users WHERE id = ?`, [targetUserId], async (ec, rowCoins) => {
                    const coinsNow = (rowCoins && rowCoins.coins) ? rowCoins.coins : 0;
                    const u = await client.users.fetch(targetUserId).catch(() => null);
                    const embed = makeEmbed({
                        title: `Profile: ${u ? u.username : 'User'}`,
                        description: 'Study Statistics',
                        fields: [
                            { name: 'Studied (total)', value: `${fmtSeconds(totalSec)}`, inline: true },
                            { name: 'TCoins', value: `${coinsNow} 🪙`, inline: true },
                            { name: 'Daily Goal', value: `${progressText}`, inline: true }
                        ],
                        thumbnail: u ? u.displayAvatarURL() : null
                    });
                    return interaction.reply({ embeds: [embed] });
                });
            });
        });
    });
    return;
}


  // TODO
  // In the todo command, add reset functionality:
if (cmd === 'todo') {
    const add = interaction.options.getString('add');
    const done = interaction.options.getInteger('done');
    const list = interaction.options.getString('list');
    const reset = interaction.options.getBoolean('reset');
    const userOpt = interaction.options.getString('user') || null;
    let targetUserId = interaction.user.id;
    
    if (userOpt) {
        if (!isAdmin(interaction.member) && !isOwner(interaction.user.id)) {
            return interaction.reply({ embeds: [makeEmbed({ title: 'No permission', description: 'Only admins/owner can manage others.' })], ephemeral: true });
        }
        targetUserId = userOpt;
    }

    if (reset) {
        // Reset todos
        db.run(`DELETE FROM todos WHERE user_id = ?`, [targetUserId], function(err) {
            if (err) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not reset todos.' })], ephemeral: true });
            const embed = makeEmbed({ title: 'Todos Reset', description: 'All todos have been cleared.' });
            interaction.reply({ embeds: [embed], ephemeral: false });
        });
        return;
    }
  if (cmd === 'todo') {
    const add = interaction.options.getString('add');
    const done = interaction.options.getInteger('done');
    const list = interaction.options.getString('list');
    const reset = interaction.options.getString('reset') || null;
    const userOpt = interaction.options.getString('user') || null;
    let targetUserId = interaction.user.id;
    if (userOpt) {
      if (!isAdmin(interaction.member) && !isOwner(interaction.user.id)) {
        return interaction.reply({ embeds: [makeEmbed({ title: 'No permission', description: 'Only admins/owner can manage others.' })], ephemeral: true });
      }
      targetUserId = userOpt;
    }

    if (reset) {
      if (reset === 'all') {
        if (!isAdmin(interaction.member) && !isOwner(interaction.user.id)) return interaction.reply({ embeds: [makeEmbed({ title: 'No permission', description: 'Only admins/owner can reset all todos.' })], ephemeral: true });
        db.run(`DELETE FROM todos`, [], (err) => { if (err) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Failed to reset todos.' })], ephemeral: true }); return interaction.reply({ embeds: [makeEmbed({ title: 'Reset', description: 'All todos cleared.' })], ephemeral: false }); });
      } else {
        const date = new Date().toISOString().slice(0,10);
        db.run(`DELETE FROM todos WHERE user_id = ?`, [targetUserId], (err) => { if (err) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Failed to reset your todos.' })], ephemeral: true }); return interaction.reply({ embeds: [makeEmbed({ title: 'Reset', description: 'Your todos have been reset.' })], ephemeral: false }); });
      }
      return;
    }

    if (add) {
      const date = new Date().toISOString().slice(0,10);
      db.run(`INSERT INTO todos (user_id, date, text, done) VALUES (?, ?, ?, 0)`, [targetUserId, date, add], function(err) {
        if (err) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not add todo.' })], ephemeral: true });
        const embed = makeEmbed({ title: 'Todo Added', description: `#${this.lastID} ${add}` });
        interaction.reply({ embeds: [embed], ephemeral: true });
        // DM also
        try { client.users.fetch(targetUserId).then(u => u.send({ embeds: [embed] }).catch(()=>{})).catch(()=>{}); } catch(e){}
      });
      return;
    } else if (done) {
      db.get(`SELECT * FROM todos WHERE id = ? AND user_id = ?`, [done, targetUserId], (err, row) => {
        if (err || !row) return interaction.reply({ embeds: [makeEmbed({ title: 'Not found', description: 'Todo not found.' })], ephemeral: true });
        if (row.done) return interaction.reply({ embeds: [makeEmbed({ title: 'Already done', description: 'That todo is already completed ✅' })], ephemeral: true });
        db.run(`UPDATE todos SET done = 1 WHERE id = ?`, [done], async (err2) => {
          if (err2) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not mark done.' })], ephemeral: true });
          await ensureUser(targetUserId);
          await addCoins(targetUserId, 10);
          const embed = makeEmbed({ title: 'Todo Completed', description: `✅ Marked todo #${done} done. You earned 10 coins.` });
          interaction.reply({ embeds: [embed], ephemeral: true });
          try { client.users.fetch(targetUserId).then(u => u.send({ embeds: [embed] }).catch(()=>{})).catch(()=>{}); } catch(e){}
        });
      });
      return;
    } else {
      const dateFilter = list === 'today' ? (new Date()).toISOString().slice(0,10) : null;
      let sql = `SELECT id, text, done, date FROM todos WHERE user_id = ?`;
      const params = [targetUserId];
      if (dateFilter) { sql += ` AND date = ?`; params.push(dateFilter); }
      db.all(sql, params, (err, rows) => {
        if (err) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not fetch todos.' })], ephemeral: true });
        if (!rows || rows.length === 0) return interaction.reply({ embeds: [makeEmbed({ title: 'No todos', description: 'No todos found.' })], ephemeral: true });
        const lines = rows.map(r => `#${r.id} ${r.done ? '✅' : '❏'} ${r.text}`);
        const embed = makeEmbed({ title: `${targetUserId === interaction.user.id ? interaction.user.username : (typeof interaction.member?.user?.username !== 'undefined' ? interaction.member.user.username : 'User')}'s Todos`, description: lines.join('\n'), timestamp: false });
        interaction.reply({ embeds: [embed], ephemeral: false });
        // DM copy
        try { client.users.fetch(targetUserId).then(u => u.send({ embeds: [embed] }).catch(()=>{})).catch(()=>{}); } catch(e){}
      });
      return;
    }
  }
}
if (cmd === 'goal') {
    const title = interaction.options.getString('title');
    const description = interaction.options.getString('description');
    const endDate = interaction.options.getString('end_date');
    const userOpt = interaction.options.getString('user') || null;
    let targetUserId = interaction.user.id;
    
    if (userOpt) {
        if (!isAdmin(interaction.member) && !isOwner(interaction.user.id)) {
            return interaction.reply({ embeds: [makeEmbed({ title: 'No permission', description: 'Only admins/owner can manage others.' })], flags: 64 });
        }
        targetUserId = userOpt;
    }

    if (title) {
        // Create a new general goal
        if (!description) {
            return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Description is required for goals.' })], flags: 64 });
        }
        
        const date = new Date().toISOString().slice(0,10);
        
        // Try with all columns first, fallback to basic insert if columns missing
        db.run(`INSERT INTO goals (user_id, date, text, done, goal_type, end_date) VALUES (?, ?, ?, 0, 'general', ?)`, 
               [targetUserId, date, `${title}: ${description}`, endDate || null], function(err) {
            if (err) {
                console.error('Error with full goal insert, trying fallback:', err);
                // Fallback: insert without the new columns
                db.run(`INSERT INTO goals (user_id, date, text, done) VALUES (?, ?, ?, 0)`, 
                       [targetUserId, date, `${title}: ${description}`], function(err2) {
                    if (err2) {
                        console.error('Error with fallback goal insert:', err2);
                        return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not add goal.' })], flags: 64 });
                    }
                    const embed = makeEmbed({ title: 'Goal Added', description: `#${this.lastID} ${title}: ${description}` });
                    interaction.reply({ embeds: [embed], flags: 0 });
                });
            } else {
                const embed = makeEmbed({ 
                    title: 'Goal Added', 
                    description: `#${this.lastID} ${title}: ${description}`,
                    fields: endDate ? [{ name: 'End Date', value: endDate }] : []
                });
                interaction.reply({ embeds: [embed], flags: 0 });
            }
        });
        return;
    } else {
        // List goals - try with goal_type filter first, fallback to all goals
        db.all(`SELECT id, text, done, date, end_date FROM goals WHERE user_id = ? AND goal_type = 'general' ORDER BY id DESC`, [targetUserId], (err, rows) => {
            if (err) {
                console.error('Error fetching goals with goal_type, trying fallback:', err);
                // Fallback: get all goals without filtering by type
                db.all(`SELECT id, text, done, date FROM goals WHERE user_id = ? ORDER BY id DESC`, [targetUserId], (err2, rows2) => {
                    if (err2) {
                        console.error('Error with fallback goal fetch:', err2);
                        return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not fetch goals.' })], flags: 64 });
                    }
                    if (!rows2 || rows2.length === 0) return interaction.reply({ embeds: [makeEmbed({ title: 'Goals', description: 'No goals found.' })], flags: 64 });
                    
                    const lines = rows2.map(r => `#${r.id} ${r.done ? '✅' : '❏'} ${r.text}`);
                    const embed = makeEmbed({ 
                        title: `${targetUserId === interaction.user.id ? 'Your' : 'User\'s'} Goals`, 
                        description: lines.join('\n') 
                    });
                    interaction.reply({ embeds: [embed], flags: 0 });
                });
            } else {
                if (!rows || rows.length === 0) return interaction.reply({ embeds: [makeEmbed({ title: 'Goals', description: 'No goals found.' })], flags: 64 });
                
                const lines = rows.map(r => `#${r.id} ${r.done ? '✅' : '❏'} ${r.text} ${r.end_date ? `(End: ${r.end_date})` : ''}`);
                const embed = makeEmbed({ 
                    title: `${targetUserId === interaction.user.id ? 'Your' : 'User\'s'} Goals`, 
                    description: lines.join('\n') 
                });
                interaction.reply({ embeds: [embed], flags: 0 });
            }
        });
        return;
    }
}

if (cmd === 'dailygoal') {
    const minutes = interaction.options.getInteger('minutes');
    const userOpt = interaction.options.getString('user') || null;
    let targetUserId = interaction.user.id;
    
    if (userOpt) {
        if (!isAdmin(interaction.member) && !isOwner(interaction.user.id)) {
            return interaction.reply({ embeds: [makeEmbed({ title: 'No permission', description: 'Only admins/owner can manage others.' })], flags: 64 });
        }
        targetUserId = userOpt;
    }

    if (minutes) {
        // Set daily goal
        if (minutes <= 0) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Minutes must be positive.' })], flags: 64 });
        
        const date = new Date().toISOString().slice(0,10);
        const seconds = minutes * 60;
        
        // Try to delete existing daily goals
        db.run(`DELETE FROM goals WHERE user_id = ? AND goal_type = 'daily'`, [targetUserId], (err) => {
            if (err) {
                console.error('Error deleting daily goals, trying without goal_type filter:', err);
                // If goal_type column doesn't exist, just continue
            }
            
            // Add new daily goal - try with all columns first
            db.run(`INSERT INTO goals (user_id, date, text, done, goal_type, target_seconds) VALUES (?, ?, ?, 0, 'daily', ?)`, 
                   [targetUserId, date, `Daily goal: ${minutes} minutes`, seconds], function(err) {
                if (err) {
                    console.error('Error inserting daily goal, trying fallback:', err);
                    // Fallback: insert without the special columns
                    db.run(`INSERT INTO goals (user_id, date, text, done) VALUES (?, ?, ?, 0)`, 
                           [targetUserId, date, `Daily goal: ${minutes} minutes`], function(err2) {
                        if (err2) {
                            console.error('Error with fallback daily goal insert:', err2);
                            return interaction.reply({ embeds: [makeEmbed({ title: 'Database Error', description: 'Could not set daily goal. Please try again.' })], flags: 64 });
                        }
                        const embed = makeEmbed({ title: 'Daily Goal Set', description: `Daily goal set to ${minutes} minutes (basic)` });
                        interaction.reply({ embeds: [embed], flags: 0 });
                    });
                } else {
                    const embed = makeEmbed({ title: 'Daily Goal Set', description: `Daily goal set to ${minutes} minutes` });
                    interaction.reply({ embeds: [embed], flags: 0 });
                }
            });
        });
        return;
    } else {
        // Show current daily goal - try with goal_type filter first
        db.get(`SELECT target_seconds FROM goals WHERE user_id = ? AND goal_type = 'daily' ORDER BY id DESC LIMIT 1`, [targetUserId], (err, row) => {
            if (err) {
                console.error('Error fetching daily goal, trying fallback:', err);
                // Fallback: get the most recent goal
                db.get(`SELECT text FROM goals WHERE user_id = ? ORDER BY id DESC LIMIT 1`, [targetUserId], (err2, row2) => {
                    if (err2 || !row2) {
                        return interaction.reply({ embeds: [makeEmbed({ title: 'Daily Goal', description: 'No daily goal set.' })], flags: 64 });
                    }
                    // Try to extract minutes from the goal text
                    const match = row2.text.match(/(\d+)\s*minutes?/);
                    if (match) {
                        const embed = makeEmbed({ title: 'Daily Goal', description: `Current daily goal: ${match[1]} minutes` });
                        interaction.reply({ embeds: [embed], flags: 0 });
                    } else {
                        const embed = makeEmbed({ title: 'Daily Goal', description: `Current goal: ${row2.text}` });
                        interaction.reply({ embeds: [embed], flags: 0 });
                    }
                });
            } else {
                if (!row) return interaction.reply({ embeds: [makeEmbed({ title: 'Daily Goal', description: 'No daily goal set.' })], flags: 64 });
                
                const minutes = Math.floor(row.target_seconds / 60);
                const embed = makeEmbed({ title: 'Daily Goal', description: `Current daily goal: ${minutes} minutes` });
                interaction.reply({ embeds: [embed], flags: 0 });
            }
        });
        return;
    }
}

  // SHOP
  if (cmd === 'shop') {
    const listOpt = interaction.options.getString('list');
    const buy = interaction.options.getInteger('buy');
    if (listOpt === 'list' || (!listOpt && !buy)) {
      db.all(`SELECT id, name, description, price FROM shop_items`, [], (err, rows) => {
        if (err || !rows) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not fetch shop items.' })], ephemeral: true });
        const lines = rows.map(r => `#${r.id} - ${r.name} (${r.price} coins): ${r.description}`);
        const embed = makeEmbed({ title: 'Shop Items', description: lines.join('\n') });
        return interaction.reply({ embeds: [embed], ephemeral: false });
      });
      return;
    } else if (buy) {
      await ensureUser(interaction.user.id);
      db.get(`SELECT * FROM shop_items WHERE id = ?`, [buy], (err, item) => {
        if (err || !item) return interaction.reply({ embeds: [makeEmbed({ title: 'Not found', description: 'Item not found.' })], ephemeral: true });
        db.get(`SELECT coins FROM users WHERE id = ?`, [interaction.user.id], (err2, row) => {
          if (err2 || !row) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not fetch your coins.' })], ephemeral: true });
          if (row.coins < item.price) return interaction.reply({ embeds: [makeEmbed({ title: 'Not enough coins', description: `Need ${item.price} coins but you have ${row.coins}.` })], ephemeral: true });
          db.run(`UPDATE users SET coins = coins - ? WHERE id = ?`, [item.price, interaction.user.id], (err3) => {
            if (err3) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Purchase failed.' })], ephemeral: true });
            db.run(`INSERT INTO purchases (user_id, item_id, bought_at) VALUES (?, ?, ?)`, [interaction.user.id, item.id, Date.now()], function(err4) {
              if (err4) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Failed to record purchase.' })], ephemeral: true });
              return interaction.reply({ embeds: [makeEmbed({ title: 'Purchase successful', description: `You bought "${item.name}". ${item.description}` })], ephemeral: true });
            });
          });
        });
      });
      return;
    }
  }

  // GROUP create/join/leave/stats (expanded members activity)
  if (cmd === 'group') {
    const create = interaction.options.getString('create');
    const join = interaction.options.getString('join');
    const leave = interaction.options.getString('leave');
    const stats = interaction.options.getString('stats');

    if (create) {
      db.run(`INSERT INTO groups (name, creator_id) VALUES (?, ?)`, [create, interaction.user.id], function(err) {
        if (err) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not create group (maybe exists).' })], ephemeral: true });
        const groupId = this.lastID;
        db.run(`INSERT INTO group_members (group_id, user_id) VALUES (?, ?)`, [groupId, interaction.user.id]); // add creator
        return interaction.reply({ embeds: [makeEmbed({ title: 'Group created', description: `Created group "${create}" (id ${groupId}). You were added.` })], ephemeral: false });
      });
      return;
    } else if (join) {
      db.get(`SELECT id FROM groups WHERE name = ?`, [join], (err, row) => {
        if (err || !row) return interaction.reply({ embeds: [makeEmbed({ title: 'Not found', description: 'Group not found.' })], ephemeral: true });
        db.run(`INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)`, [row.id, interaction.user.id], (err2) => {
          if (err2) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not join group.' })], ephemeral: true });
          return interaction.reply({ embeds: [makeEmbed({ title: 'Joined', description: `Joined group ${join}.` })], ephemeral: true });
        });
      });
      return;
    } else if (leave) {
      db.get(`SELECT id FROM groups WHERE name = ?`, [leave], (err, row) => {
        if (err || !row) return interaction.reply({ embeds: [makeEmbed({ title: 'Not found', description: 'Group not found.' })], ephemeral: true });
        db.run(`DELETE FROM group_members WHERE group_id = ? AND user_id = ?`, [row.id, interaction.user.id], (err2) => {
          if (err2) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not leave group' })], ephemeral: true });
          return interaction.reply({ embeds: [makeEmbed({ title: 'Left', description: `Left group ${leave}.` })], ephemeral: true });
        });
      });
      return;
    } else if (stats) {
      // expanded: show what each member did (todos done, goals done, sessions time, coins)
      db.get(`SELECT id FROM groups WHERE name = ?`, [stats], (err, gRow) => {
        if (err || !gRow) return interaction.reply({ embeds: [makeEmbed({ title: 'Not found', description: 'Group not found.' })], ephemeral: true });
        db.all(`SELECT user_id FROM group_members WHERE group_id = ?`, [gRow.id], (err2, members) => {
          if (err2) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not fetch members' })], ephemeral: true });
          if (!members || members.length === 0) return interaction.reply({ embeds: [makeEmbed({ title: 'Empty', description: 'No members in group.' })], ephemeral: true });
          const ids = members.map(m => `'${m.user_id}'`).join(',');
          // fetch aggregate info
          db.all(`SELECT id, total_seconds_studied, coins FROM users WHERE id IN (${ids})`, [], (err3, rows) => {
            if (err3) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Could not compute stats.' })], ephemeral: true });
            // also compute todos/goals completed count per user
            const promises = rows.map(r => new Promise((res) => {
              db.get(`SELECT COUNT(*) as tdone FROM todos WHERE user_id = ? AND done = 1`, [r.id], (e1, rowT) => {
                db.get(`SELECT COUNT(*) as gdone FROM goals WHERE user_id = ? AND done = 1`, [r.id], (e2, rowG) => {
                  res({ id: r.id, studied: r.total_seconds_studied || 0, coins: r.coins || 0, todos_done: (rowT && rowT.tdone) || 0, goals_done: (rowG && rowG.gdone) || 0 });
                });
              });
            }));
            Promise.all(promises).then(results => {
              const lines = results.map(r => `<@${r.id}> - ${fmtSeconds(r.studied)} studied - ${r.coins} coins - Todos done: ${r.todos_done} - Goals done: ${r.goals_done}`);
              return interaction.reply({ embeds: [makeEmbed({ title: `Stats for group ${stats}`, description: lines.join('\n') })], ephemeral: false });
            }).catch(()=> {
              return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Failed to compute detailed stats.' })], ephemeral: true });
            });
          });
        });
      });
      return;
    } else {
      return interaction.reply({ embeds: [makeEmbed({ title: 'Group usage', description: '/group create:<name> | join:<name> | leave:<name> | stats:<name>' })], ephemeral: true });
    }
  }

  // givecoins
  if (cmd === 'givecoins') {
    const member = interaction.member;
    if (!isAdmin(member) && !isOwner(interaction.user.id)) return interaction.reply({ embeds: [makeEmbed({ title: 'No permission', description: 'You need admin or owner privileges.' })], ephemeral: true });
    const uid = interaction.options.getString('user_id');
    const amount = interaction.options.getInteger('amount');
    ensureUser(uid).then(() => {
      db.run(`UPDATE users SET coins = coins + ? WHERE id = ?`, [amount, uid], (err) => {
        if (err) return interaction.reply({ embeds: [makeEmbed({ title: 'Error', description: 'Failed to add coins.' })], ephemeral: true });
        return interaction.reply({ embeds: [makeEmbed({ title: 'Given', description: `Added ${amount} coins to ${uid}.` })], ephemeral: true });
      });
    });
    return;
  }

  // RESET (owner)
  if (cmd === 'reset') {
    const scope = interaction.options.getString('scope');
    const userOpt = interaction.options.getString('user') || null;
    if (!isOwner(interaction.user.id)) return interaction.reply({ embeds: [makeEmbed({ title: 'No permission', description: 'Only the owner can run reset.' })], ephemeral: true });

    if (scope === 'all') {
      // wipe all tables
      db.serialize(() => {
        db.run(`DELETE FROM users`);
        db.run(`DELETE FROM todos`);
        db.run(`DELETE FROM goals`);
        db.run(`DELETE FROM groups`);
        db.run(`DELETE FROM group_members`);
        db.run(`DELETE FROM active_sessions`);
        db.run(`DELETE FROM sessions`);
        db.run(`DELETE FROM weekly_stats`);
        db.run(`DELETE FROM purchases`);
      });
      return interaction.reply({ embeds: [makeEmbed({ title: 'Reset', description: 'All data has been wiped (owner command).' })], ephemeral: false });
    } else if (scope === 'user') {
      if (!userOpt) return interaction.reply({ embeds: [makeEmbed({ title: 'Missing user', description: 'Provide user id when scope=user.' })], ephemeral: true });
      db.serialize(() => {
        db.run(`DELETE FROM users WHERE id = ?`, [userOpt]);
        db.run(`DELETE FROM todos WHERE user_id = ?`, [userOpt]);
        db.run(`DELETE FROM goals WHERE user_id = ?`, [userOpt]);
        db.run(`DELETE FROM active_sessions WHERE user_id = ?`, [userOpt]);
        db.run(`DELETE FROM sessions WHERE user_id = ?`, [userOpt]);
        db.run(`DELETE FROM weekly_stats WHERE user_id = ?`, [userOpt]);
        db.run(`DELETE FROM purchases WHERE user_id = ?`, [userOpt]);
        db.run(`DELETE FROM group_members WHERE user_id = ?`, [userOpt]);
      });
      return interaction.reply({ embeds: [makeEmbed({ title: 'Reset user', description: `Data for ${userOpt} cleared.` })], ephemeral: false });
    } else {
      return interaction.reply({ embeds: [makeEmbed({ title: 'Invalid scope', description: 'Use all or user' })], ephemeral: true });
    }
  }

  // RECAP (daily/weekly/monthly) - same as earlier but for user or admin viewing others
  if (cmd === 'recap') {
    const range = (interaction.options.getString('range') || 'daily').toLowerCase();
    const userOpt = interaction.options.getString('user') || null;
    const member = interaction.member;

    let targetUserId = interaction.user.id;
    if (userOpt) {
      if (!isAdmin(member) && !isOwner(interaction.user.id)) {
        return interaction.reply({ embeds: [makeEmbed({ title: 'No permission', description: 'Only admins/owner can view other users recap.' })], ephemeral: true });
      }
      targetUserId = userOpt;
    }

    // compute start timestamp
    const now = new Date();
    let startTime = new Date();
    if (range === 'daily') { startTime.setHours(0,0,0,0); }
    else if (range === 'weekly') {
      const day = startTime.getDay();
      const diff = startTime.getDate() - day + (day === 0 ? -6 : 1);
      startTime.setDate(diff);
      startTime.setHours(0,0,0,0);
    } else if (range === 'monthly') {
      startTime.setDate(1);
      startTime.setHours(0,0,0,0);
    } else {
      return interaction.reply({ embeds: [makeEmbed({ title: 'Invalid range', description: 'Use daily|weekly|monthly' })], ephemeral: true });
    }

    const startTs = startTime.getTime();

    db.get(`SELECT SUM(seconds) as seconds FROM sessions WHERE user_id = ? AND started_at >= ?`, [targetUserId, startTs], (err, row) => {
      const totalSeconds = (row && row.seconds) ? row.seconds : 0;
      const startIso = new Date(startTs).toISOString().slice(0,10);
      const userField = targetUserId === interaction.user.id ? 'Your' : `<@${targetUserId}>'s`;
      db.get(`SELECT COUNT(*) as doneTodos FROM todos WHERE user_id = ? AND done = 1 AND date >= ?`, [targetUserId, startIso], (err2, row2) => {
        const doneTodos = (row2 && row2.doneTodos) ? row2.doneTodos : 0;
        db.get(`SELECT COUNT(*) as doneGoals FROM goals WHERE user_id = ? AND done = 1 AND date >= ?`, [targetUserId, startIso], (err3, row3) => {
          const doneGoals = (row3 && row3.doneGoals) ? row3.doneGoals : 0;
          db.get(`SELECT coins FROM users WHERE id = ?`, [targetUserId], (err4, row4) => {
            const coinsNow = (row4 && row4.coins) ? row4.coins : 0;
            const embed = makeEmbed({
              title: `${userField} recap (${range})`,
              fields: [
                { name: 'Study time', value: `${fmtSeconds(totalSeconds)}`, inline: true },
                { name: 'Todos completed', value: `${doneTodos}`, inline: true },
                { name: 'Goals completed', value: `${doneGoals}`, inline: true },
                { name: 'Coins (current)', value: `${coinsNow}`, inline: true }
              ]
            });
            return interaction.reply({ embeds: [embed], ephemeral: true });
          });
        });
      });
    });
    return;
  }

  // other commands handled earlier (givecoins handled above)
});

// --- Weekly scheduled job (cron) ---
// Run at Sunday 00:00 (midnight) server time. Compute winners per group and reward.
cron.schedule('0 0 * * 0', async () => {
  try {
    console.log('Weekly job running: computing winners...');
    // compute week key like YYYY-W## (ISO week)
    function isoWeekKey(d = new Date()) {
      const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
      // Thursday in current week decides the year.
      date.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay()||7));
      const yearStart = new Date(Date.UTC(date.getUTCFullYear(),0,1));
      const weekNo = Math.ceil((((date - yearStart) / 86400000) + 1)/7);
      return `${date.getUTCFullYear()}-W${weekNo}`;
    }
    const weekKey = isoWeekKey();

    // for each group, pick top performer by sessions (study time) during last 7 days
    db.all(`SELECT id, name FROM groups`, [], (err, groups) => {
      if (err || !groups) return;
      groups.forEach(g => {
        db.all(`SELECT user_id FROM group_members WHERE group_id = ?`, [g.id], (err2, members) => {
          if (err2 || !members || members.length === 0) return;
          const ids = members.map(m => `'${m.user_id}'`).join(',');
          // sum sessions for members in last 7 days
          const since = Date.now() - (7*24*60*60*1000);
          db.all(`SELECT user_id, SUM(seconds) as ssum FROM sessions WHERE user_id IN (${ids}) AND started_at >= ? GROUP BY user_id ORDER BY ssum DESC LIMIT 1`, [since], (err3, rows) => {
            if (err3 || !rows || rows.length === 0) return;
            const winner = rows[0];
            const reward = 200; // arbitrary
            addCoins(winner.user_id, reward).catch(()=>{});
            // store in weekly_stats
            db.run(`INSERT INTO weekly_stats (user_id, week, todos_done, goals_done, study_time, coins_earned) VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(user_id, week) DO UPDATE SET coins_earned = coins_earned + ?`,
              [winner.user_id, weekKey, 0, 0, winner.ssum || 0, reward, reward]
            );
            // notify a 'general' channel if exists on a server where group exists (we don't associate groups to guilds currently)
            // We'll broadcast to every guild where the winner is a member and bot can post to 'general' channel
            client.guilds.cache.forEach(guild => {
              const channel = guild.channels.cache.find(c => c.name === 'general' && c.isTextBased && c.permissionsFor(guild.members.me).has('SendMessages'));
              if (channel) {
                channel.send({ embeds: [makeEmbed({ title: '🏆 Weekly Group Winner', description: `<@${winner.user_id}> is the top study performer in group "${g.name}" and earned ${reward} coins this week!` })] }).catch(()=>{});
              }
            });
          });
        });
      });
    });
  } catch (e) {
    console.error('Weekly job failed', e);
  }
});

// --- Restore persisted sessions when client is ready ---
client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  // Restore sessions
  await restoreActiveSessionsOnStartup();
});

// --- graceful shutdown ---
process.on('SIGINT', () => {
  console.log('Shutting down, clearing intervals and closing DB...');
  for (const s of pomodoroSessions.values()) {
    clearInterval(s.intervalRef);
    try {
      const g = client.guilds.cache.get(s.guildId);
      if (g) {
        const ch = g.channels.cache.get(s.currentChannelId);
        if (ch) ch.delete('Bot shutting down').catch(()=>{});
      }
    } catch(e){}
  }
  db.close();
  process.exit(0);
});

// --- login ---
client.login(TOKEN);


console.log("Commands loaded:", commands.length);
