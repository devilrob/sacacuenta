/** Author: Roberto Martin — www.getconnection.us */
import { check, docker, finish, note } from './lib.mjs';

/**
 * Whether two images hold the same files: the one of the release, and another built from the same commit.
 *
 *   node tests/release/same-image.mjs <image> <image>
 *
 * Next.js draws a name for each build and keys for two of its functions (draft mode and server actions), which SacaCuenta does not use. Those values are read
 * from each image and replaced by their names before comparing. Everything else has to be equal, byte by byte.
 */

const PRINT = `
const fs = require("node:fs"), { createHash } = require("node:crypto"), path = require("node:path");
const next = "/app/.next/", json = (f) => JSON.parse(fs.readFileSync(next + f, "utf8"));
const names = [[fs.readFileSync(next + "BUILD_ID", "utf8").trim(), "BUILD_ID"]];
for (const [key, value] of Object.entries(json("prerender-manifest.json").preview ?? {})) names.push([value, key]);
const actions = json("server/server-reference-manifest.json").encryptionKey; if (actions) names.push([actions, "ACTIONS_KEY"]);
const plain = (text) => names.reduce((all, [value, name]) => all.split(value).join(name), text);
const skip = new Set(["/proc", "/sys", "/dev", "/etc/hostname", "/etc/hosts", "/etc/resolv.conf"]);
const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
  const file = path.join(dir, e.name); if (skip.has(file)) continue;
  const { mode, uid, gid } = fs.lstatSync(file); let what = "";
  if (e.isDirectory()) { console.log([plain(file), mode, uid, gid].join(" ")); walk(file); continue; }
  if (e.isSymbolicLink()) what = fs.readlinkSync(file);
  else if (e.isFile()) { const bytes = fs.readFileSync(file); what = createHash("sha256").update(file.startsWith(next) ? plain(bytes.toString("latin1")) : bytes).digest("hex"); }
  console.log([plain(file), mode, uid, gid, what].join(" ")); } };
walk("/");`;
const files = (image) => docker('run', '--rm', '-u', '0', '--network', 'none', '--entrypoint', 'node', image, '-e', PRINT).split('\n');
const settings = (image) => {
  const { Env, Entrypoint, Cmd, User, WorkingDir, ExposedPorts, Volumes, Healthcheck } = JSON.parse(docker('inspect', image, '--format', '{{json .Config}}'));
  return JSON.stringify({ Env: Env.filter((line) => !line.startsWith('BUILD_TIME=')), Entrypoint, Cmd, User, WorkingDir, ExposedPorts, Volumes, Healthcheck });
};
const [one, other] = process.argv.slice(2);
const [a, b] = [files(one), files(other)];
const different = [...a.filter((line) => !b.includes(line)), ...b.filter((line) => !a.includes(line))];
check('the same files, with the same content, owner and permissions', a.length > 1000 && different.length === 0, `${a.length} entries`);
for (const line of different.slice(0, 20)) note(line);
check('the same settings, except the time of the build', settings(one) === settings(other));
finish();
