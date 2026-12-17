const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });
const {
  Client, GatewayIntentBits, Events, ChannelType, PermissionFlagsBits, ActionRowBuilder,
  ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags, SlashCommandBuilder
} = require("discord.js");
const config = require("./config");
const roblox = require("./roblox");

for (const name of ["DISCORD_TOKEN", "ROBLOX_API_KEY", "GUILD_ID"]) {
  if (!process.env[name]) {
    console.error(`Missing ${name} in .env`);
    process.exit(1);
  }
}

const stateFile = path.join(__dirname, "state.json");
const state = { links: {}, lastSeq: 0, messages: {}, channels: {} };
let pending = null;
let writing = null;

async function load() {
  const saved = await roblox.getEntry("HubBot", "state");
  if (saved) {
    Object.assign(state, JSON.parse(saved));
    console.log("Data loaded from Roblox");
    return;
  }
  if (!fs.existsSync(stateFile)) throw new Error("No saved data yet. Start the bot on your Mac once first.");
  Object.assign(state, JSON.parse(fs.readFileSync(stateFile, "utf8")));
  await roblox.setEntry("HubBot", "state", JSON.stringify(state));
  console.log("Data saved to Roblox");
}

function push() {
  pending = null;
  writing = roblox.setEntry("HubBot", "state", JSON.stringify(state)).catch((error) => {
    console.error(`State: ${error.message}`);
    pending ??= setTimeout(push, 30000);
  });
  return writing;
}

function save() {
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(state, null, 2));
  fs.renameSync(`${stateFile}.tmp`, stateFile);
  pending ??= setTimeout(push, 2000);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
const misses = new Map();
const roles = {};
const channels = {};
let guild = null;
let cursor = 0;

const key = (userId) => `User_${userId}`;
const isLinkedTo = (discordId) => Object.keys(state.links).find((userId) => state.links[userId].discordId === discordId);

const welcomeText = () =>
  `👋 **Welcome to the ${config.leagueName}!**\n\nTo get your league role:\n` +
  `**1.** Join the group: <${config.groupUrl}>\n` +
  `**2.** Join the game once, that signs you up: <${config.gameUrl}>\n` +
  `**3.** Press **Link account** in ${channels.link} and enter the code from the game's League Hub setup.`;

async function dm(discordId, content) {
  try {
    const user = await client.users.fetch(discordId);
    await user.send(content);
  } catch {
    console.log(`Could not DM ${discordId}`);
  }
}

const plain = (name) => name.normalize("NFKD").toLowerCase().replace(/[^a-z]/g, "");

const findRole = (name) => guild.roles.cache.find((role) => plain(role.name) === plain(name));

async function ensureRole(name, color) {
  return findRole(name) ?? guild.roles.create({ name, color });
}

const roleName = (name) => plain(name.replace(/^\s*\[[^\]]*\]/, ""));

const teamRole = (id) => guild.roles.cache.find((role) => roleName(role.name) === plain(config.teams[id]));

function teamOf(member) {
  const held = member.roles.cache.map((role) => roleName(role.name));
  return Object.keys(config.teams).find((id) => held.includes(plain(config.teams[id]))) ?? "";
}

const memberOf = (discordId) =>
  guild.members.fetch(discordId).catch((error) => (error.code === 10007 ? null : undefined));

async function pushLink(userId, changes = {}) {
  const link = state.links[userId];
  const value = { linked: true, ranked: link.ranked, team: link.team ?? "", ...changes };
  await roblox.setEntry("HubLinks", key(userId), value);
  link.sent = value.team;
}

const findText = (name) =>
  guild.channels.cache.find((channel) => channel.type === ChannelType.GuildText && plain(channel.name) === plain(name));

async function postOnce(channel, id, payload) {
  if (state.messages[id]) {
    const kept = await channel.messages
      .edit(state.messages[id], payload)
      .then(() => true)
      .catch((error) => error.code !== 10008);
    if (kept) return;
  }
  const message = await channel.send(payload);
  state.messages[id] = message.id;
  save();
}

