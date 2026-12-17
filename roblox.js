const config = require("./config");

const cloud = "https://apis.roblox.com/cloud/v2";
const group = `${cloud}/groups/${config.groupId}`;
let roleList = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(url, options = {}, tries = 3) {
  const headers = { "x-api-key": process.env.ROBLOX_API_KEY };
  if (options.body) headers["content-type"] = "application/json";
  const res = await fetch(url, { ...options, headers });
  if (res.status === 429 && tries > 1) {
    await sleep(5000);
    return request(url, options, tries - 1);
  }
  const text = await res.text();
  if (!res.ok) {
    const error = new Error(`Roblox ${res.status}: ${text.slice(0, 200)}`);
    error.status = res.status;
    throw error;
  }
  return text ? JSON.parse(text) : {};
}

const entryUrl = (store, key) => `${cloud}/universes/${config.universeId}/data-stores/${store}/entries/${key}`;

async function getEntry(store, key) {
  try {
    const data = await request(entryUrl(store, key));
    return data.value ?? null;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function setEntry(store, key, value) {
  await request(`${entryUrl(store, key)}?allowMissing=true`, { method: "PATCH", body: JSON.stringify({ value }) });
}

async function joinRequests() {
  const data = await request(`${group}/join-requests?maxPageSize=20`);
  return data.groupJoinRequests ?? [];
}

async function accept(path) {
  await request(`${cloud}/${path}:accept`, { method: "POST", body: "{}" });
}

async function membership(userId) {
  const filter = encodeURIComponent(`user == 'users/${userId}'`);
  const data = await request(`${group}/memberships?filter=${filter}`);
  return data.groupMemberships?.[0] ?? null;
}

async function groupRoles() {
  if (roleList) return roleList;
  const found = [];
  let token = "";
  do {
    const page = token ? `&pageToken=${encodeURIComponent(token)}` : "";
    const data = await request(`${group}/roles?maxPageSize=20${page}`);
    found.push(...(data.groupRoles ?? []));
    token = data.nextPageToken ?? "";
  } while (token);
  if (!found.some((entry) => entry.displayName === config.freeAgentRole)) {
    throw new Error(`Group has no role named ${config.freeAgentRole}`);
  }
  roleList = found;
  return roleList;
}

async function giveFreeAgent(member) {
  const list = await groupRoles();
  const target = list.find((entry) => entry.displayName === config.freeAgentRole);
  const held = [member.role, ...(member.roles ?? [])].filter(Boolean);
  if (held.includes(target.path)) return;
  try {
    await request(`${cloud}/${member.path}:assignRole`, { method: "POST", body: JSON.stringify({ role: target.path }) });
  } catch (error) {
    if (list.some((entry) => held.includes(entry.path) && entry.rank > target.rank)) return;
    throw error;
  }
}

module.exports = { getEntry, setEntry, joinRequests, accept, membership, giveFreeAgent };