async function setup() {
  await guild.roles.fetch();
  await guild.channels.fetch();
  roles.verified = await ensureRole(config.verifiedRole, 0x2fbf71);
  roles.freeAgent = await ensureRole(config.freeAgentRole, 0x99aab5);

  const { ViewChannel: view, SendMessages: send } = PermissionFlagsBits;
  const open = [
    { id: guild.roles.everyone.id, allow: [view], deny: [send] },
    { id: client.user.id, allow: [view, send] }
  ];

  channels.link = guild.channels.cache.get(state.channels.link) ?? findText("link-account");
  let category = channels.link?.parentId
    ? guild.channels.cache.get(channels.link.parentId)
    : guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && plain(c.name) === plain(config.category));
  category ??= await guild.channels.create({ name: config.category, type: ChannelType.GuildCategory });

  const inHub = (name) =>
    guild.channels.cache.find((c) => c.parentId === category.id && plain(c.name) === plain(name));
  const make = (name) =>
    guild.channels.create({ name, type: ChannelType.GuildText, parent: category.id, permissionOverwrites: open });

  channels.link ??= await make("link-account");
  channels.welcome = guild.channels.cache.get(state.channels.welcome) ?? inHub("welcome") ?? (await make("welcome"));
  channels.transactions = findText(config.transactionsChannel);
  if (!channels.transactions) console.error(`No #${config.transactionsChannel} channel found`);

  state.channels = { link: channels.link.id, welcome: channels.welcome.id };
  save();

  await postOnce(channels.welcome, "welcome", { content: welcomeText() });
  await postOnce(channels.link, "link", {
    content: "**Link your account**\nJoin the game and open the League Hub setup, then press the button and enter your code.",
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("link_start").setLabel("Link account").setStyle(ButtonStyle.Success)
      )
    ]
  });

  await guild.commands.create(new SlashCommandBuilder().setName("link").setDescription("Link your Roblox account"));
}

async function announce(content) {
  if (!channels.transactions) return;
  await channels.transactions
    .send({ content, allowedMentions: { parse: [] } })
    .catch((error) => console.error(`Transaction post: ${error.message}`));
}

async function setRole(member, role, want) {
  if (!role || member.roles.cache.has(role.id) === want) return;
  try {
    await (want ? member.roles.add(role) : member.roles.remove(role));
  } catch (error) {
    console.error(`Role ${role.name}: ${error.message}. Move the bot's role above it in Server Settings.`);
  }
}

async function applyRoles(userId) {
  const link = state.links[userId];
  if (!link) return;
  const member = await memberOf(link.discordId);
  if (!member) return;
  if (link.paused) {
    await setRole(member, roles.verified, false);
    await setRole(member, roles.freeAgent, false);
    return;
  }
  await setRole(member, roles.verified, true);
  await setRole(member, roles.freeAgent, !teamOf(member));
}

async function syncTeam(userId) {
  const link = state.links[userId];
  if (!link) return;
  const member = await memberOf(link.discordId);
  if (member === undefined) return;
  const team = member ? teamOf(member) : "";
  if (team === link.team && team === link.sent) return;
  await pushLink(userId, { team });
  link.team = team;
  save();
  await applyRoles(userId);
}

async function changeTeam(userId, id, add) {
  const link = state.links[userId];
  const member = await memberOf(link.discordId);
  if (!member) return;
  if (add) {
    const role = teamRole(id);
    if (!role) return console.error(`No Discord role for ${config.teams[id]}`);
    for (const other of Object.keys(config.teams)) if (other !== id) await setRole(member, teamRole(other), false);
    await setRole(member, role, true);
  } else {
    await setRole(member, teamRole(id), false);
  }
  await guild.members.fetch({ user: link.discordId, force: true });
  await syncTeam(userId);
}

async function tryRank(userId) {
  const link = state.links[userId];
  if (!link || link.ranked) return false;
  const member = await roblox.membership(userId);
  if (!member) return false;
  await roblox.giveFreeAgent(member);
  await pushLink(userId, { ranked: true });
  link.ranked = true;
  save();
  return true;
}

function linkModal() {
  return new ModalBuilder()
    .setCustomId("link_modal")
    .setTitle("Link your account")
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("code")
          .setLabel("Code from the game")
          .setStyle(TextInputStyle.Short)
          .setMinLength(6)
          .setMaxLength(10)
          .setRequired(true)
      )
    );
}

async function linkWithCode(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const recent = (misses.get(interaction.user.id) ?? []).filter((at) => Date.now() - at < 10 * 60 * 1000);
  if (recent.length >= 5) return interaction.editReply("Too many wrong codes. Wait 10 minutes and try again.");
  const code = interaction.fields.getTextInputValue("code").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const entry = code.length === 6 ? await roblox.getEntry("HubCodes", code) : null;
  if (!entry?.userId || entry.used || entry.expires * 1000 < Date.now()) {
    misses.set(interaction.user.id, [...recent, Date.now()]);
    return interaction.editReply(`That code is wrong or expired. Open the League Hub setup in game to get your code: <${config.gameUrl}>`);
  }
  const userId = String(entry.userId);
  const existing = state.links[userId];
  if (existing && existing.discordId !== interaction.user.id) {
    return interaction.editReply("That Roblox account is already linked to someone else.");
  }
  const member = await memberOf(interaction.user.id);
  const team = member ? teamOf(member) : "";

  const previous = isLinkedTo(interaction.user.id);
  if (previous && previous !== userId) {
    delete state.links[previous];
    await roblox.setEntry("HubLinks", key(previous), { linked: false, ranked: false });
  }

  await roblox.setEntry("HubLinks", key(userId), { linked: true, ranked: false, team });
  state.links[userId] = {
    discordId: interaction.user.id,
    name: entry.name,
    team,
    sent: team,
    ranked: false,
    paused: false
  };
  save();
  misses.delete(interaction.user.id);
  await roblox.setEntry("HubCodes", code, { used: true }).catch((error) => console.error("Code:", error.message));
  await applyRoles(userId);
  await tryRank(userId).catch((error) => console.error("Rank:", error.message));
  await interaction.editReply(`✅ Linked to Roblox account **${entry.name}**. ${team ? `Your team is the **${config.teams[team]}**.` : "You are a free agent."}`);
  await dm(interaction.user.id, `✅ Linked to Roblox account **${entry.name}**. You will get DMs here about offers and releases.`);
}

async function handleJoinRequests() {
  for (const request of await roblox.joinRequests()) {
    const userId = request.user.split("/")[1];
    if (!(await roblox.getEntry("HubPlayers", key(userId)))) continue;
    await roblox.accept(request.path);
    console.log(`Accepted ${userId} into the group`);
    if (state.links[userId]) state.links[userId].ranked = false;
    save();
  }
}

async function handleRanks() {
  const waiting = Object.keys(state.links).filter((id) => !state.links[id].ranked && !state.links[id].paused);
  for (const userId of waiting.slice(0, 10)) await tryRank(userId);
}

async function handleEvent(event) {
  const link = state.links[event.userId];
  const team = config.teams[event.team];
  if (event.type === "offer" && link && team) {
    await dm(link.discordId, `📨 The **${team}** sent you an offer. Open the League Hub in game to accept or decline.`);
  } else if (event.type === "signed" && team) {
    if (link) await changeTeam(event.userId, event.team, true);
    await announce(`✍️ **${event.name}** signed with the **${team}**.`);
  } else if (event.type === "release") {
    if (link && team) {
      await changeTeam(event.userId, event.team, false);
      await dm(link.discordId, `You were released by the **${team}**.`);
    }
    await announce(`**${event.name}** was released${team ? ` by the **${team}**` : ""}.`);
  }
}

async function handleEvents() {
  const feed = await roblox.getEntry("HubFeed", "events");
  if (!feed?.list) return;
  if (feed.seq < state.lastSeq) state.lastSeq = 0;
  for (const event of feed.list) {
    if (event.seq <= state.lastSeq) continue;
    await handleEvent(event);
    state.lastSeq = event.seq;
    save();
  }
}

async function handleMembership() {
  const ids = Object.keys(state.links);
  for (let step = 0; step < Math.min(10, ids.length); step++) {
    const userId = ids[cursor++ % ids.length];
    const link = state.links[userId];
    const member = await roblox.membership(userId);
    if (!member && link.ranked) {
      link.ranked = false;
      link.paused = true;
      save();
      await pushLink(userId);
      await applyRoles(userId);
      await dm(link.discordId, `👋 You are registered but not in the group anymore, so your access is paused. Join it again to get it back: <${config.groupUrl}>`);
    } else if (member && link.paused) {
      link.paused = false;
      save();
      await applyRoles(userId);
      await dm(link.discordId, `👋 Welcome back to the ${config.leagueName}!`);
    }
  }
}

async function handleTeams() {
  for (const userId of Object.keys(state.links))
    await syncTeam(userId).catch((error) => console.error(`Team ${userId}: ${error.message}`));
}

async function syncLinks() {
  const missing = Object.keys(config.teams).filter((id) => !teamRole(id)).map((id) => config.teams[id]);
  console.log(`Team roles found: ${30 - missing.length}/30${missing.length ? `, missing ${missing.join(", ")}` : ""}`);
  for (const [userId, link] of Object.entries(state.links)) {
    const member = await memberOf(link.discordId);
    if (member !== undefined) link.team = member ? teamOf(member) : "";
    await pushLink(userId)
      .then(() => console.log(`Synced ${userId} ${link.team || "free agent"}`))
      .catch((error) => console.error(`Sync ${userId}: ${error.message}`));
    save();
    await applyRoles(userId);
  }
}

async function cycle() {
  for (const [label, task] of [
    ["Join requests", handleJoinRequests],
    ["Ranks", handleRanks],
    ["Events", handleEvents],
    ["Teams", handleTeams],
    ["Membership", handleMembership]
  ]) {
    try {
      await task();
    } catch (error) {
      console.error(`${label}: ${error.message}`);
    }
  }
  setTimeout(cycle, 30000);
}

client.once(Events.ClientReady, async () => {
  try {
    guild = await client.guilds.fetch(process.env.GUILD_ID);
    await setup();
    console.log(`Ready in ${guild.name}`);
    await roblox.getEntry("HubCodes", "_check")
      .then(() => console.log("Code store readable"))
      .catch((error) => console.error(`Code store: ${error.message}`));
    await syncLinks();
    cycle();
  } catch (error) {
    console.error("Setup failed:", error.message);
    process.exit(1);
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if ((interaction.isChatInputCommand() && interaction.commandName === "link") || (interaction.isButton() && interaction.customId === "link_start")) {
      await interaction.showModal(linkModal());
    } else if (interaction.isModalSubmit() && interaction.customId === "link_modal") {
      await linkWithCode(interaction);
    }
  } catch (error) {
    console.error("Interaction:", error.message);
    const content = "Something went wrong. Try again in a minute.";
    if (interaction.deferred || interaction.replied) await interaction.editReply(content).catch(() => {});
    else await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
});

client.on(Events.GuildMemberAdd, async (member) => {
  if (member.guild.id !== process.env.GUILD_ID) return;
  try {
    const userId = isLinkedTo(member.id);
    if (userId) {
      await syncTeam(userId);
      await applyRoles(userId);
      await dm(member.id, `👋 Welcome back to the ${config.leagueName}!`);
    } else {
      await dm(member.id, welcomeText());
    }
  } catch (error) {
    console.error("Member join:", error.message);
  }
});

client.on(Events.GuildMemberUpdate, async (_, member) => {
  if (member.guild.id !== process.env.GUILD_ID) return;
  try {
    const userId = isLinkedTo(member.id);
    if (userId) await syncTeam(userId);
  } catch (error) {
    console.error("Member update:", error.message);
  }
});

process.on("unhandledRejection", (error) => console.error("Unhandled:", error?.message ?? error));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    if (pending) {
      clearTimeout(pending);
      push();
    }
    await writing;
    process.exit(0);
  });
}

if (process.env.PORT) {
  require("http")
    .createServer((request, response) => response.end(client.isReady() ? "online" : "offline"))
    .listen(process.env.PORT);
}

load()
  .then(() => client.login(process.env.DISCORD_TOKEN))
  .catch((error) => {
    console.error("Start failed:", error.message);
    process.exit(1);
  });
